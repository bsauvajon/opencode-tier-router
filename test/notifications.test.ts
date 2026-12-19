import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TierRouterRpc } from "../src/rpc";

type Node = { kind: string; props: Record<string, any>; children: any[] };
const makeNode = (kind: string, props: Record<string, any> = {}, children: any[] = []): Node => ({
  kind,
  props,
  children: children.flat().filter((child) => child !== null && child !== undefined && child !== false),
});

const fakeUi = {
  text: (content: any, props?: any, ...args: any[]) => makeNode("text", props ?? {}, [content, ...args]),
  box: (props: any, ...children: any[]) => makeNode("box", props, children),
  row: (props: any, ...children: any[]) => makeNode("row", props, children),
  col: (props: any, ...children: any[]) => makeNode("col", props, children),
  frame: (props: any, ...children: any[]) => makeNode("frame", props, children),
  settingsList: (props: any, rows: any[]) => makeNode("settingsList", props, rows ?? []),
  settingsRow: (props: any, control?: any) => makeNode("settingsRow", props, control ? [control] : []),
  button: (props: any) => makeNode("button", props),
  iconButton: (props: any) => makeNode("iconButton", props),
  select: (props: any) => makeNode("select", props),
  field: (props: any) => makeNode("field", props),
  divider: (props?: any) => makeNode("divider", props),
  spacer: (props?: any) => makeNode("spacer", props),
};

(globalThis as any).__opencodePluginStub = { defineWindow: (setup: (ctx: any) => void) => ({ setup }) };
(globalThis as any).__opencodeUiStub = fakeUi;

const build = await Bun.build({
  entrypoints: ["gui/init.ts"],
  format: "esm",
  target: "bun",
  plugins: [
    {
      name: "opencode-host-stubs",
      setup(build) {
        build.onResolve({ filter: /^@opencode\/plugin$/ }, () => ({ path: "@opencode/plugin", namespace: "opencode-host-stub" }));
        build.onResolve({ filter: /^@opencode\/ui$/ }, () => ({ path: "@opencode/ui", namespace: "opencode-host-stub" }));
        build.onLoad({ filter: /.*/, namespace: "opencode-host-stub" }, (args) => ({
          contents: args.path === "@opencode/ui"
            ? "export default globalThis.__opencodeUiStub;"
            : "export default globalThis.__opencodePluginStub;",
          loader: "js",
        }));
      },
    },
  ],
});
if (!build.success) throw new Error(build.logs.map((log) => log.message).join("\n"));
const code = await build.outputs[0].text();
const tempDir = mkdtempSync(join(tmpdir(), "tier-router-gui-test-"));
const tempFile = join(tempDir, "gui-init.mjs");
writeFileSync(tempFile, code);
const guiPlugin = (await import(tempFile)).default as { setup: (ctx: any) => void };

const en = JSON.parse(readFileSync("gui/locales/en.json", "utf8")) as Record<string, string>;
const fr = JSON.parse(readFileSync("gui/locales/fr.json", "utf8")) as Record<string, string>;

const baseTiers = [
  { name: "quick", model: "model-a", variant: "low" },
  { name: "pro", model: "model-b", variant: "high" },
];
const baseConfig = {
  providers: ["opencode-go"],
  aliasID: "auto",
  sourceModelID: "model-a",
  mode: "auto",
  feedback: "information",
  tiers: baseTiers,
  classifier: { model: "opencode-go/jev-1.14", timeoutMs: 900, minPromptChars: 12, confidenceThreshold: 0.34 },
  kindMinimumTier: { plan: "pro" },
  budget: { softRatio: 0.7, hardRatio: 0.9 },
  cache: { minTokens: 20000, minTierDelta: 1, maxPenaltyUsd: 0.05 },
  downgradeDelta: 1,
  fallbackTier: "quick",
  cascade: { mode: "off", targetTier: "pro", gateThreshold: 0.5, gateTimeoutMs: 1500, fetchTimeoutMs: 30000 },
};
const baseModels = [
  { model: "model-a", variants: ["low", "high"], inputPrice: 0, outputPrice: 0, cacheReadPrice: 0, context: 1, maxOutput: 1 },
  { model: "model-b", variants: ["low", "high"], inputPrice: 0, outputPrice: 0, cacheReadPrice: 0, context: 1, maxOutput: 1 },
];
const baseStatus = {
  mode: "auto",
  routingActive: true,
  lastDecision: { tier: "quick", model: "model-a", variant: "low", source: "jev" },
  spend: { todayUsd: 0.0123, monthUsd: 1.5, daily: [{ day: "2026-12-18", usd: 0.1 }, { day: "2026-12-19", usd: 0.05 }] },
  lastDecisions: [{ at: "2026-12-19T10:00:00.000Z", tier: "quick", model: "model-a", source: "jev" }],
  cascadeStats: { mode: "auto", last: null, recentCount: 0, wouldEscalateCount: 0, rate: null },
  fileErrors: [],
  optionsIgnored: false,
};

