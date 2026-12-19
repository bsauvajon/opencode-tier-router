import plugin from "@opencode/plugin";
import ui from "@opencode/ui";
import { ROUTING_TOAST_DURATION_S, routingToast } from "./feedback";

interface ModelOption {
  model: string;
  variants: string[];
  inputPrice: number;
  outputPrice: number;
  cacheReadPrice: number;
  context: number;
  maxOutput: number;
}

interface Tier {
  name: string;
  model: string;
  variant: string | null;
  usd?: { input: number; output: number; cacheRead: number; cacheWrite?: number };
}

interface RouterConfig {
  providers: string[];
  aliasID: string;
  sourceModelID: string;
  mode: string;
  feedback: string;
  tiers: Tier[];
  classifier: {
    model: string;
    timeoutMs: number;
    minPromptChars: number;
    confidenceThreshold: number;
  };
  kindMinimumTier: Record<string, string | undefined>;
  budget: {
    dailyUsd?: number;
    monthlyUsd?: number;
    softRatio: number;
    hardRatio: number;
  };
  cache: { minTokens: number; minTierDelta: number; maxPenaltyUsd: number };
  downgradeDelta: number;
  fallbackTier: string;
  cascade: {
    mode: string;
    targetTier: string;
    gateThreshold: number;
    gateTimeoutMs: number;
    fetchTimeoutMs: number;
  };
}

interface LastDecision {
  at?: string;
  sessionID?: string;
  kind?: string;
  source?: string;
  tier?: string;
  model?: string;
  variant?: string | null;
  confidence?: number;
}

interface DailySpend {
  day: string;
  usd: number;
}

interface CascadeStats {
  mode: string;
  last: {
    at?: string;
    gateProbability?: number;
    accepted?: boolean;
    wouldEscalate?: boolean;
    escalated?: boolean;
    draftTier?: string;
    targetTier?: string;
    gateMs?: number;
  } | null;
  recentCount: number;
  wouldEscalateCount: number;
  rate: number | null;
}

interface StatusPayload {
  mode: string;
  routingActive: boolean;
  lastDecision: LastDecision | null;
  spend: { todayUsd?: number; monthUsd?: number; daily?: DailySpend[] };
  lastDecisions: LastDecision[];
  cascadeStats?: CascadeStats;
  fileErrors: string[];
  optionsIgnored: boolean;
}

interface RoutingEventData {
  sessionID: string;
  turn: number;
  status: "selected" | "simulated" | "rejected" | "error";
  from?: { name: string; providerID: string; model: string; variant: string | null };
  to: { name: string; providerID: string; model: string; variant: string | null };
  reason: string;
}

interface LoadedConfig {
  config: RouterConfig;
  models?: ModelOption[];
  errors?: string[];
  optionsIgnored?: boolean;
}

interface SaveResult {
  ok: boolean;
  errors?: string[];
}

interface ProbeResult {
  ok: boolean;
  latencyMs?: number;
  error?: string;
}

interface TierRow {
  uid: number;
  name: string;
  model: string;
  variant: string | null;
  editor: Editor;
  connection: Connection;
}

const RPC_ID = "tier-router";
const KNOWN_CLASSIFIERS = ["opencode-go/jev-1.14", "opencode-go/jev-1.13", "opencode/jev-1.13-free"];
const KINDS = ["plan", "implement", "debug", "refactor", "review", "explain", "chat"];

const numberFrom = (text: string): number | undefined => {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const value = Number(trimmed);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
};

const move = <T>(items: T[], from: number, to: number): T[] => {
  if (to < 0 || to >= items.length) return items;
  const copy = [...items];
  const [item] = copy.splice(from, 1);
  copy.splice(to, 0, item);
  return copy;
};

const money = (value: number | undefined): string =>
  `$${(value ?? 0).toFixed(value !== undefined && value < 1 ? 4 : 2)}`;

