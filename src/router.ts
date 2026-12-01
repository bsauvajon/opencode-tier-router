import { classifyHeuristically } from "./heuristic";
import type { ConfirmResult, Proposal } from "./confirmation";
import type { JevDecision, JevInput } from "./jev";
import { decide } from "./policy";
import type { SessionStateStore } from "./session-state";
import type { SpendLedger } from "./spend";
import type { AppliedTier, Mode, RoutingEvent, RoutingSnapshot, SessionState, Signals, Spend, StoredSession, TaskKind, Tier, TierInfo, Usage } from "./types";

export interface Turn {
  role: "user" | "assistant";
  text: string;
}

export interface RouterDeps {
  snapshot: () => RoutingSnapshot;
  stateStore: SessionStateStore;
  confirm: (proposal: Proposal, context: { signal: AbortSignal; recordFormID(formID: string): Promise<void> }) => Promise<ConfirmResult>;
  cancelForm: (sessionID: string, formID: string) => Promise<void>;
  emit: (event: RoutingEvent) => void;
  ledger: SpendLedger;
  askJev: (input: JevInput, signal?: AbortSignal) => Promise<JevDecision | null>;
  readTurns: (sessionID: string, signal?: AbortSignal) => Promise<Turn[]>;
  usage: (sessionID: string) => Usage;
  log: (event: Record<string, unknown>) => void;
  now?: () => number;
}

export interface RouterStatus {
  index: number;
  tier: Tier;
  wouldTier?: Tier;
  spend: Spend;
  mode: Mode;
}

export interface Router {
  onModelResolve(event: {
    sessionID: string;
    kind: string;
    model: { providerID: string; id: string; variant?: string };
  }, context?: { signal: AbortSignal }): Promise<void>;
  onPrompt(event: { sessionID: string }, context?: { signal: AbortSignal }): Promise<void>;
  setForced(sessionID: string, tier: string | null, signal?: AbortSignal): Promise<void>;
  status(sessionID: string): RouterStatus | undefined;
  tiers(): TierInfo[];
}

const CHEAP_KINDS = new Set(["compaction", "title", "generate"]);
const ACK = /^(ok|okay|oui|non|yes|no|go|continue|continue?|merci|thanks|top)[.!]?$/i;

const estimateTokens = (text: string): number => Math.ceil(text.length / 4);