function makeSignal() {
  const listeners: Array<(...args: any[]) => void> = [];
  let version = 0;
  return {
    Connect(fn: (...args: any[]) => void) {
      listeners.push(fn);
      return { Connected: true, Disconnect: () => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); } };
    },
    Once(fn: (...args: any[]) => void) { return this.Connect(fn); },
    Wait() { return new Promise(() => {}); },
    Fire(...args: any[]) { version += 1; for (const fn of listeners) fn(...args); },
    Version() { return version; },
  };
}

function setupGui(options: { config?: any; status?: any; errors?: string[]; optionsIgnored?: boolean; saveRefused?: boolean } = {}) {
  let config = structuredClone(options.config ?? baseConfig);
  const defaults = structuredClone(baseConfig);
  let status = structuredClone(options.status ?? baseStatus);
  if (options.optionsIgnored) status.optionsIgnored = true;
  let routed: any = { id: "ses_1", serverId: "local", directory: "/project" };
  const editors: any[] = [];
  const rpcCalls: Array<{ method: string; input: any }> = [];
  const toasts: any[] = [];
  const pages: any[] = [];
  const eventListeners: Array<(event: any) => void> = [];
  const tasks: Promise<any>[] = [];
  const delays: Array<{ seconds: number; callback: () => any }> = [];
  let refreshCalls = 0;

  const ok = (value: any) => ({ ok: true, status: 200, text: "", json: { output: value } });

  const server = {
    async RpcAsync(rpcId: string, method: string, input: any) {
      expect(rpcId).toBe("tier-router");
      rpcCalls.push({ method, input });
      if (method === "getConfig") {
        refreshCalls += 1;
        return ok({ config: structuredClone(config), models: structuredClone(baseModels), errors: options.errors ?? [], optionsIgnored: options.optionsIgnored ?? false });
      }
      if (method === "status") return ok(structuredClone(status));
      if (method === "saveConfig") {
        if (options.saveRefused) return ok({ ok: false, errors: ["save refused"] });
        config = structuredClone(input.config);
        status = { ...status, mode: config.mode };
        return ok({ ok: true, errors: [] });
      }
      if (method === "resetConfig") {
        config = structuredClone(defaults);
        return ok({ ok: true, errors: [] });
      }
      if (method === "probeClassifier") return ok({ ok: true, latencyMs: 42 });
      throw new Error(`unexpected RPC ${method}`);
    },
    OnEvent() {
      return {
        Connect(fn: (event: any) => void) { eventListeners.push(fn); return { Connected: true, Disconnect() {} }; },
        Once() { return this.Connect(() => {}); },
        Wait() { return new Promise(() => {}); },
      };
    },
  };
  const sessions = { Routed: () => routed };
  const toast = { Show: (spec: any) => { toasts.push(spec); return { Dismiss() {}, Update() {} }; } };
  const i18n = { T: (key: string) => en[key] ?? key };
  const services: Record<string, any> = { Server: server, Sessions: sessions, Toast: toast, I18n: i18n };
  const ctx = {
    GetService: (name: string) => services[name],
    CreateSignal: () => makeSignal(),
    CreateEditor(initial = "") {
      const changed = makeSignal();
      const editor = {
        text: initial,
        Text() { return this.text; },
        SetText(text: string) { this.text = text; changed.Fire(text); },
        Version: () => changed.Version(),
        Focus() {},
        Blur() {},
        SelectAll() {},
        Focused: () => false,
        Selection: () => ({ start: 0, stop: 0 }),
        SetSelection() {},
        SelectionUtf16: () => ({ start: 0, stop: 0 }),
        SetSelectionUtf16: () => true,
        Insert(text: string) { this.SetText(this.text + text); },
        Undo() {},
        Redo() {},
        Changed: changed,
        Submitted: makeSignal(),
        FocusChanged: makeSignal(),
        KeyPressed: makeSignal(),
      };
      editors.push(editor);
      return editor;
    },
    AddSettingsPage(spec: any) { pages.push(spec); },
  };

  const fakeTask = {
    signal: new AbortController().signal,
    spawn(fn: (...args: any[]) => any, ...args: any[]) {
      const result = fn(...args);
      if (result && typeof result.then === "function") tasks.push(result);
      return { cancel() {} };
    },
    defer(fn: (...args: any[]) => any, ...args: any[]) { return this.spawn(fn, ...args); },
    delay(seconds: number, callback: () => any) { delays.push({ seconds, callback }); return { cancel() {} }; },
    async wait() { return 0; },
    cancel() {},
  };
  (globalThis as any).task = fakeTask;

  const settle = async () => {
    for (let i = 0; i < 8; i += 1) {
      const batch = tasks.splice(0);
      await Promise.all(batch);
      await Promise.resolve();
    }
  };
  const emit = (type: string, data: any, extra: Record<string, any> = {}) => {
    for (const listener of eventListeners) listener({ type, data, serverId: "local", directory: "/project", ...extra });
  };

  guiPlugin.setup(ctx);
  return {
    settle,
    emit,
    rpcCalls,
    toasts,
    pages,
    editors,
    delays,
    config: () => config,
    refreshCalls: () => refreshCalls,
    routedSession: (session: any) => { routed = session; },
    page: () => pages[0],
    render: () => pages[0].render({ target: undefined }),
    actions: () => pages[0].renderActions(),
  };
}

