import { createHash } from "node:crypto";
import { classifyHeuristically } from "./heuristic";
import type { ConfirmResult, Proposal } from "./confirmation";
import type { JevDecision, JevInput } from "./jev";
import { decide } from "./policy";
import type { SessionStateStore } from "./session-state";
import type { SpendLedger } from "./spend";
import type { AppliedTier, FeedbackMode, Mode, RoutingEvent, RoutingSnapshot, SessionState, Signals, Spend, StoredSession, TaskKind, Tier, TierInfo, Usage } from "./types";

export interface Turn {
  role: "user" | "assistant";
  text: string;
}

export interface RouterDeps {
  snapshot: () => RoutingSnapshot;
  stateStore: SessionStateStore;
  confirm: (proposal: Proposal, context: { signal: AbortSignal; isCurrent(): boolean; recordFormID(formID: string): Promise<void> }) => Promise<ConfirmResult>;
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
  unavailable?: true;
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
  const blocked = new Set<string>();
  const missingIdentities = new Set<string>();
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
      if (saved.transition?.formID) {
        try { await deps.cancelForm(sessionID, saved.transition.formID); } catch { /* best effort */ }
      }
      if (saved.transition?.phase === "pending") {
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

  const clearPending = async (sessionID: string, entry: { stored: StoredSession }, signal?: AbortSignal) => {
    if (entry.stored.version !== 1 || entry.stored.transition?.phase !== "pending") return;
    if (entry.stored.transition.formID) {
      try { await deps.cancelForm(sessionID, entry.stored.transition.formID); } catch { /* best effort */ }
    }
    const { transition: _transition, ...saved } = entry.stored;
    await save(sessionID, saved, signal);
    if (signal?.aborted) states.delete(sessionID);
    signal?.throwIfAborted();
    entry.stored = saved;
  };

  const serve = (
    event: { model: { providerID: string; id: string; variant?: string } },
    index: number,
    sessionID: string,
    kind: string,
    source: string,
    snapshot: RoutingSnapshot,
    extra: Record<string, unknown> = {},
    deferLog = false,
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
    if (!deferLog) deps.log({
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
      // A resolve that this router will not rewrite (title/compaction utility
      // models, another provider, or routing disabled) must not cancel an
      // in-flight routing for the same session. OpenCode issues such resolves
      // concurrently with the primary one, and aborting it would leave the
      // request on the unservable `auto` alias.
      let probe: RoutingSnapshot;
      try { probe = deps.snapshot(); } catch { return; }
      if (event.model.id !== probe.config.aliasID || probe.config.mode === "off" || !probe.routingAllowed || !probe.config.providers.includes(event.model.providerID)) return;
      invalidate(sessionID);
      const controller = new AbortController();
      active.set(sessionID, controller);
      const signal = context ? AbortSignal.any([controller.signal, context.signal]) : controller.signal;
      let proposal: Proposal | undefined;
      let snapshot: RoutingSnapshot | undefined;
      let candidateIndex = -1;
      let source = "sticky";
      let routed = false;
      let classifier: "jev" | "heuristic" | undefined;
      let confidence: number | undefined;
      let classifierCostUsd: number | null = null;
      let classifierTokens: { input: number; output: number } | null = null;
      let contextTokens = 0;
      let cachedTokens = 0;
      let taskKind: TaskKind | null = null;
      let proposed: number | null = null;
      let initial = false;
      let modelMutated = false;
      let capturedTurn = 0;
      let capturedForce: string | undefined;
      let capturedMode: Mode = "off";
      let capturedFeedback: FeedbackMode = "information";
      let configFingerprint = "";
      let audit: () => Record<string, unknown> = () => ({});
      const equal = (a: AppliedTier, b: AppliedTier) => a.name === b.name && a.providerID === b.providerID && a.model === b.model && a.variant === b.variant;
      const isCurrent = () => {
        if (signal.aborted || !snapshot || active.get(sessionID) !== controller) return false;
        try {
          const current = deps.snapshot();
          return current.revision === snapshot.revision && current.routingAllowed && current.config.mode === capturedMode && current.config.feedback === capturedFeedback;
        } catch { return false; }
      };
      try {
        await serial(sessionID, async () => {
          signal.throwIfAborted();
          snapshot = deps.snapshot();
          const { config, tiers } = snapshot;
          capturedMode = config.mode;
          capturedFeedback = config.feedback;
          if (event.model.id !== config.aliasID || config.mode === "off" || !snapshot.routingAllowed || !config.providers.includes(event.model.providerID)) return;
          configFingerprint = createHash("sha256").update(JSON.stringify(config, (_key, value) =>
            value && typeof value === "object" && !Array.isArray(value)
              ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
              : value)).digest("hex");
          const entry = await stateFor(sessionID, snapshot, signal);
          signal.throwIfAborted();
          if (!isCurrent()) { states.delete(sessionID); return; }
          const applied = entry.stored.applied;
          if (applied && (indexOf(applied, snapshot) < 0 || (entry.identity && indexOf(entry.identity, snapshot) < 0))) {
            if (!missingIdentities.has(sessionID)) {
              missingIdentities.add(sessionID);
              deps.log({ at: new Date(now()).toISOString(), sessionID, source: "identity_missing", tier: applied.name, providerID: applied.providerID, model: applied.model, variant: applied.variant });
            }
            return;
          }
          if (applied) missingIdentities.delete(sessionID);
          if (blocked.has(sessionID)) return;
          await clearPending(sessionID, entry, signal);
          signal.throwIfAborted();
          if (!isCurrent()) { states.delete(sessionID); return; }
          if (entry.stored.version === 2) {
            const tier = tiers.find(({ tier }) => tier.name === config.fallbackTier)?.tier ?? (snapshot.sourceFallback ? tiers[0]?.tier : undefined);
            if (!tier) throw new Error("Fallback tier unavailable");
            const applied: AppliedTier = { name: tier.name, providerID: event.model.providerID, model: tier.model, variant: tier.variant };
            const saved: StoredSession = { ...entry.stored, version: 1, applied, configRevision: snapshot.revision };
            await save(sessionID, saved, signal);
            if (signal.aborted) states.delete(sessionID);
            signal.throwIfAborted();
            if (!isCurrent()) { states.delete(sessionID); return; }
            entry.stored = saved;
            entry.identity = applied;
            initial = true;
          }
          const state = entry.runtime;
          if (!entry.identity || !entry.stored.applied || entry.stored.transition?.phase === "applying") return;
          const previousRejections = entry.stored.rejections;
          const previousRejection = entry.stored.lastRejected;
          const staleRejections = previousRejections && (previousRejections.turn !== state.turn || previousRejections.configFingerprint !== configFingerprint);
          const staleRejection = previousRejection && (previousRejection.turn !== state.turn || previousRejection.configFingerprint !== configFingerprint);
          if (staleRejections || staleRejection) {
            const { rejections, lastRejected, ...rest } = entry.stored;
            const saved: StoredSession = { ...rest, ...(!staleRejections && rejections ? { rejections } : {}), ...(!staleRejection && lastRejected ? { lastRejected } : {}) };
            await save(sessionID, saved, signal);
            signal.throwIfAborted();
            if (!isCurrent()) { states.delete(sessionID); return; }
            entry.stored = saved;
          }
          state.index = indexOf(entry.identity, snapshot);
          if (entry.identity.providerID !== event.model.providerID) return;
          capturedTurn = state.turn;
          capturedForce = state.forcedTier;
          candidateIndex = state.index;
          if (CHEAP_KINDS.has(event.kind)) {
            if (config.feedback === "information") candidateIndex = 0;
            source = "cheap";
          } else {
            const usage = deps.usage(sessionID);
            let turns: Turn[];
            try {
              turns = await deps.readTurns(sessionID, signal);
              signal.throwIfAborted();
              if (!isCurrent()) { states.delete(sessionID); return; }
              const promptText = ([...turns].reverse().find((turn) => turn.role === "user")?.text ?? "").trim();
              const signals: Signals = {
                promptText,
                contextTokens: Math.max(usage.contextTokens, turns.reduce((total, turn) => total + estimateTokens(turn.text), 0)),
                lastCachedTokens: usage.cachedTokens,
                recentErrors: /error|erreur|failed|échoue|exception/i.test(promptText) ? 1 : 0,
              };
              contextTokens = signals.contextTokens;
              cachedTokens = signals.lastCachedTokens;
              const tiny = promptText.length === 0 || promptText.length < config.classifier.minPromptChars || promptText.startsWith("/") || ACK.test(promptText);
              if (tiny && (!state.forcedTier || config.feedback !== "confirmation")) {
                source = promptText.length ? "tiny" : "sticky";
              } else {
                const spend = deps.ledger.snapshot(now());
                const jev = tiny ? null : await deps.askJev({ sessionID, signals, turns: turns.map((turn) => turn.text), spendTodayUsd: spend.todayUsd }, signal);
                signal.throwIfAborted();
                if (!isCurrent()) { states.delete(sessionID); return; }
                const decision = jev ? { index: jev.index, kind: jev.kind as TaskKind, confidence: jev.confidence } : tiny ? null : classifyHeuristically(signals, tiers.length);
                if (decision) { classifier = jev ? "jev" : "heuristic"; confidence = decision.confidence; }
                classifierCostUsd = jev ? jev.reportedCostUsd : null;
                classifierTokens = jev ? jev.tokens : null;
                const result = decide({ config, tiers, decision, state, spend, signals, isNewTurn: state.turn > (state.lastRoutedTurn ?? -1), outputTokens: Math.max(4_000, usage.outputTokens) });
                candidateIndex = Math.min(tiers.length - 1, Math.max(0, result.index));
                source = result.source === "jev" ? (jev ? "jev" : "heuristic") : result.source === "sticky" && jev ? "jev-held" : result.source;
                taskKind = decision ? decision.kind : null;
                proposed = result.proposed;
                routed = true;
              }
            } catch (error) {
              if (!isCurrent()) return;
              deps.log({ at: new Date(now()).toISOString(), sessionID, kind: event.kind, source: "error", phase: "error", outcome: "error", message: "routing input unavailable", ...audit() });
              source = "fallback";
            }
          }
          audit = () => ({
            turn: state.turn,
            taskKind,
            classifier: classifier ?? null,
            confidence: confidence ?? null,
            proposedTier: proposed != null && tiers[proposed] ? tiers[proposed].tier.name : null,
            proposedIndex: proposed,
            contextTokens,
            cachedTokens,
            classifierCostUsd,
            classifierTokens,
          });
          signal.throwIfAborted();
          if (!isCurrent()) { states.delete(sessionID); return; }
          const target = tiers[candidateIndex]?.tier;
          if (!target) return;
          const to: AppliedTier = { name: target.name, providerID: event.model.providerID, model: target.model, variant: target.variant };
          const from = entry.identity;
          if (config.mode === "shadow") {
            state.wouldIndex = candidateIndex;
            serve(event, state.index, sessionID, event.kind, source, snapshot, { phase: "simulated", wouldServe: target.name, ...audit() });
            if (!equal(from, to)) deps.emit({ sessionID, turn: state.turn, status: "simulated", from, to, reason: source });
            return;
          }
          if (equal(from, to)) {
            if (routed) {
              const saved: StoredSession = { ...entry.stored, lastRoutedTurn: state.turn };
              await save(sessionID, saved, signal);
              if (signal.aborted) states.delete(sessionID);
              signal.throwIfAborted();
              if (!isCurrent()) { states.delete(sessionID); return; }
              entry.stored = saved;
              state.lastRoutedTurn = state.turn;
            }
            serve(event, state.index, sessionID, event.kind, source, snapshot, { phase: "selected", ...audit() });
            if (initial) deps.emit({ sessionID, turn: state.turn, status: "selected", to, reason: source });
            return;
          }
          const rejected = entry.stored.lastRejected;
          const rejections = entry.stored.rejections;
          if (config.feedback === "confirmation" && ((rejected && rejected.turn === state.turn && rejected.configFingerprint === configFingerprint && equal(rejected.from, from) && equal(rejected.to, to)) || (rejections && rejections.turn === state.turn && rejections.configFingerprint === configFingerprint && rejections.entries.some((item) => equal(item.from, from) && equal(item.to, to))))) {
            serve(event, state.index, sessionID, event.kind, "rejected", snapshot, { phase: "retained", outcome: "rejected", ...audit() });
            return;
          }
          proposal = { id: crypto.randomUUID(), sessionID, from, to, reason: source };
          const pending: StoredSession = { ...entry.stored, transition: { id: proposal.id, from, to, phase: "pending" } };
          await save(sessionID, pending, signal);
          if (signal.aborted) states.delete(sessionID);
          signal.throwIfAborted();
          if (!isCurrent()) { states.delete(sessionID); return; }
          entry.stored = pending;
          deps.log({ at: new Date(now()).toISOString(), sessionID, kind: event.kind, source, phase: "proposal", proposalID: proposal.id, from, to, reason: source, ...audit() });
        });
        signal.throwIfAborted();
        if (!proposal || !snapshot) return;
        const selected = proposal;
        const captured = snapshot;
        const result: ConfirmResult = (capturedFeedback as FeedbackMode) === "confirmation"
          ? await deps.confirm(selected, { signal, isCurrent, recordFormID: async (formID) => {
              await serial(sessionID, async () => {
                signal.throwIfAborted();
                if (!isCurrent()) { controller.abort(); return; }
                const entry = states.get(sessionID);
                if (!entry || entry.stored.version !== 1 || entry.stored.transition?.id !== selected.id || entry.stored.transition.phase !== "pending") throw new Error("Stale proposal");
                const saved: StoredSession = { ...entry.stored, transition: { ...entry.stored.transition, formID } };
                await save(sessionID, saved, signal);
                if (signal.aborted) states.delete(sessionID);
                signal.throwIfAborted();
                if (!isCurrent()) { states.delete(sessionID); controller.abort(); return; }
                entry.stored = saved;
              });
              signal.throwIfAborted();
            } })
          : { kind: "accepted", via: "reply" };
        await serial(sessionID, async () => {
          const entry = states.get(sessionID);
          if (!entry || entry.stored.version !== 1 || entry.stored.transition?.id !== selected.id || entry.stored.transition.phase !== "pending") return;
          const latest = deps.snapshot();
          const valid = !signal.aborted && active.get(sessionID) === controller && latest.revision === captured.revision && latest.routingAllowed && latest.config.mode === capturedMode && latest.config.feedback === capturedFeedback && entry.runtime.turn === capturedTurn && entry.runtime.forcedTier === capturedForce && entry.identity !== null && equal(entry.identity, selected.from) && equal(entry.stored.applied, selected.from) && event.model.providerID === selected.to.providerID && latest.config.providers.includes(selected.to.providerID) && indexOf(selected.to, latest) >= 0;
          if (!valid || result.kind === "invalidated") {
            if (isCurrent()) deps.log({ at: new Date(now()).toISOString(), sessionID, kind: event.kind, source, phase: "decision", proposalID: selected.id, outcome: "invalidated", ...audit() });
            await clearPending(sessionID, entry); return;
          }
          deps.log({ at: new Date(now()).toISOString(), sessionID, kind: event.kind, source, phase: "decision", proposalID: selected.id, outcome: result.kind, ...(result.kind === "accepted" ? { via: capturedFeedback === "confirmation" ? result.via : "automatic" } : {}), ...audit() });
          if (result.kind === "error") {
            await clearPending(sessionID, entry);
            signal.throwIfAborted();
            if (!isCurrent()) { states.delete(sessionID); return; }
            serve(event, entry.runtime.index, sessionID, event.kind, "error", captured, { phase: "retained", outcome: "error", proposalID: selected.id, ...audit() });
            deps.emit({ sessionID, turn: capturedTurn, status: "error", from: selected.from, to: selected.to, reason: result.code });
            return;
          }
          if (result.kind === "rejected") {
            const { transition: _transition, ...rest } = entry.stored;
            const entries = [...(rest.rejections?.turn === capturedTurn && rest.rejections.configFingerprint === configFingerprint ? rest.rejections.entries : [])];
            const previous = rest.lastRejected;
            if (previous?.turn === capturedTurn && previous.configFingerprint === configFingerprint && !entries.some((item) => equal(item.from, previous.from) && equal(item.to, previous.to))) entries.push({ from: previous.from, to: previous.to });
            entries.push({ from: selected.from, to: selected.to });
            const saved: StoredSession = { ...rest, lastRejected: { turn: capturedTurn, configFingerprint, from: selected.from, to: selected.to }, rejections: { turn: capturedTurn, configFingerprint, entries } };
            await save(sessionID, saved, signal);
            if (signal.aborted) states.delete(sessionID);
            signal.throwIfAborted();
            if (!isCurrent()) { states.delete(sessionID); return; }
            entry.stored = saved;
            serve(event, entry.runtime.index, sessionID, event.kind, "rejected", captured, { phase: "retained", outcome: "rejected", proposalID: selected.id, ...audit() });
            deps.emit({ sessionID, turn: capturedTurn, status: "rejected", from: selected.from, to: selected.to, reason: source });
            return;
          }
          const applying: StoredSession = { ...entry.stored, transition: { ...entry.stored.transition, phase: "applying" } };
          blocked.add(sessionID);
          await save(sessionID, applying, signal);
          if (signal.aborted) states.delete(sessionID);
          signal.throwIfAborted();
          entry.stored = applying;
          const afterApplying = deps.snapshot();
          if (active.get(sessionID) !== controller || afterApplying.revision !== captured.revision || !afterApplying.routingAllowed || afterApplying.config.mode !== "auto" || afterApplying.config.feedback !== capturedFeedback || indexOf(selected.from, afterApplying) < 0 || indexOf(selected.to, afterApplying) < 0) return;
          entry.runtime.index = candidateIndex;
          modelMutated = true;
          serve(event, candidateIndex, sessionID, event.kind, source, captured, {}, true);
          const { transition: _transition, lastRejected: _lastRejected, ...rest } = applying;
          const saved: StoredSession = { ...rest, applied: selected.to, configRevision: captured.revision, ...(routed ? { lastRoutedTurn: capturedTurn } : {}) };
          try {
            await save(sessionID, saved, signal);
            if (signal.aborted) states.delete(sessionID);
            signal.throwIfAborted();
          } catch (error) {
            // A failed write may have committed; restore the conservative marker if storage permits.
            try { await deps.stateStore.save(sessionID, applying); } catch { /* remain blocked locally */ }
            throw error;
          }
          if (!isCurrent()) { states.delete(sessionID); blocked.delete(sessionID); return; }
          entry.stored = saved;
          if (routed) entry.runtime.lastRoutedTurn = capturedTurn;
          blocked.delete(sessionID);
          deps.log({ at: new Date(now()).toISOString(), sessionID, kind: event.kind, source, phase: "selected", proposalID: selected.id, tier: selected.to.name, model: selected.to.model, variant: selected.to.variant, spendTodayUsd: Number(deps.ledger.snapshot(now()).todayUsd.toFixed(4)), ...(classifier ? { classifier, confidence } : {}), ...audit() });
          deps.emit({ sessionID, turn: capturedTurn, status: "selected", from: selected.from, to: selected.to, reason: source });
        });
      } catch (error) {
        if (isCurrent()) {
          deps.log({ at: new Date(now()).toISOString(), sessionID, kind: event.kind, source: "error", phase: "error", outcome: "error", ...(proposal ? { proposalID: proposal.id } : {}), message: "routing operation failed", ...audit() });
          if (proposal) deps.emit({ sessionID, turn: capturedTurn, status: "error", from: proposal.from, to: proposal.to, reason: modelMutated ? "selection_ambiguous" : "storage_or_transport_error" });
        }
      } finally {
        if (active.get(sessionID) === controller) active.delete(sessionID);
      }
    },

    async onPrompt(event, context) {
      invalidate(event.sessionID);
      await serial(event.sessionID, async () => {
        const snapshot = deps.snapshot();
        const entry = await stateFor(event.sessionID, snapshot, context?.signal);
        context?.signal.throwIfAborted();
        if (blocked.has(event.sessionID) || entry.stored.transition?.phase === "applying") return;
        await clearPending(event.sessionID, entry, context?.signal);
        context?.signal.throwIfAborted();
        const { lastRejected: _lastRejected, rejections: _rejections, ...rest } = entry.stored;
        const saved = { ...rest, turn: entry.stored.turn + 1 };
        await save(event.sessionID, saved, context?.signal);
        if (context?.signal.aborted) states.delete(event.sessionID);
        context?.signal.throwIfAborted();
        entry.stored = saved;
        entry.runtime.turn = saved.turn;
      });
    },

    async setForced(sessionID, tier, signal) {
      invalidate(sessionID);
      await serial(sessionID, async () => {
        const snapshot = deps.snapshot();
        const entry = await stateFor(sessionID, snapshot, signal);
        signal?.throwIfAborted();
        if (blocked.has(sessionID) || entry.stored.transition?.phase === "applying") throw new Error("routing transition is ambiguous");
        await clearPending(sessionID, entry, signal);
        signal?.throwIfAborted();
        const { forcedTier: _forcedTier, ...rest } = entry.stored;
        const saved = tier === null ? rest : { ...rest, forcedTier: tier };
        await save(sessionID, saved, signal);
        if (signal?.aborted) states.delete(sessionID);
        signal?.throwIfAborted();
        entry.stored = saved;
        entry.runtime.forcedTier = tier ?? undefined;
      });
    },

    status(sessionID) {
      const entry = states.get(sessionID);
      if (!entry || !entry.identity || !entry.stored.applied) return undefined;
      const snapshot = deps.snapshot();
      if (indexOf(entry.stored.applied, snapshot) < 0 || indexOf(entry.identity, snapshot) < 0) {
        return { index: -1, tier: entry.stored.applied, unavailable: true, spend: deps.ledger.snapshot(now()), mode: snapshot.config.mode };
      }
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
