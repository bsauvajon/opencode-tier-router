export type TaskKind =
  | "plan"
  | "implement"
  | "debug"
  | "refactor"
  | "review"
  | "explain"
  | "chat";

export interface Tier {
  name: string;
  model: string;
  variant: string | null;
  /** Optional price override, used when the provider catalogue has no cost. */
  usd?: { input: number; output: number; cacheRead: number; cacheWrite?: number };
}

export type Mode = "auto" | "shadow" | "off";
export type FeedbackMode = "information" | "confirmation";

export type CascadeMode = "off" | "shadow" | "auto";

export interface CascadeConfig {
  mode: CascadeMode;
  /** Tier name to escalate to when the draft fails the quality gate. */
  targetTier: string;
  /** Jev predicate probability at or above which the draft is accepted. */
  gateThreshold: number;
  gateTimeoutMs: number;
  fetchTimeoutMs: number;
}

export interface RouterConfig {
  providers: string[];
  aliasID: string;
  sourceModelID: string;
  mode: Mode;
  feedback: FeedbackMode;
  tiers: Tier[];
  classifier: {
    model: string;
    timeoutMs: number;
    minPromptChars: number;
    confidenceThreshold: number;
    maxCostUsd: number;
    estimatedUsdPerCall?: number;
  };
  kindMinimumTier: Partial<Record<TaskKind, string>>;
  budget: {
    dailyUsd?: number;
    monthlyUsd?: number;
    softRatio: number;
    hardRatio: number;
  };
  cache: { minTokens: number; minTierDelta: number; maxPenaltyUsd: number };
  downgradeDelta: number;
  fallbackTier: string;
  decisionsLogPath: string;
  ledgerPath: string;
  cascade: CascadeConfig;
}

export interface Signals {
  promptText: string | null;
  contextTokens: number;
  lastCachedTokens: number;
  recentErrors: number;
}

export interface Spend {
  todayUsd: number;
  monthUsd: number;
}

export interface Price {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface TierInfo {
  index: number;
  tier: Tier;
  price: Price;
  context: number;
  output: number;
}

export interface AppliedTier {
  name: string;
  providerID: string;
  model: string;
  variant: string | null;
}

export interface RoutingSnapshot {
  revision: number;
  config: RouterConfig;
  tiers: TierInfo[];
  routingAllowed: boolean;
  sourceFallback?: boolean;
}

export interface RoutingEvent {
  sessionID: string;
  turn: number;
  status: "selected" | "simulated" | "rejected" | "error";
  from?: AppliedTier;
  to: AppliedTier;
  reason: string;
}

export interface StoredTransition {
  id: string;
  from: AppliedTier;
  to: AppliedTier;
  phase: "pending" | "applying";
  formID?: string;
}

interface StoredSessionBase {
  configRevision: number;
  turn: number;
  forcedTier?: string;
  lastRejected?: { turn: number; from: AppliedTier; to: AppliedTier } & (
    | { configFingerprint: string; configRevision?: never }
    | { configRevision: number; configFingerprint?: never }
  );
  rejections?: { turn: number; configFingerprint: string; entries: Array<{ from: AppliedTier; to: AppliedTier }> };
}

export type StoredSession = StoredSessionBase & (
  | { version: 1; applied: AppliedTier; lastRoutedTurn?: number; transition?: StoredTransition }
  | { version: 2; applied: null; lastRoutedTurn?: never; transition?: never }
);

export interface SessionState {
  index: number;
  model: string;
  variant: string | null;
  turn: number;
  forcedTier?: string;
  wouldIndex?: number;
  lastRoutedTurn?: number;
}

export interface Usage {
  contextTokens: number;
  cachedTokens: number;
  outputTokens: number;
}