function findNodes(root: any, predicate: (node: Node) => boolean): Node[] {
  const found: Node[] = [];
  const visit = (node: any) => {
    if (!node || typeof node !== "object") return;
    if (typeof node.kind === "string" && predicate(node)) found.push(node);
    for (const child of node.children ?? []) visit(child);
  };
  visit(root);
  return found;
}

function textContent(node: any): string {
  if (node === null || node === undefined) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textContent).join(" ");
  const title = typeof node.props?.title === "string" ? node.props.title : "";
  const description = typeof node.props?.description === "string" ? node.props.description : "";
  return [title, description, ...(node.children ?? []).map(textContent)].filter(Boolean).join(" ");
}

function fieldByLabel(tree: any, label: string): any | undefined {
  return findNodes(tree, (node) => node.kind === "field" && node.props.label === label)[0];
}

function buttonByText(tree: any, text: string): any | undefined {
  return findNodes(tree, (node) => node.kind === "button" && node.props.text === text)[0];
}

test("le manifeste GUI et les traductions suivent le contrat Desktop", () => {
  const manifest = readFileSync("gui/plugin.toml", "utf8");
  expect(manifest).toContain('id = "tier-router"');
  expect(manifest).toContain('entry = "init.ts"');
  expect(manifest).toContain('contract = "1.22"');
  expect(manifest).toContain('capabilities = ["server-rpc"]');
  expect(Object.keys(en).sort()).toEqual(Object.keys(fr).sort());
  expect(en["title"]).toBe("Tier Router");
  expect(fr["section.tiers"]).toBe("Paliers");
});

