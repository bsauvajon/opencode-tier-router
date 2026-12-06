import type {
  Price,
  RouterConfig,
  SessionState,
  Signals,
  Spend,
  TaskKind,
  Tier,
  TierInfo,
} from "./types";

export type DecisionSource =
  | "jev"
  | "heuristic"
  | "sticky"
  | "forced"
  | "fallback"
  | "budget"
  | "cache"
  | "capacity"
  | "tiny";

export interface DecisionInput {
  config: RouterConfig;
  tiers: TierInfo[];
  decision: { index: number; kind: TaskKind; confidence: number } | null;
  state: SessionState;
  spend: Spend;
  signals: Signals;
  isNewTurn: boolean;
  outputTokens: number;
}

export interface Decision {
  index: number;
  reason: string;
  source: DecisionSource;
  /** Index the classifier asked for, before any guard, or null when no classifier ran. */
  proposed: number | null;
  /** Task kind from the classifier, or null when no classifier ran. */
  taskKind: TaskKind | null;
}

export interface StepTokens {
  input?: number;
  output?: number;
  reasoning?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

/** Estimated cost of one step, for accounts where OpenCode reports cost 0 (subscription plans). */
export function estimateStepCost(tokens: StepTokens, price: Price): number {
  return (
    (tokens.input ?? 0) * price.input +
    ((tokens.output ?? 0) + (tokens.reasoning ?? 0)) * price.output +
    (tokens.cacheRead ?? 0) * price.cacheRead +
    (tokens.cacheWrite ?? 0) * price.cacheWrite
  ) / 1_000_000;
}

/** Marginal cost of the next call, pricing the already-cached share at the cache rate. */
export function estimateNextCallUsd(
  price: Price,
  contextTokens: number,
  cachedTokens: number,
  outputTokens: number,
): number {
  const cached = Math.min(contextTokens, Math.max(0, cachedTokens));
  const fresh = Math.max(0, contextTokens - cached);
  return (cached * price.cacheRead + fresh * price.input + outputTokens * price.output) / 1_000_000;
}

export function estimateCallUsd(price: Price, inputTokens: number, outputTokens: number): number {
  return (inputTokens * price.input + outputTokens * price.output) / 1_000_000;
}

const clampIndex = (index: number, tiers: TierInfo[]): number =>
  Math.min(tiers.length - 1, Math.max(0, Number.isFinite(index) ? index : 0));

const indexOfTier = (tiers: TierInfo[], name: string | undefined): number | undefined => {
  if (!name) return undefined;
  return tiers.findIndex((tier) => tier.tier.name === name) >= 0
    ? tiers.findIndex((tier) => tier.tier.name === name)
    : undefined;
};

const fits = (tier: TierInfo, contextTokens: number, outputTokens: number): boolean =>
  tier.context >= contextTokens && tier.output >= outputTokens;

/**
 * Applies the guards in a fixed order: forced tier, confidence, kind floor,
 * capacity, budget, stickiness, cache. The first guard that refuses decides.
 */
export function decide(input: DecisionInput): Decision {
  const { config, tiers, decision, state, spend, signals, isNewTurn, outputTokens } = input;
  const current = clampIndex(state.index, tiers);
  const proposed = decision ? decision.index : null;
  const taskKind = decision ? decision.kind : null;
  const at = (index: number, source: DecisionSource): Decision => ({
    index: clampIndex(index, tiers),
    reason: source,
    source,
    proposed,
    taskKind,
  });

  const forced = indexOfTier(tiers, state.forcedTier);
  if (forced !== undefined) {
    const overBudget =
      config.budget.dailyUsd !== undefined &&
      spend.todayUsd >= config.budget.dailyUsd * config.budget.hardRatio;
    return overBudget ? at(0, "budget") : at(forced, "forced");
  }

  if (!decision) return at(current, "sticky");
  if (decision.confidence < config.classifier.confidenceThreshold) return at(current, "sticky");

  let target = clampIndex(decision.index, tiers);
  const minimum = indexOfTier(tiers, config.kindMinimumTier[decision.kind]);
  if (minimum !== undefined && target < minimum) target = minimum;
  const afterKindFloor = target;

  if (!fits(tiers[target], signals.contextTokens, outputTokens)) {
    const affordable = tiers.findIndex((tier) => fits(tier, signals.contextTokens, outputTokens));
    if (affordable < 0) return at(current, "capacity");
    target = affordable;
    if (target === current) return at(current, "capacity");
    return at(target, "capacity");
  }

  const daily = config.budget.dailyUsd;
  if (daily !== undefined && spend.todayUsd >= daily * config.budget.hardRatio) return at(0, "budget");
  if (daily !== undefined) {
    const margin = daily * config.budget.softRatio - spend.todayUsd;
    if (margin > 0) {
      while (
        target > 0 &&
        estimateNextCallUsd(tiers[target].price, signals.contextTokens, signals.lastCachedTokens, outputTokens) >
          margin
      ) {
        target -= 1;
      }
      if (target !== afterKindFloor) return at(target, "budget");
    } else {
      return at(0, "budget");
    }
  }

  const monthly = config.budget.monthlyUsd;
  if (monthly !== undefined && spend.monthUsd >= monthly * config.budget.hardRatio) return at(0, "budget");

  if (target !== current && signals.lastCachedTokens >= config.cache.minTokens) {
    const delta = Math.abs(target - current);
    const savings =
      estimateNextCallUsd(tiers[current].price, signals.contextTokens, signals.lastCachedTokens, outputTokens) -
      estimateNextCallUsd(tiers[target].price, signals.contextTokens, 0, outputTokens);
    if (delta < config.cache.minTierDelta || savings <= config.cache.maxPenaltyUsd) {
      return at(current, "cache");
    }
  }

  if (target > current) return at(target, "jev");
  if (target < current) {
    const dropsFarEnough = current - target >= config.downgradeDelta;
    if (!isNewTurn || !dropsFarEnough) return at(current, "sticky");
  }

  return at(target, "jev");
}

/** Builds the priced ladder the policy works on. */
export function toTierInfos(
  tiers: Tier[],
  models: Map<string, { price: Price; context: number; output: number }>,
): TierInfo[] {
  const infos: TierInfo[] = [];
  tiers.forEach((tier) => {
    const model = models.get(tier.model);
    if (!model && !tier.usd) return;
    infos.push({
      index: infos.length,
      tier,
      price: tier.usd
        ? { input: tier.usd.input, output: tier.usd.output, cacheRead: tier.usd.cacheRead, cacheWrite: tier.usd.cacheWrite ?? 0 }
        : model!.price,
      context: model?.context ?? 0,
      output: model?.output ?? Number.MAX_SAFE_INTEGER,
    });
  });
  return infos;
}