export function createRouter(deps: RouterDeps): Router {
  const states = new Map<string, { stored: StoredSession; runtime: SessionState; identity: AppliedTier | null }>();
  const queues = new Map<string, Promise<void>>();
  const active = new Map<string, AbortController>();
  const now = deps.now ?? Date.now;

  const invalidate = (sessionID: string) => active.get(sessionID)?.abort();
  const serial = <T>(sessionID: string, work: () => Promise<T>): Promise<T> => {
    const previous = queues.get(sessionID) ?? Promise.resolve();
    const result = previous.then(work);
    const tail = result.then(() => {}, () => {});
    queues.set(sessionID, tail);
    void tail.then(() => { if (queues.get(sessionID) === tail) queues.delete(sessionID); });
    return result;
  };
  const indexOf = (identity: AppliedTier, snapshot: RoutingSnapshot): number =>
    snapshot.config.providers.includes(identity.providerID)
      ? snapshot.tiers.findIndex(({ tier }) => tier.name === identity.name && tier.model === identity.model && tier.variant === identity.variant)
      : -1;

  const stateFor = async (sessionID: string, snapshot: RoutingSnapshot, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    let entry = states.get(sessionID);
    if (!entry) {
      let saved = await deps.stateStore.load(sessionID, signal);
      signal?.throwIfAborted();
      if (!saved) {
        saved = { version: 2, applied: null, configRevision: snapshot.revision, turn: 0 };
      }
      if (saved.transition?.phase === "pending") {
        if (saved.transition.formID) {
          try { await deps.cancelForm(sessionID, saved.transition.formID); } catch { /* best effort */ }
        }
        signal?.throwIfAborted();
        const { transition: _transition, ...recovered } = saved;
        await deps.stateStore.save(sessionID, recovered, signal);
        signal?.throwIfAborted();
        saved = recovered;
      }
      entry = {
        stored: saved,
        identity: saved.applied,
        runtime: { index: saved.applied ? indexOf(saved.applied, snapshot) : -1, model: saved.applied?.model ?? "", variant: saved.applied?.variant ?? null, turn: saved.turn,
          ...(saved.forcedTier === undefined ? {} : { forcedTier: saved.forcedTier }),
          ...(saved.lastRoutedTurn === undefined ? {} : { lastRoutedTurn: saved.lastRoutedTurn }) },
      };
      states.set(sessionID, entry);
    }
    return entry;
  };

  const save = async (sessionID: string, state: StoredSession, signal?: AbortSignal) => {
    try {
      signal?.throwIfAborted();
      await deps.stateStore.save(sessionID, state, signal);
      signal?.throwIfAborted();
    } catch (error) {
      states.delete(sessionID);
      throw error;
    }
  };

  const serve = (
    event: { model: { providerID: string; id: string; variant?: string } },
    index: number,
    sessionID: string,
    kind: string,
    source: string,
    snapshot: RoutingSnapshot,
    extra: Record<string, unknown> = {},
  ): void => {
    const info = snapshot.tiers[index];
    if (!info) return;
    const entry = states.get(sessionID)!;
    const state = entry.runtime;
    state.model = info.tier.model;
    state.variant = info.tier.variant;
    entry.identity = { name: info.tier.name, providerID: event.model.providerID, model: info.tier.model, variant: info.tier.variant };
    event.model = {
      providerID: event.model.providerID,
      id: info.tier.model,
      ...(info.tier.variant ? { variant: info.tier.variant } : {}),
    };
    deps.log({
      at: new Date(now()).toISOString(),
      sessionID,
      kind,
      source,
      tier: info.tier.name,
      model: info.tier.model,
      variant: info.tier.variant,
      spendTodayUsd: Number(deps.ledger.snapshot(now()).todayUsd.toFixed(4)),
      ...extra,
    });
  };

  return {
    tiers: () => deps.snapshot().tiers,

    async onModelResolve(event, context) {
      const sessionID = event.sessionID;
      invalidate(sessionID);
      const controller = new AbortController();
      active.set(sessionID, controller);
      const signal = context ? AbortSignal.any([controller.signal, context.signal]) : controller.signal;
      try {
        await serial(sessionID, async () => {
      signal.throwIfAborted();
      const snapshot = deps.snapshot();
      const { config, tiers } = snapshot;
      if (event.model.id !== config.aliasID || config.mode === "off" || !snapshot.routingAllowed) return;
      const mode = config.mode;
      const entry = await stateFor(sessionID, snapshot, signal);
      if (entry.stored.version === 2) {
        if (!config.providers.includes(event.model.providerID)) return;
        const tier = tiers.find(({ tier }) => tier.name === config.fallbackTier)?.tier ??
          (snapshot.sourceFallback ? tiers[0]?.tier : undefined);
        if (!tier) throw new Error("Fallback tier unavailable");
        const applied: AppliedTier = { name: tier.name, providerID: event.model.providerID, model: tier.model, variant: tier.variant };
        const saved: StoredSession = { ...entry.stored, version: 1, applied, configRevision: snapshot.revision };
        await save(sessionID, saved, signal);
        entry.stored = saved;
        entry.identity = applied;
      }
      const state = entry.runtime;
      if (!entry.identity || !entry.stored.applied) return;
      state.index = indexOf(entry.identity, snapshot);
      if (entry.stored.transition?.phase === "applying" || indexOf(entry.stored.applied, snapshot) < 0 || state.index < 0 || entry.identity.providerID !== event.model.providerID) return;
      const clamp = (index: number) => Math.min(tiers.length - 1, Math.max(0, index));

      if (CHEAP_KINDS.has(event.kind)) {
        const cheapest = 0;
        if (mode === "shadow") {
          state.wouldIndex = cheapest;
          serve(event, state.index, sessionID, event.kind, "cheap", snapshot, { wouldServe: tiers[cheapest]?.tier.name });
          return;
        }
        state.index = cheapest;
        serve(event, cheapest, sessionID, event.kind, "cheap", snapshot);
        return;
      }

      try {
        const usage = deps.usage(sessionID);
        const turns = await deps.readTurns(sessionID, signal);
        signal.throwIfAborted();
        const promptText = ([...turns].reverse().find((turn) => turn.role === "user")?.text ?? "").trim();
        const signals: Signals = {
          promptText,
          contextTokens: Math.max(
            usage.contextTokens,
            turns.reduce((total, turn) => total + estimateTokens(turn.text), 0),
          ),
          lastCachedTokens: usage.cachedTokens,
          recentErrors: /error|erreur|failed|échoue|exception/i.test(promptText) ? 1 : 0,
        };

        if (promptText.length === 0) {
          serve(event, state.index, sessionID, event.kind, "sticky", snapshot);
          return;
        }
        if (
          promptText.length < config.classifier.minPromptChars ||
          promptText.startsWith("/") ||
          ACK.test(promptText)
        ) {
          serve(event, state.index, sessionID, event.kind, "tiny", snapshot);
          return;
        }

        const spend = deps.ledger.snapshot(now());
        const jev = await deps.askJev({
          signals,
          turns: turns.map((turn) => turn.text),
          spendTodayUsd: spend.todayUsd,
        }, signal);
        signal.throwIfAborted();
        const decision = jev
          ? { index: jev.index, kind: jev.kind as TaskKind, confidence: jev.confidence }
          : classifyHeuristically(signals, tiers.length);
        if (jev?.costUsd) {
          deps.ledger.record({
            id: `classifier:${sessionID}:${now()}`,
            at: now(),
            costUsd: jev.costUsd,
          });
        }

        const outputTokens = Math.max(4_000, usage.outputTokens);
        const isNewTurn = state.turn > (state.lastRoutedTurn ?? -1);
        const result = decide({
          config,
          tiers,
          decision,
          state,
          spend,
          signals,
          isNewTurn,
          outputTokens,
        });

        if (mode === "shadow") {
          state.wouldIndex = result.index;
          serve(event, state.index, sessionID, event.kind, "sticky", snapshot, {
            wouldServe: tiers[clamp(result.index)]?.tier.name,
            wouldSource: result.source,
            confidence: decision.confidence,
          });
          return;
        }

        state.index = clamp(result.index);
        state.lastRoutedTurn = state.turn;
        const source =
          result.source === "jev"
            ? jev
              ? "jev"
              : "heuristic"
            : result.source === "sticky"
              ? jev
                ? "jev-held"
                : "sticky"
              : result.source;
        serve(event, state.index, sessionID, event.kind, source, snapshot, {
          confidence: decision.confidence,
          classifier: jev ? "jev" : "heuristic",
        });
      } catch (error) {
        if (signal.aborted) return;
        deps.log({
          at: new Date(now()).toISOString(),
          sessionID,
          kind: event.kind,
          source: "error",
          message: String((error as Error)?.message ?? error).slice(0, 200),
        });
        serve(event, state.index, sessionID, event.kind, "fallback", snapshot);
      }
        });
      } catch (error) {
        if (!signal.aborted) deps.log({ at: new Date(now()).toISOString(), sessionID, kind: event.kind, source: "error", message: String((error as Error)?.message ?? error).slice(0, 200) });
      } finally {
        if (active.get(sessionID) === controller) active.delete(sessionID);
      }
    },

    async onPrompt(event, context) {
      invalidate(event.sessionID);
      await serial(event.sessionID, async () => {
        const snapshot = deps.snapshot();
        const entry = await stateFor(event.sessionID, snapshot, context?.signal);
        const saved = { ...entry.stored, turn: entry.stored.turn + 1 };
        await save(event.sessionID, saved, context?.signal);
        entry.stored = saved;
        entry.runtime.turn = saved.turn;
      });
    },

    async setForced(sessionID, tier, signal) {
      invalidate(sessionID);
      await serial(sessionID, async () => {
        const snapshot = deps.snapshot();
        const entry = await stateFor(sessionID, snapshot, signal);
        const { forcedTier: _forcedTier, ...rest } = entry.stored;
        const saved = tier === null ? rest : { ...rest, forcedTier: tier };
        await save(sessionID, saved, signal);
        entry.stored = saved;
        entry.runtime.forcedTier = tier ?? undefined;
      });
    },

    status(sessionID) {
      const entry = states.get(sessionID);
      if (!entry || !entry.identity || !entry.stored.applied) return undefined;
      const snapshot = deps.snapshot();
      if (indexOf(entry.stored.applied, snapshot) < 0) return undefined;
      const state = entry.runtime;
      const index = indexOf(entry.identity, snapshot);
      const info = snapshot.tiers[index];
      if (!info) return undefined;
      const would = state.wouldIndex === undefined ? undefined : snapshot.tiers[state.wouldIndex]?.tier;
      return {
        index,
        tier: info.tier,
        ...(would ? { wouldTier: would } : {}),
        spend: deps.ledger.snapshot(now()),
        mode: snapshot.config.mode,
      };
    },
  };
}