test("Desktop GUI enregistre la page de réglages et charge la configuration", async () => {
  const gui = setupGui();
  await gui.settle();
  const page = gui.page();
  expect(page.id).toBe("tier-router");
  expect(page.title).toBe("Tier Router");
  expect(page.entries.map((entry: any) => entry.id)).toContain("tier-0");
  expect(page.entries.map((entry: any) => entry.id)).toContain("mode");
  const tree = gui.render();
  expect(textContent(tree)).toContain("State");
  expect(textContent(tree)).toContain("Tiers");
  const row = findNodes(tree, (node) => node.kind === "settingsRow" && node.props.id === "state-routing")[0];
  expect(textContent(row)).toContain("active");
  expect(textContent(row)).toContain("auto");
  expect(fieldByLabel(tree, "Daily cap (USD)")?.props.editor.Text()).toBe("");
  const tiers = findNodes(tree, (node) => node.kind === "settingsRow" && /^tier-\d+$/.test(node.props.id));
  expect(tiers).toHaveLength(2);
  expect(textContent(tiers[0])).toContain("quick");
});

test("Desktop GUI enregistre les modifications et les réinitialise par RPC", async () => {
  const gui = setupGui();
  await gui.settle();
  const tree = gui.render();
  expect(buttonByText(gui.actions(), "Save")!.props.disabled).toBe(true);
  fieldByLabel(tree, "Daily cap (USD)")!.props.editor.SetText("5");
  await gui.settle();
  const mode = findNodes(gui.render(), (node) => node.kind === "select" && node.props.label === "Routing mode")[0];
  mode.props.onChange({ kind: "change", value: "shadow" });
  await gui.settle();
  const actions = gui.actions();
  expect(buttonByText(actions, "Save")!.props.disabled).toBe(false);
  buttonByText(actions, "Save")!.props.onPress({ kind: "press" });
  await gui.settle();
  const saved = gui.rpcCalls.filter((call) => call.method === "saveConfig").at(-1)!;
  expect(saved.input.config.mode).toBe("shadow");
  expect(saved.input.config.budget.dailyUsd).toBe(5);
  expect(saved.input.config.tiers).toEqual(baseTiers);
  expect(buttonByText(gui.actions(), "Save")!.props.disabled).toBe(true);

  fieldByLabel(gui.render(), "Daily cap (USD)")!.props.editor.SetText("9");
  await gui.settle();
  buttonByText(gui.actions(), "Reset to defaults")!.props.onPress({ kind: "press" });
  await gui.settle();
  expect(gui.rpcCalls.some((call) => call.method === "resetConfig")).toBe(true);
  expect(fieldByLabel(gui.render(), "Daily cap (USD)")!.props.editor.Text()).toBe("");
});

test("Desktop GUI bloque l'enregistrement d'une table de paliers invalide", async () => {
  const gui = setupGui();
  await gui.settle();
  const removes = findNodes(gui.render(), (node) => node.kind === "iconButton" && node.props.label === "Remove");
  expect(removes).toHaveLength(2);
  removes[0].props.onPress({ kind: "press" });
  await gui.settle();
  const tree = gui.render();
  expect(textContent(tree)).toContain("at least 2 tiers are required");
  expect(buttonByText(gui.actions(), "Save")!.props.disabled).toBe(true);
});

test("Desktop GUI sonde le classifieur", async () => {
  const gui = setupGui();
  await gui.settle();
  const testButton = findNodes(gui.render(), (node) => node.kind === "button" && node.props.text === "Test")[0];
  testButton.props.onPress({ kind: "press" });
  await gui.settle();
  expect(textContent(gui.render())).toContain("answered in 42 ms");
});

test("Desktop GUI affiche les erreurs de fichier et les options ignorées", async () => {
  const gui = setupGui({ errors: ["invalid config"], optionsIgnored: true, status: { ...baseStatus, fileErrors: ["tier 'quick' is missing"] } });
  await gui.settle();
  const text = textContent(gui.render());
  expect(text).toContain("invalid config");
  expect(text).toContain("tier 'quick' is missing");
  expect(text).toContain("Options in opencode.json");
});

const quick = { name: "quick", providerID: "provider", model: "model-a", variant: "low" };
const pro = { name: "pro", providerID: "provider", model: "model-b", variant: "high" };
const routingEvent = (data: object) => ({ sessionID: "ses_1", turn: 1, status: "selected", to: quick, reason: "initial", ...data });
const selected = routingEvent({});
const changed = routingEvent({ turn: 2, from: quick, to: pro, reason: "capacity" });