function tierProblems(
  tiers: Tier[],
  variantsOf: (model: string) => string[],
  t: (key: string) => string,
): string[] {
  const errors: string[] = [];
  if (tiers.length < 2) errors.push(t("tiers.error.count"));
  const names = new Set<string>();
  for (const tier of tiers) {
    if (names.has(tier.name)) errors.push(`${t("tiers.error.duplicate")}: ${tier.name}`);
    names.add(tier.name);
    if (!tier.model) errors.push(`${t("tiers.error.model")}: ${tier.name || "?"}`);
    const variants = variantsOf(tier.model);
    if (tier.variant !== null && variants.length > 0 && !variants.includes(tier.variant)) {
      errors.push(`${t("tiers.error.variant")}: ${tier.name}`);
    }
  }
  return errors;
}

export default plugin.defineWindow((ctx) => {
  const server = ctx.GetService("Server");
  const sessions = ctx.GetService("Sessions");
  const toast = ctx.GetService("Toast");
  const i18n = ctx.GetService("I18n");
  const t = (key: string): string => i18n.T(key);

  const changed = ctx.CreateSignal();
  const fire = (): void => changed.Fire();

  const state: {
    config: RouterConfig | null;
    rows: TierRow[];
    models: ModelOption[];
    status: StatusPayload | null;
    error: string | null;
    dirty: boolean;
    busy: boolean;
    testing: boolean;
    probe: ProbeResult | null;
  } = {
    config: null,
    rows: [],
    models: [],
    status: null,
    error: null,
    dirty: false,
    busy: false,
    testing: false,
    probe: null,
  };

  const rpc = async <T>(method: string, input: unknown = {}): Promise<T> => {
    const response = await server.RpcAsync<any>(RPC_ID, method, input);
    if (!response.ok) {
      const detail = response.error ?? (response.text ? response.text.slice(0, 200) : "");
      throw new Error(detail || `RPC ${method} failed (${response.status})`);
    }
    const body = response.json;
    const value = body && typeof body === "object" && "output" in body ? (body as { output: T }).output : (body as T);
    return value;
  };

  const markDirty = (): void => {
    state.dirty = true;
    fire();
  };

  const patch = (next: Partial<RouterConfig>): void => {
    if (!state.config) return;
    state.config = { ...state.config, ...next };
    markDirty();
  };

  const patchNested = (key: "classifier" | "budget" | "cache" | "cascade", next: Record<string, unknown>): void => {
    if (!state.config) return;
    patch({ [key]: { ...(state.config[key] as object), ...next } } as Partial<RouterConfig>);
  };

  const syncing = new Set<Editor>();
  const fields = new Map<string, Editor>();

  const bindEditor = (initial: string, onInput: (text: string) => void): { editor: Editor; connection: Connection } => {
    const editor = ctx.CreateEditor(initial);
    const connection = editor.Changed.Connect((text) => {
      if (syncing.has(editor)) return;
      onInput(text);
    });
    return { editor, connection };
  };

  const setEditorText = (editor: Editor, text: string): void => {
    if (editor.Text() === text) return;
    syncing.add(editor);
    editor.SetText(text);
    syncing.delete(editor);
  };

  const fixedField = (id: string, onInput: (text: string) => void): void => {
    fields.set(id, bindEditor("", onInput).editor);
  };

  fixedField("budget-day", (text) => patchNested("budget", { dailyUsd: numberFrom(text) }));
  fixedField("budget-month", (text) => patchNested("budget", { monthlyUsd: numberFrom(text) }));
  fixedField("budget-soft", (text) => patchNested("budget", { softRatio: numberFrom(text) ?? 0.7 }));
  fixedField("budget-hard", (text) => patchNested("budget", { hardRatio: numberFrom(text) ?? 0.9 }));
  fixedField("classifier-model", (text) => patchNested("classifier", { model: text }));
  fixedField("classifier-timeout", (text) => patchNested("classifier", { timeoutMs: numberFrom(text) ?? 900 }));
  fixedField("classifier-confidence", (text) => patchNested("classifier", { confidenceThreshold: numberFrom(text) ?? 0.34 }));
  fixedField("classifier-minchars", (text) => patchNested("classifier", { minPromptChars: numberFrom(text) ?? 12 }));
  fixedField("cache-tokens", (text) => patchNested("cache", { minTokens: numberFrom(text) ?? 20_000 }));
  fixedField("cache-delta", (text) => patchNested("cache", { minTierDelta: numberFrom(text) ?? 1 }));
  fixedField("cache-penalty", (text) => patchNested("cache", { maxPenaltyUsd: numberFrom(text) ?? 0.05 }));
  fixedField("downgrade", (text) => patch({ downgradeDelta: numberFrom(text) ?? 1 }));
  fixedField("cascade-threshold", (text) => patchNested("cascade", { gateThreshold: numberFrom(text) ?? 0.5 }));
  fixedField("cascade-gate-timeout", (text) => patchNested("cascade", { gateTimeoutMs: numberFrom(text) ?? 1_500 }));
  fixedField("cascade-fetch-timeout", (text) => patchNested("cascade", { fetchTimeoutMs: numberFrom(text) ?? 30_000 }));

  const syncFields = (config: RouterConfig): void => {
    const texts: Record<string, string> = {
      "budget-day": config.budget.dailyUsd?.toString() ?? "",
      "budget-month": config.budget.monthlyUsd?.toString() ?? "",
      "budget-soft": config.budget.softRatio?.toString() ?? "",
      "budget-hard": config.budget.hardRatio?.toString() ?? "",
      "classifier-model": config.classifier.model ?? "",
      "classifier-timeout": config.classifier.timeoutMs?.toString() ?? "",
      "classifier-confidence": config.classifier.confidenceThreshold?.toString() ?? "",
      "classifier-minchars": config.classifier.minPromptChars?.toString() ?? "",
      "cache-tokens": config.cache.minTokens?.toString() ?? "",
      "cache-delta": config.cache.minTierDelta?.toString() ?? "",
      "cache-penalty": config.cache.maxPenaltyUsd?.toString() ?? "",
      "downgrade": config.downgradeDelta?.toString() ?? "",
      "cascade-threshold": config.cascade.gateThreshold?.toString() ?? "",
      "cascade-gate-timeout": config.cascade.gateTimeoutMs?.toString() ?? "",
      "cascade-fetch-timeout": config.cascade.fetchTimeoutMs?.toString() ?? "",
    };
    for (const [id, text] of Object.entries(texts)) {
      const editor = fields.get(id);
      if (editor) setEditorText(editor, text);
    }
  };

  let nextUid = 1;

  const updateRow = (uid: number, next: Partial<Tier>): void => {
    const row = state.rows.find((item) => item.uid === uid);
    if (!row) return;
    if (next.name !== undefined) row.name = next.name;
    if (next.model !== undefined) row.model = next.model;
    if (next.variant !== undefined) row.variant = next.variant;
    markDirty();
  };

  const disposeRows = (): void => {
    for (const row of state.rows) row.connection.Disconnect();
    state.rows = [];
  };

  const syncRows = (config: RouterConfig): void => {
    disposeRows();
    state.rows = config.tiers.map((tier): TierRow => {
      const uid = nextUid++;
      const { editor, connection } = bindEditor(tier.name ?? "", (text) => updateRow(uid, { name: text }));
      return { uid, name: tier.name, model: tier.model, variant: tier.variant, editor, connection };
    });
  };

  const currentTiers = (): Tier[] =>
    state.rows.map((row) => ({ name: row.name, model: row.model, variant: row.variant }));

  const variantsOf = (model: string): string[] =>
    state.models.find((option) => option.model === model)?.variants ?? [];

  const problems = (): string[] =>
    state.config ? tierProblems(currentTiers(), variantsOf, t) : [];

  const refreshStatus = async (): Promise<void> => {
    state.status = await rpc<StatusPayload>("status");
    fire();
  };

  const refresh = async (): Promise<void> => {
    try {
      const [loaded, status] = await Promise.all([
        rpc<LoadedConfig>("getConfig"),
        rpc<StatusPayload>("status"),
      ]);
      if (!state.dirty) {
        state.config = loaded.config;
        syncFields(loaded.config);
        syncRows(loaded.config);
      }
      state.models = loaded.models ?? [];
      state.status = status;
      state.error = loaded.errors?.[0] ?? null;
      fire();
    } catch (cause) {
      state.error = String((cause as Error)?.message ?? cause);
      fire();
    }
  };

  const save = async (): Promise<boolean> => {
    if (!state.config) return false;
    state.busy = true;
    fire();
    try {
      const config = { ...state.config, tiers: currentTiers() };
      const result = await rpc<SaveResult>("saveConfig", { config });
      if (!result.ok) {
        state.error = result.errors?.[0] ?? "save refused";
        return false;
      }
      state.error = null;
      state.dirty = false;
      await refresh();
      return true;
    } catch (cause) {
      state.error = String((cause as Error)?.message ?? cause);
      return false;
    } finally {
      state.busy = false;
      fire();
    }
  };

  const resetDefaults = async (): Promise<void> => {
    state.busy = true;
    fire();
    try {
      const result = await rpc<SaveResult>("resetConfig");
      if (result.ok) {
        state.dirty = false;
        await refresh();
        state.error = null;
      } else {
        state.error = result.errors?.[0] ?? "reset refused";
      }
    } catch (cause) {
      state.error = String((cause as Error)?.message ?? cause);
    } finally {
      state.busy = false;
      fire();
    }
  };

  const testClassifier = async (): Promise<void> => {
    state.testing = true;
    state.probe = { ok: true, latencyMs: undefined };
    fire();
    try {
      state.probe = await rpc<ProbeResult>("probeClassifier");
    } catch (cause) {
      state.probe = { ok: false, error: String((cause as Error)?.message ?? cause) };
    } finally {
      state.testing = false;
      fire();
    }
  };

  const addTier = (): void => {
    const uid = nextUid++;
    const name = `tier-${state.rows.length + 1}`;
    const { editor, connection } = bindEditor(name, (text) => updateRow(uid, { name: text }));
    state.rows = [...state.rows, { uid, name, model: state.models[0]?.model ?? "", variant: null, editor, connection }];
    markDirty();
  };

  const removeTier = (index: number): void => {
    const row = state.rows[index];
    if (!row) return;
    row.connection.Disconnect();
    state.rows = state.rows.filter((_, i) => i !== index);
    markDirty();
  };

  const moveTier = (from: number, to: number): void => {
    const next = move(state.rows, from, to);
    if (next === state.rows) return;
    state.rows = next;
    markDirty();
  };

  // Routing events and live settings refresh.
  const selected = new Map<string, string>();
  const simulated = new Map<string, string>();
  const identity = (tier: { name: string; providerID: string; model: string; variant: string | null }): string =>
    JSON.stringify([tier.name, tier.providerID, tier.model, tier.variant]);

  server.OnEvent<any>("rpc.tier-router.").Connect((event) => {
    if (event.type === "rpc.tier-router.changed") {
      task.spawn(refresh);
      return;
    }
    if (event.type !== "rpc.tier-router.routing") return;
    const route = sessions.Routed();
    if (!route) return;
    const data = event.data as RoutingEventData;
    if (!data || !data.to) return;
    if (route.id !== data.sessionID) return;
    if (event.serverId && route.serverId && event.serverId !== route.serverId) return;
    if (event.directory && route.directory && event.directory !== route.directory) return;
    if (!["selected", "simulated", "rejected", "error"].includes(data.status)) return;
    const to = identity(data.to);
    if ((data.status === "selected" || data.status === "simulated") && data.from && identity(data.from) === to) return;
    if (data.status === "selected") {
      if (!data.from && selected.get(data.sessionID) === to) return;
      selected.set(data.sessionID, to);
      simulated.delete(data.sessionID);
    }
    if (data.status === "simulated") {
      const change = JSON.stringify([data.from ? identity(data.from) : null, to]);
      if (simulated.get(data.sessionID) === change) return;
      simulated.set(data.sessionID, change);
    }
    const { headline, detail, failed } = routingToast(data);
    toast.Show({
      title: headline,
      description: detail,
      variant: failed ? "error" : "default",
      duration: ROUTING_TOAST_DURATION_S,
    });
  });

  ctx.AddSettingsPage({
    id: "tier-router",
    icon: "server",
    title: t("title"),
    description: t("description"),
    entries: [
      { id: "tier-router", title: t("title"), description: t("description") },
      { id: "mode", title: t("mode.title") },
      { id: "feedback", title: t("feedback.title") },
      { id: "budget-day", title: t("budget.day") },
      { id: "tier-0", title: t("section.tiers") },
      { id: "classifier-model", title: t("classifier.model") },
      { id: "cache-tokens", title: t("cache.tokens") },
      { id: "cascade-mode", title: t("section.cascade") },
      { id: "providers", title: t("advanced.providers") },
    ],
    renderActions: () =>
      ui.row({ gap: 8, align: "center" }, [
        state.dirty ? ui.text(t("unsaved"), { size: 12, color: "text-weaker" }) : null,
        ui.button({
          text: t("reset"),
          size: "small",
          variant: "neutral",
          disabled: state.busy,
          onPress: () => {
            task.spawn(resetDefaults);
          },
        }),
        ui.button({
          text: state.busy ? t("saving") : t("save"),
          size: "small",
          variant: "contrast",
          disabled: state.busy || !state.dirty || problems().length > 0,
          onPress: () => {
            task.spawn(save);
          },
        }),
      ]),
    render: () => renderPage(),
  });

  const fieldControl = (id: string, label: string, extra: Partial<UiFieldProps> = {}): UiNode =>
    ui.field({ editor: fields.get(id)!, label, size: "small", w: 180, ...extra });

  const selectControl = (
    label: string,
    value: string,
    options: UiSelectOption[],
    onChange: (value: string) => void,
  ): UiNode =>
    ui.select({
      label,
      value,
      options,
      w: 220,
      onChange: (event) => {
        const next = event.value;
        if (typeof next === "string") onChange(next);
      },
    });

  const section = (title: string, rows: UiNode[], footer: UiNode[] = []): UiNode =>
    ui.col({ gap: 6, w: "full" }, [ui.settingsList({ title }, rows), ...footer]);

  const footerText = (content: string): UiNode => ui.text(content, { size: 12, color: "text-weak", wrap: true });

  const renderStatus = (): UiNode => {
    const status = state.status;
    const daily = status?.spend?.daily ?? [];
    const peak = Math.max(0.000001, ...daily.map((day) => day.usd));
    const rows: UiNode[] = [];

    rows.push(
      ui.settingsRow(
        { id: "state-routing", title: t("state.routing") },
        ui.text(status ? `${status.routingActive ? t("state.active") : t("state.inactive")} · ${status.mode}` : "—"),
      ),
    );
    rows.push(
      ui.settingsRow(
        { id: "state-last", title: t("state.last"), description: t("state.last.detail") },
        ui.text(
          status?.lastDecision
            ? `${status.lastDecision.tier ?? ""} · ${status.lastDecision.model ?? ""}${status.lastDecision.variant ? `#${status.lastDecision.variant}` : ""}`
            : "—",
        ),
      ),
    );
    rows.push(
      ui.settingsRow(
        { id: "state-spend", title: t("state.spend") },
        ui.text(`${t("state.today")} ${money(status?.spend.todayUsd)} · ${t("state.month")} ${money(status?.spend.monthUsd)}`),
      ),
    );
    if (status?.cascadeStats) {
      const stats = status.cascadeStats;
      const last = stats.last;
      const verdict = last
        ? last.accepted
          ? t("state.cascade.accepted")
          : last.escalated
            ? t("state.cascade.escalated")
            : t("state.cascade.rejected")
        : "—";
      const firstLine = last
        ? `p=${last.gateProbability ?? "—"} · ${verdict} · ${last.draftTier ?? "?"}→${last.targetTier ?? "?"} · ${last.gateMs ?? "—"}ms`
        : "—";
      const rate = stats.rate === null || stats.rate === undefined ? "—" : `${Math.round(stats.rate * 100)}%`;
      rows.push(
        ui.settingsRow(
          { id: "state-cascade", title: t("state.cascade") },
          ui.col({ gap: 2 }, [
            ui.text(firstLine, { size: 12, tabular: true }),
            ui.text(`${t("state.cascade.rate")} : ${rate} (${stats.recentCount})`, { size: 12, opacity: 0.7 }),
          ]),
        ),
      );
    }
    rows.push(
      ui.settingsRow(
        { id: "state-days", title: t("state.days") },
        daily.length > 0
          ? ui.row(
              { gap: 4, align: "end", h: 36 },
              daily.map((day) =>
                ui.box({
                  w: 14,
                  h: Math.max(2, (day.usd / peak) * 34),
                  fill: "accent",
                  opacity: day.usd > 0 ? 0.8 : 0.15,
                  radius: 2,
                  help: `${day.day}: ${money(day.usd)}`,
                }),
              ),
            )
          : ui.text("—"),
      ),
    );
    const decisions = (status?.lastDecisions ?? []).slice(0, 10);
    rows.push(
      ui.settingsRow(
        { id: "state-decisions", title: t("state.decisions") },
        decisions.length > 0
          ? ui.col(
              { gap: 2, maxH: 180, scrollY: true },
              decisions.map((entry) =>
                ui.text(`${entry.at?.slice(11, 19) ?? ""} · ${entry.tier ?? ""} · ${entry.model ?? ""} · ${entry.source ?? ""}`, {
                  size: 12,
                  mono: true,
                  tabular: true,
                }),
              ),
            )
          : ui.text("—"),
      ),
    );
    return section(t("section.state"), rows);
  };

  const renderModeBudget = (): UiNode => {
    const config = state.config;
    const modeRows: UiNode[] = [
      ui.settingsRow(
        { id: "mode", title: t("mode.title"), description: t("mode.detail") },
        selectControl(
          t("mode.title"),
          config?.mode ?? "auto",
          [
            { value: "auto", label: t("mode.auto") },
            { value: "shadow", label: t("mode.shadow") },
            { value: "off", label: t("mode.off") },
          ],
          (value) => patch({ mode: value }),
        ),
      ),
      ui.settingsRow(
        { id: "feedback", title: t("feedback.title") },
        selectControl(
          t("feedback.title"),
          config?.feedback ?? "information",
          [
            { value: "information", label: t("feedback.information") },
            { value: "confirmation", label: t("feedback.confirmation") },
          ],
          (value) => patch({ feedback: value }),
        ),
      ),
    ];

    const budgetRows: UiNode[] = [
      ui.settingsRow(
        { id: "budget-day", title: t("budget.day") },
        fieldControl("budget-day", t("budget.day"), { placeholder: t("budget.none") }),
      ),
      ui.settingsRow(
        { id: "budget-month", title: t("budget.month") },
        fieldControl("budget-month", t("budget.month"), { placeholder: t("budget.none") }),
      ),
      ui.settingsRow({ id: "budget-soft", title: t("budget.soft") }, fieldControl("budget-soft", t("budget.soft"))),
      ui.settingsRow({ id: "budget-hard", title: t("budget.hard") }, fieldControl("budget-hard", t("budget.hard"))),
    ];

    return ui.col({ gap: 12, w: "full" }, [
      section(t("section.mode"), modeRows),
      section(t("section.budget"), budgetRows, [footerText(t("budget.detail"))]),
    ]);
  };

  const renderTiers = (): UiNode => {
    const rows = state.rows.map((row, index) =>
      ui.settingsRow(
        {
          id: `tier-${index}`,
          title: `${index + 1}. ${row.name || "?"}`,
          description: `${row.model}${row.variant ? `#${row.variant}` : ""}`,
        },
        ui.row({ gap: 6, align: "center", wrap: true }, [
          ui.field({ editor: row.editor, label: t("tiers.name"), size: "small", w: 140 }),
          selectControl(
            t("tiers.model"),
            row.model,
            state.models.map((option) => ({ value: option.model, label: option.model })),
            (value) => {
              const current = state.rows.find((item) => item.uid === row.uid);
              if (!current) return;
              current.model = value;
              current.variant = variantsOf(value)[0] ?? null;
              markDirty();
            },
          ),
          selectControl(
            t("tiers.variant"),
            row.variant ?? "none",
            [
              { value: "none", label: t("tiers.none") },
              ...variantsOf(row.model).map((variant) => ({ value: variant, label: variant })),
            ],
            (value) => updateRow(row.uid, { variant: value === "none" ? null : value }),
          ),
          ui.button({
            text: "↑",
            label: t("tiers.up"),
            size: "small",
            variant: "ghost",
            disabled: index === 0,
            onPress: () => moveTier(index, index - 1),
          }),
          ui.button({
            text: "↓",
            label: t("tiers.down"),
            size: "small",
            variant: "ghost",
            disabled: index === state.rows.length - 1,
            onPress: () => moveTier(index, index + 1),
          }),
          ui.iconButton({
            icon: "trash",
            label: t("tiers.remove"),
            size: "small",
            variant: "ghost",
            onPress: () => removeTier(index),
          }),
        ]),
      ),
    );

    const currentProblems = problems();
    const footer: UiNode[] = [];
    if (currentProblems.length > 0) {
      footer.push(ui.text(currentProblems.join(" · "), { size: 12, color: "status-danger", wrap: true }));
    }
    footer.push(
      ui.button({
        text: t("tiers.add"),
        size: "small",
        variant: "neutral",
        onPress: addTier,
      }),
    );
    return section(t("section.tiers"), rows, footer);
  };

  const renderAdvanced = (): UiNode => {
    const config = state.config;
    const tierNames = state.rows.map((row) => row.name);
    const classifierRows: UiNode[] = [
      ui.settingsRow(
        { id: "classifier-model", title: t("classifier.model"), description: t("classifier.model.detail") },
        ui.row({ gap: 6, align: "center", wrap: true }, [
          selectControl(
            t("classifier.model"),
            KNOWN_CLASSIFIERS.includes(config?.classifier.model ?? "") ? config!.classifier.model : "custom",
            [
              ...KNOWN_CLASSIFIERS.map((model) => ({ value: model, label: model })),
              { value: "custom", label: t("classifier.custom") },
            ],
            (value) =>
              patchNested("classifier", {
                model: value === "custom" ? config?.classifier.model ?? "" : value,
              }),
          ),
          fieldControl("classifier-model", t("classifier.model"), { w: 260 }),
          ui.button({
            text: t("classifier.test"),
            size: "small",
            variant: "neutral",
            disabled: state.testing,
            onPress: () => {
              task.spawn(testClassifier);
            },
          }),
        ]),
      ),
      ui.settingsRow(
        { id: "classifier-timeout", title: t("classifier.timeout") },
        fieldControl("classifier-timeout", t("classifier.timeout")),
      ),
      ui.settingsRow(
        { id: "classifier-confidence", title: t("classifier.confidence") },
        fieldControl("classifier-confidence", t("classifier.confidence")),
      ),
      ui.settingsRow(
        { id: "classifier-minchars", title: t("classifier.minchars") },
        fieldControl("classifier-minchars", t("classifier.minchars")),
      ),
    ];
    const classifierFooter: UiNode[] = [];
    if (state.probe) {
      classifierFooter.push(
        footerText(
          state.probe.ok
            ? `${t("classifier.probe.ok")} ${state.probe.latencyMs ?? ""} ms`
            : `${t("classifier.probe.fail")} ${state.probe.error ?? ""}`,
        ),
      );
    }

    const cacheRows: UiNode[] = [
      ui.settingsRow({ id: "cache-tokens", title: t("cache.tokens") }, fieldControl("cache-tokens", t("cache.tokens"))),
      ui.settingsRow({ id: "cache-delta", title: t("cache.delta") }, fieldControl("cache-delta", t("cache.delta"))),
      ui.settingsRow({ id: "cache-penalty", title: t("cache.penalty") }, fieldControl("cache-penalty", t("cache.penalty"))),
      ui.settingsRow({ id: "downgrade", title: t("cache.downgrade") }, fieldControl("downgrade", t("cache.downgrade"))),
      ui.settingsRow(
        { id: "fallback", title: t("cache.fallback") },
        selectControl(
          t("cache.fallback"),
          config?.fallbackTier ?? tierNames[0] ?? "",
          tierNames.map((name) => ({ value: name, label: name })),
          (value) => patch({ fallbackTier: value }),
        ),
      ),
    ];

    const kindRows = KINDS.map((kind) =>
      ui.settingsRow(
        { id: `kind-${kind}`, title: kind },
        selectControl(
          kind,
          config?.kindMinimumTier?.[kind] ?? "none",
          [
            { value: "none", label: t("tiers.none") },
            ...tierNames.map((name) => ({ value: name, label: name })),
          ],
          (value) => {
            const nextKind = { ...(config?.kindMinimumTier ?? {}) };
            if (value === "none") delete nextKind[kind];
            else nextKind[kind] = value;
            patch({ kindMinimumTier: nextKind });
          },
        ),
      ),
    );

    const cascadeRows: UiNode[] = [
      ui.settingsRow(
        { id: "cascade-mode", title: t("cascade.mode") },
        selectControl(
          t("cascade.mode"),
          config?.cascade.mode ?? "off",
          [
            { value: "off", label: t("mode.off") },
            { value: "shadow", label: t("mode.shadow") },
            { value: "auto", label: t("mode.auto") },
          ],
          (value) => patchNested("cascade", { mode: value }),
        ),
      ),
      ui.settingsRow(
        { id: "cascade-target", title: t("cascade.target") },
        selectControl(
          t("cascade.target"),
          config?.cascade.targetTier ?? tierNames[0] ?? "",
          tierNames.map((name) => ({ value: name, label: name })),
          (value) => patchNested("cascade", { targetTier: value }),
        ),
      ),
      ui.settingsRow(
        { id: "cascade-threshold", title: t("cascade.threshold") },
        fieldControl("cascade-threshold", t("cascade.threshold")),
      ),
      ui.settingsRow(
        { id: "cascade-gate-timeout", title: t("cascade.gateTimeout") },
        fieldControl("cascade-gate-timeout", t("cascade.gateTimeout")),
      ),
      ui.settingsRow(
        { id: "cascade-fetch-timeout", title: t("cascade.fetchTimeout") },
        fieldControl("cascade-fetch-timeout", t("cascade.fetchTimeout")),
      ),
    ];

    const advancedRows: UiNode[] = [
      ui.settingsRow({ id: "providers", title: t("advanced.providers") }, ui.text((config?.providers ?? []).join(", "))),
    ];

    return ui.col({ gap: 12, w: "full" }, [
      section(t("section.classifier"), classifierRows, classifierFooter),
      section(t("section.cache"), cacheRows),
      section(t("section.kinds"), kindRows),
      section(t("section.cascade"), cascadeRows, [footerText(t("cascade.detail"))]),
      section(t("section.advanced"), advancedRows, [footerText(t("advanced.providers.detail"))]),
    ]);
  };

  const renderPage = (): UiNode => {
    const children: UiNode[] = [];
    const errors = [...(state.error ? [state.error] : []), ...(state.status?.fileErrors ?? [])];
    if (errors.length > 0) {
      children.push(
        ui.settingsList({}, [
          ...errors.map((line, index) => ui.settingsRow({ id: index === 0 ? "error" : `error-${index}`, title: line })),
        ]),
      );
    }
    if (state.status?.optionsIgnored) {
      children.push(
        ui.settingsList({}, [
          ui.settingsRow({
            id: "options-ignored",
            title: t("state.optionsIgnored"),
            description: t("state.optionsIgnored"),
          }),
        ]),
      );
    }
    children.push(renderStatus(), renderModeBudget(), renderTiers(), renderAdvanced());
    return ui.col({ gap: 16, w: "full" }, children);
  };

  task.spawn(refresh);
  const scheduleStatus = (): void => {
    task.delay(15, async () => {
      try {
        await refreshStatus();
      } catch {
        /* the page still works on open or on the next tick */
      }
      scheduleStatus();
    });
  };
  scheduleStatus();
});
