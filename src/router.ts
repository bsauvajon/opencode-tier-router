import { classifyHeuristically } from "./heuristic";
import type { JevDecision, JevInput } from "./jev";
import { decide } from "./policy";
import type { SpendLedger } from "./spend";
import type { Mode, RouterConfig, SessionState, Signals, Spend, TaskKind, Tier, TierInfo, Usage } from "./types";

export interface Turn {
  role: "user" | "assistant";
  text: string;
}

export interface RouterDeps {
  config: () => RouterConfig;
  tiers: () => TierInfo[];
  ledger: SpendLedger;
  askJev: (input: JevInput) => Promise<JevDecision | null>;
  readTurns: (sessionID: string) => Promise<Turn[]>;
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
  }): Promise<void>;
  onPrompt(event: { sessionID: string }): void;
  setForced(sessionID: string, tier: string | null): void;
  status(sessionID: string): RouterStatus | undefined;
  tiers(): TierInfo[];
}

const CHEAP_KINDS = new Set(["compaction", "title", "generate"]);
const ACK = /^(ok|okay|oui|non|yes|no|go|continue|continue?|merci|thanks|top)[.!]?$/i;

const estimateTokens = (text: string): number => Math.ceil(text.length / 4);

export function createRouter(deps: RouterDeps): Router {
  const states = new Map<string, SessionState>();
  const now = deps.now ?? Date.now;

  const tierIndex = (name: string | undefined): number => {
    if (!name) return 0;
    const index = deps.tiers().findIndex((info) => info.tier.name === name);
    return index >= 0 ? index : 0;
  };

  const stateFor = (sessionID: string): SessionState => {
    let state = states.get(sessionID);
    if (!state) {
      const start = tierIndex(deps.config().fallbackTier);
      const tier = deps.tiers()[clamp(start)]?.tier;
      state = {
        index: start,
        model: tier?.model ?? deps.config().sourceModelID,
        variant: tier?.variant ?? null,
        turn: 0,
      };
      states.set(sessionID, state);
    }
    return state;
  };

  const clamp = (index: number): number =>
    Math.min(deps.tiers().length - 1, Math.max(0, index));

  const serve = (
    event: { model: { providerID: string; id: string; variant?: string } },
    index: number,
    sessionID: string,
    kind: string,
    source: string,
    extra: Record<string, unknown> = {},
  ): void => {
    const info = deps.tiers()[clamp(index)];
    if (!info) return;
    const state = stateFor(sessionID);
    state.model = info.tier.model;
    state.variant = info.tier.variant;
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
    tiers: () => deps.tiers(),

    async onModelResolve(event) {
      const config = deps.config();
      if (event.model.id !== config.aliasID) return;
      const mode = config.mode;
      if (mode === "off") return;
      const sessionID = event.sessionID;
      const state = stateFor(sessionID);

      if (CHEAP_KINDS.has(event.kind)) {
        const cheapest = 0;
        if (mode === "shadow") {
          state.wouldIndex = cheapest;
          serve(event, state.index, sessionID, event.kind, "cheap", { wouldServe: deps.tiers()[cheapest]?.tier.name });
          return;
        }
        state.index = cheapest;
        serve(event, cheapest, sessionID, event.kind, "cheap");
        return;
      }

      try {
        const usage = deps.usage(sessionID);
        const turns = await deps.readTurns(sessionID);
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
          serve(event, state.index, sessionID, event.kind, "sticky");
          return;
        }
        if (
          promptText.length < config.classifier.minPromptChars ||
          promptText.startsWith("/") ||
          ACK.test(promptText)
        ) {
          serve(event, state.index, sessionID, event.kind, "tiny");
          return;
        }

        const spend = deps.ledger.snapshot(now());
        const jev = await deps.askJev({
          signals,
          turns: turns.map((turn) => turn.text),
          spendTodayUsd: spend.todayUsd,
        });
        const decision = jev
          ? { index: jev.index, kind: jev.kind as TaskKind, confidence: jev.confidence }
          : classifyHeuristically(signals, deps.tiers().length);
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
          tiers: deps.tiers(),
          decision,
          state,
          spend,
          signals,
          isNewTurn,
          outputTokens,
        });

        if (mode === "shadow") {
          state.wouldIndex = result.index;
          serve(event, state.index, sessionID, event.kind, "sticky", {
            wouldServe: deps.tiers()[clamp(result.index)]?.tier.name,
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
        serve(event, state.index, sessionID, event.kind, source, {
          confidence: decision.confidence,
          classifier: jev ? "jev" : "heuristic",
        });
      } catch (error) {
        deps.log({
          at: new Date(now()).toISOString(),
          sessionID,
          kind: event.kind,
          source: "error",
          message: String((error as Error)?.message ?? error).slice(0, 200),
        });
        serve(event, state.index, sessionID, event.kind, "fallback");
      }
    },

    onPrompt(event) {
      const state = stateFor(event.sessionID);
      state.turn += 1;
    },

    setForced(sessionID, tier) {
      const state = stateFor(sessionID);
      state.forcedTier = tier ?? undefined;
    },

    status(sessionID) {
      const state = states.get(sessionID);
      if (!state) return undefined;
      const info = deps.tiers()[clamp(state.index)];
      if (!info) return undefined;
      const would = state.wouldIndex === undefined ? undefined : deps.tiers()[clamp(state.wouldIndex)]?.tier;
      return {
        index: clamp(state.index),
        tier: info.tier,
        ...(would ? { wouldTier: would } : {}),
        spend: deps.ledger.snapshot(now()),
        mode: deps.config().mode,
      };
    },
  };
}