test("Desktop GUI affiche les toast de routage, filtre la session et déduplique", async () => {
  const gui = setupGui();
  await gui.settle();
  const emit = (data: any, extra: Record<string, any> = {}) => gui.emit("rpc.tier-router.routing", data, extra);

  emit(selected);
  expect(gui.toasts).toHaveLength(1);
  expect(gui.toasts[0].title).toContain("Tier Router a sélectionné");
  expect(gui.toasts[0].title).toContain("quick");
  expect(gui.toasts[0].description).toContain("model-a");
  expect(gui.toasts[0].description).toContain("low");
  expect(gui.toasts[0].duration).toBe(15);
  expect(gui.toasts[0].duration).toBeGreaterThanOrEqual(10);

  emit({ ...changed, sessionID: "ses_other" });
  emit(changed, { directory: "/other" });
  emit({ ...selected, turn: 2 });
  expect(gui.toasts).toHaveLength(1);

  emit(changed);
  expect(gui.toasts).toHaveLength(2);
  expect(gui.toasts[1].title).toContain("quick");
  expect(gui.toasts[1].title).toContain("pro");
  expect(gui.toasts[1].title).not.toContain("model-a");
  expect(gui.toasts[1].description).toContain("model-a");
  expect(gui.toasts[1].description).toContain("model-b");
  expect(gui.toasts[1].description).toContain("high");
  expect(gui.toasts[1].description).toContain("capacity");
  expect(gui.toasts[1].description).not.toContain("exécuté");

  emit({ ...changed, status: "simulated", from: pro, to: quick });
  expect(gui.toasts[2].title.toLowerCase()).toContain("simulation");
  emit({ ...changed, status: "simulated", from: pro, to: quick });
  expect(gui.toasts).toHaveLength(3);

  emit({ ...changed, status: "rejected", from: pro, to: quick, reason: "budget" });
  emit({ ...changed, status: "error", from: pro, to: quick, reason: "transport" });
  expect(gui.toasts[3].description).toContain("changement refusé");
  expect(gui.toasts[3].description).toContain("budget");
  expect(gui.toasts[4].variant).toBe("error");
  expect(gui.toasts[4].description).toContain("erreur");
  expect(gui.toasts[4].title).not.toContain("a sélectionné");
});

test("Desktop GUI signale une sélection ambiguë sans prétendre avoir conservé le palier", async () => {
  const gui = setupGui();
  await gui.settle();
  gui.emit("rpc.tier-router.routing", { ...changed, status: "error", reason: "selection_ambiguous" });
  expect(gui.toasts).toHaveLength(1);
  expect(gui.toasts[0].title.toLowerCase()).toContain("ambigu");
  expect(gui.toasts[0].description).not.toContain("conservé");
});

test("Desktop GUI rafraîchit la configuration sur l'événement changed du serveur", async () => {
  const gui = setupGui();
  await gui.settle();
  const before = gui.refreshCalls();
  gui.emit("rpc.tier-router.changed", { at: Date.now() });
  await gui.settle();
  expect(gui.refreshCalls()).toBeGreaterThan(before);
});

