import type { TierInfo } from "./types";

export function isCorrection(text: string): boolean {
  const t = text.trim().toLowerCase();
  if (!t) return false;
  return /\b(non|faux|erreur|corrige|wrong|still fails|doesn't work|doesnt work)\b/.test(t) ||
    /ça ne marche pas|ca ne marche pas|ne marche pas|not working/.test(t) ||
    /\bagain\b/.test(t);
}

export interface OutcomeTracker {
  started(input: { sessionID: string; assistantMessageID: string; model: string; variant?: string }): void;
  toolCalled(assistantMessageID: string): void;
  toolFailed(assistantMessageID: string): void;
  escalated(input: { assistantMessageID: string; model: string; variant?: string | null }): void;
  stepEnded(input: { sessionID: string; assistantMessageID: string; finish: string }): void;
  prompt(input: { sessionID: string; text: string }): void;
  rate(input: { sessionID: string; rating: number }): boolean;
}

interface StepState {
  sessionID: string;
  assistantMessageID: string;
  model: string;
  variant: string | null;
  routedTier: string | null;
  servedModel: string | null;
  escalated: boolean;
  toolCalls: number;
  toolFailures: number;
  finished: boolean;
}

const CAP = 512;

export function createOutcomeTracker(deps: {
  log: (entry: Record<string, unknown>) => void;
  tiers: () => TierInfo[];
  now?: () => number;
}): OutcomeTracker {
  const now = deps.now ?? Date.now;
  const steps = new Map<string, StepState>();
  const lastMessage = new Map<string, string>();

  const resolveTier = (model: string | null): string | null => {
    if (!model) return null;
    for (const info of deps.tiers()) {
      if (info.tier.model === model) return info.tier.name;
    }
    return null;
  };

  const trim = () => {
    if (steps.size <= CAP) return;
    const excess = steps.size - CAP;
    const keys = [...steps.keys()].slice(0, excess);
    for (const k of keys) steps.delete(k);
  };

  const tracker: OutcomeTracker = {
    started(input) {
      const routedTier = resolveTier(input.model);
      steps.set(input.assistantMessageID, {
        sessionID: input.sessionID,
        assistantMessageID: input.assistantMessageID,
        model: input.model,
        variant: input.variant ?? null,
        routedTier,
        servedModel: null,
        escalated: false,
        toolCalls: 0,
        toolFailures: 0,
        finished: false,
      });
      trim();
    },
    toolCalled(messageID) {
      const s = steps.get(messageID);
      if (s) s.toolCalls += 1;
    },
    toolFailed(messageID) {
      const s = steps.get(messageID);
      if (s) s.toolFailures += 1;
    },
    escalated(input) {
      const s = steps.get(input.assistantMessageID);
      if (s) {
        s.escalated = true;
        s.servedModel = input.model;
        if (input.variant !== undefined) s.variant = input.variant ?? null;
      }
    },
    stepEnded(input) {
      const s = steps.get(input.assistantMessageID);
      if (!s) return;
      const servedModel = s.servedModel ?? s.model;
      const servedTier = resolveTier(servedModel);
      const routedModel = s.model;
      deps.log({
        at: new Date(now()).toISOString(),
        source: "outcome",
        sessionID: input.sessionID,
        assistantMessageID: input.assistantMessageID,
        servedTier,
        servedModel,
        servedVariant: s.variant,
        routedTier: s.routedTier,
        routedModel,
        finish: input.finish,
        toolCalls: s.toolCalls,
        toolFailures: s.toolFailures,
        escalated: s.escalated,
      });
      s.finished = true;
      lastMessage.set(input.sessionID, input.assistantMessageID);
      if (lastMessage.size > CAP) {
        const first = lastMessage.keys().next().value;
        if (first !== undefined) lastMessage.delete(first);
      }
    },
    prompt(input) {
      const prev = lastMessage.get(input.sessionID);
      if (!prev) return;
      if (!isCorrection(input.text)) return;
      const s = steps.get(prev);
      if (!s) return;
      deps.log({
        at: new Date(now()).toISOString(),
        source: "outcome",
        sessionID: input.sessionID,
        assistantMessageID: prev,
        servedTier: resolveTier(s.servedModel ?? s.model),
        servedModel: s.servedModel ?? s.model,
        servedVariant: s.variant,
        routedTier: s.routedTier,
        routedModel: s.model,
        finish: null,
        toolCalls: s.toolCalls,
        toolFailures: s.toolFailures,
        escalated: s.escalated,
        corrected: true,
      });
    },
    rate(input) {
      const messageID = lastMessage.get(input.sessionID);
      if (!messageID) return false;
      const s = steps.get(messageID);
      if (!s) return false;
      const servedModel = s.servedModel ?? s.model;
      deps.log({
        at: new Date(now()).toISOString(),
        source: "rating",
        sessionID: input.sessionID,
        rating: input.rating,
        assistantMessageID: messageID,
        servedTier: resolveTier(servedModel),
        servedModel,
        routedTier: s.routedTier,
        routedModel: s.model,
      });
      return true;
    },
  };
  return tracker;
}