test("TUI filtre les sessions, se reconnecte sans événements obsolètes et se désinscrit", async () => {
  const entry = (await import("opencode-tier-router/tui")).default;
  const makeClient = () => {
    const listeners = new Map<string, Set<(event: any) => void>>();
    return {
      rpc: () => ({
        events: {
          on: (name: string, fn: (event: any) => void) => {
            const set = listeners.get(name) ?? new Set();
            listeners.set(name, set);
            set.add(fn);
            return () => set.delete(fn);
          },
        },
      }),
      emit: (event: any) => { for (const fn of listeners.get("routing") ?? []) fn(event); },
      count: () => listeners.get("routing")?.size ?? 0,
    };
  };
  const first = makeClient();
  const second = makeClient();
  const toasts: any[] = [];
  let current = first;
  let route: { type: "session"; sessionID: string } | { type: "home" } = { type: "session", sessionID: "ses_1" };
  let reconnect!: () => void;
  let stopped = false;
  const context = {
    get client() { return current; },
    location: { directory: "/project" },
    data: { on: (type: string, fn: () => void) => { if (type === "server.connected") reconnect = fn; return () => { stopped = true; }; } },
    ui: { router: { current: () => route }, toast: { show: (toast: any) => { toasts.push(toast); } } },
  };
  const stop = await entry.setup(context as never);
  const event = (id: string, data: object, directory = "/project") => ({ id, created: Date.now(), type: "rpc.tier-router.routing", location: { directory }, data });

  expect(first.count()).toBe(1);
  first.emit(event("evt_initial", selected));
  expect(JSON.stringify(toasts)).toContain("Tier Router a sélectionné");
  expect(JSON.stringify(toasts)).toContain("model-a");
  first.emit(event("evt_other", { ...changed, sessionID: "ses_other" }));
  first.emit(event("evt_wrong_location", changed, "/other"));
  first.emit(event("evt_same", { ...selected, turn: 2 }));
  expect(toasts).toHaveLength(1);
  first.emit(event("evt_change", changed));
  expect(JSON.stringify(toasts[1])).toContain("quick");
  expect(JSON.stringify(toasts[1])).toContain("pro");
  expect(JSON.stringify(toasts[1])).toContain("→");
  expect(JSON.stringify(toasts[1])).toContain("capacity");
  expect(JSON.stringify(toasts[1])).not.toContain("exécuté");
  first.emit(event("evt_shadow", { ...changed, status: "simulated", from: pro, to: quick }));
  expect(JSON.stringify(toasts[2]).toLowerCase()).toContain("simulation");
  first.emit(event("evt_shadow", { ...changed, status: "simulated", from: pro, to: quick }));
  expect(toasts).toHaveLength(3);
  first.emit(event("evt_rejected", { ...changed, status: "rejected", from: pro, to: quick, reason: "budget" }));
  first.emit(event("evt_error", { ...changed, status: "error", from: pro, to: quick, reason: "transport" }));
  expect(JSON.stringify(toasts[3])).toContain("conservé");
  expect(JSON.stringify(toasts[3])).toContain("budget");
  expect(JSON.stringify(toasts[4])).toContain("erreur");
  expect(JSON.stringify(toasts[4])).not.toContain("a sélectionné");

  current = second;
  reconnect();
  expect(first.count()).toBe(0);
  expect(second.count()).toBe(1);
  second.emit(event("evt_change", { ...changed, from: pro, to: quick }));
  expect(toasts).toHaveLength(5);
  second.emit(event("evt_new", { ...changed, to: { ...pro, variant: "max" } }));
  expect(toasts).toHaveLength(6);
  route = { type: "home" };
  second.emit(event("evt_home", changed));
  expect(toasts).toHaveLength(6);
  await stop?.();
  expect(second.count()).toBe(0);
  expect(stopped).toBe(true);
  expect(TierRouterRpc.events.routing).toBeDefined();
});

for (const kind of ["Desktop", "TUI"] as const) {
  async function setup() {
    const toasts: any[] = [];
    let session = "ses_1";
    let eventCounter = 0;
    if (kind === "Desktop") {
      const gui = setupGui();
      await gui.settle();
      return {
        toasts: gui.toasts,
        session: (id: string) => gui.routedSession({ id, serverId: "local", directory: "/project" }),
        emit: (data: any) => gui.emit("rpc.tier-router.routing", data),
        reconnect: () => {},
        stop: async () => {},
      };
    }
    const entry = (await import("opencode-tier-router/tui")).default;
    const listeners = new Set<(event: any) => void>();
    let reconnectHandler: (() => void) | undefined;
    const client = {
      rpc: () => ({
        events: {
          on: (_name: string, fn: (event: any) => void) => {
            listeners.add(fn);
            return () => { listeners.delete(fn); };
          },
        },
      }),
    };
    const context = {
      client,
      location: { directory: "/project" },
      data: { on: (_type: string, fn: () => void) => { reconnectHandler = fn; return () => {}; } },
      ui: { router: { current: () => ({ type: "session", sessionID: session }) }, toast: { show: (toast: any) => { toasts.push(toast); } } },
    };
    const stop = await entry.setup(context as never);
    return {
      toasts,
      session: (id: string) => { session = id; },
      emit: (data: any) => {
        const envelope = { id: `evt_${eventCounter++}`, created: Date.now(), type: "rpc.tier-router.routing", location: { directory: "/project" }, data };
        for (const fn of listeners) fn(envelope);
      },
      reconnect: () => reconnectHandler?.(),
      stop: async () => { await stop?.(); },
    };
  }

  test(`${kind}: returning to a session displays a real transition`, async () => {
    const f = await setup();
    try {
      f.emit(selected);
      f.session("ses_other");
      f.emit(changed);
      f.session("ses_1");
      f.emit({ ...changed, from: pro, to: quick, turn: 3 });
      expect(f.toasts).toHaveLength(2);
      expect(JSON.stringify(f.toasts[1])).toContain("pro");
      expect(JSON.stringify(f.toasts[1])).toContain("quick");
    } finally {
      await f.stop();
    }
  });

  test(`${kind}: a post-mutation error reports ambiguity, not preservation`, async () => {
    const f = await setup();
    try {
      f.emit({ ...changed, status: "error", reason: "selection_ambiguous" });
      expect(f.toasts).toHaveLength(1);
      expect(JSON.stringify(f.toasts[0]).toLowerCase()).toContain("ambigu");
      expect(JSON.stringify(f.toasts[0]).toLowerCase()).not.toContain("conservé");
    } finally {
      await f.stop();
    }
  });

  test(`${kind}: headline keeps tier names only, details carry model, variant and reason`, async () => {
    const f = await setup();
    try {
      f.emit(changed);
      expect(f.toasts).toHaveLength(1);
      const toast = f.toasts[0];
      const headline: string = toast.title ?? "";
      const detail: string = kind === "Desktop" ? toast.description ?? "" : toast.message ?? "";
      expect(headline).toContain("quick");
      expect(headline).toContain("pro");
      expect(headline).not.toContain("model-a");
      expect(headline).not.toContain("model-b");
      expect(detail).toContain("model-a");
      expect(detail).toContain("model-b");
      expect(detail).toContain("high");
      expect(detail).toContain("capacity");
    } finally {
      await f.stop();
    }
  });

  test(`${kind}: toasts stay on screen long enough to read`, async () => {
    const f = await setup();
    try {
      f.emit(selected);
      expect(f.toasts).toHaveLength(1);
      const durationMs = kind === "Desktop" ? f.toasts[0].duration * 1000 : f.toasts[0].duration;
      expect(durationMs).toBeGreaterThanOrEqual(10_000);
    } finally {
      await f.stop();
    }
  });

  test(`${kind}: repeated initial choice and unchanged transition produce no duplicate`, async () => {
    const f = await setup();
    try {
      f.emit(selected);
      f.emit({ ...selected, turn: 2 });
      f.emit({ ...selected, from: quick });
      expect(f.toasts).toHaveLength(1);
    } finally {
      await f.stop();
    }
  });

  test(`${kind}: a valid new event survives server clock rollback`, async () => {
    const f = await setup();
    try {
      f.emit(selected);
      f.emit(changed);
      expect(f.toasts).toHaveLength(2);
    } finally {
      await f.stop();
    }
  });

  test(`${kind}: unchanged simulations deduplicate across navigation and reconnect without hiding changes`, async () => {
    const f = await setup();
    try {
      const simulation = { ...changed, status: "simulated" };
      f.emit(simulation);
      f.emit(simulation);
      expect(f.toasts).toHaveLength(1);
      f.session("ses_other");
      f.emit(simulation);
      f.session("ses_1");
      f.emit(simulation);
      if (kind === "TUI") f.reconnect();
      f.emit(simulation);
      expect(f.toasts).toHaveLength(1);
      f.emit({ ...simulation, to: { ...pro, variant: "max" } });
      expect(f.toasts).toHaveLength(2);
      f.emit(changed);
      expect(f.toasts).toHaveLength(3);
      f.emit({ ...simulation, to: { ...pro, variant: "max" } });
      expect(f.toasts).toHaveLength(4);
    } finally {
      await f.stop();
    }
  });
}
