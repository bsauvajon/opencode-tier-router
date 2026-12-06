import { homedir } from "node:os";
import { join } from "node:path";
import type { CascadeMode, FeedbackMode, Mode, RouterConfig, TaskKind, Tier } from "./types";

export const DEFAULT_TIERS: Tier[] = [
  { name: "quick", model: "beam-contributor", variant: "low" },
  { name: "light", model: "hy4-flash", variant: "none" },
  { name: "standard", model: "deepseek-v4.1-flash", variant: "high" },
  { name: "pro", model: "minimax-m4", variant: "high" },
  { name: "strong", model: "qwen4-max", variant: "high" },
  { name: "max", model: "kimi-k3.1-pro", variant: "max" },
];

const DEFAULT_DIR = join(homedir(), ".local", "share", "opencode", "tier-router");

export const DEFAULT_KIND_MINIMUM: Partial<Record<TaskKind, string>> = {
  plan: "pro",
  review: "pro",
  debug: "standard",
  implement: "standard",
  refactor: "pro",
  explain: "standard",
  chat: "quick",
};

export const DEFAULT_FALLBACK_TIER = "standard";

/** Model the `auto` alias is derived from (limits/capabilities) and the single-tier fallback. */
export const DEFAULT_SOURCE_MODEL_ID = "beam-contributor";

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const fail = (key: string, expected: string): never => {
  throw new TypeError(`tier-router: ${key} must be ${expected}`);
};

const optionalNumber = (value: unknown, key: string): number | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) fail(key, "a non-negative number");
  return value as number;
};

const numberOr = (value: unknown, key: string, fallback: number): number =>
  optionalNumber(value, key) ?? fallback;

const parseTiers = (value: unknown): Tier[] | undefined => {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) fail("tiers", "a non-empty array");
  return (value as unknown[]).map((raw, index) => {
    if (!isObject(raw)) fail(`tiers[${index}]`, "an object");
    const entry = raw as Record<string, unknown>;
    if (typeof entry.name !== "string" || entry.name.length === 0) fail(`tiers[${index}].name`, "a string");
    if (typeof entry.model !== "string" || entry.model.length === 0) fail(`tiers[${index}].model`, "a string");
    const variant = entry.variant;
    if (variant !== null && typeof variant !== "string") fail(`tiers[${index}].variant`, "a string or null");
    const usd = entry.usd;
    if (usd !== undefined && (!isObject(usd) || typeof usd.input !== "number" || typeof usd.output !== "number")) {
      fail(`tiers[${index}].usd`, "an object with numeric input and output");
    }
    return {
      name: entry.name as string,
      model: entry.model as string,
      variant: variant as string | null,
      ...(usd === undefined
        ? {}
        : {
            usd: {
              input: (usd as any).input as number,
              output: (usd as any).output as number,
              cacheRead: ((usd as any).cacheRead as number) ?? 0,
              cacheWrite: ((usd as any).cacheWrite as number) ?? 0,
            },
          }),
    };
  });
};

/** Parses a config document (file or legacy options) into a complete configuration. Never touches the network. */
export function parseConfigObject(options: unknown): RouterConfig {
  const raw = isObject(options) ? options : {};
  const classifier = isObject(raw.classifier) ? raw.classifier : {};
  const budget = isObject(raw.budget) ? raw.budget : {};
  const cache = isObject(raw.cache) ? raw.cache : {};
  const cascade = isObject(raw.cascade) ? raw.cascade : {};
  const providers = Array.isArray(raw.providers)
    ? raw.providers.filter((p): p is string => typeof p === "string")
    : ["opencode-go"];
  const mode = raw.mode ?? "auto";
  if (mode !== "auto" && mode !== "shadow" && mode !== "off") fail("mode", '"auto", "shadow" or "off"');
  const feedback = raw.feedback === undefined ? "information" : raw.feedback;
  if (feedback !== "information" && feedback !== "confirmation") fail("feedback", '"information" or "confirmation"');
  const kindMinimumTier = isObject(raw.kindMinimumTier)
    ? (raw.kindMinimumTier as Partial<Record<TaskKind, string>>)
    : { ...DEFAULT_KIND_MINIMUM };

  return {
    
      providers,
      aliasID: "auto",
      sourceModelID: DEFAULT_SOURCE_MODEL_ID,
      mode: mode as Mode,
      feedback: feedback as FeedbackMode,
      tiers: parseTiers(raw.tiers) ?? DEFAULT_TIERS.map((tier) => ({ ...tier })),
      classifier: {
        model: typeof classifier.model === "string" ? classifier.model : "opencode-go/jev-1.14",
        timeoutMs: numberOr(classifier.timeoutMs, "classifier.timeoutMs", 900),
        minPromptChars: numberOr(classifier.minPromptChars, "classifier.minPromptChars", 12),
        confidenceThreshold: numberOr(
          classifier.confidenceThreshold,
          "classifier.confidenceThreshold",
          0.34,
        ),
        maxCostUsd: numberOr(classifier.maxCostUsd, "classifier.maxCostUsd", 0.01),
        estimatedUsdPerCall: optionalNumber(classifier.estimatedUsdPerCall, "classifier.estimatedUsdPerCall"),
      },
      kindMinimumTier,
      budget: {
        dailyUsd: optionalNumber(budget.dailyUsd, "budget.dailyUsd"),
        monthlyUsd: optionalNumber(budget.monthlyUsd, "budget.monthlyUsd"),
        softRatio: numberOr(budget.softRatio, "budget.softRatio", 0.7),
        hardRatio: numberOr(budget.hardRatio, "budget.hardRatio", 0.9),
      },
      cache: {
        minTokens: numberOr(cache.minTokens, "cache.minTokens", 20_000),
        minTierDelta: numberOr(cache.minTierDelta, "cache.minTierDelta", 1),
        maxPenaltyUsd: numberOr(cache.maxPenaltyUsd, "cache.maxPenaltyUsd", 0.05),
      },
      downgradeDelta: numberOr(raw.downgradeDelta, "downgradeDelta", 1),
      fallbackTier: typeof raw.fallbackTier === "string" ? raw.fallbackTier : DEFAULT_FALLBACK_TIER,
      decisionsLogPath: join(DEFAULT_DIR, "decisions.jsonl"),
      ledgerPath: join(DEFAULT_DIR, "spend.jsonl"),
      cascade: parseCascade(cascade),
  } as RouterConfig;
}

const parseCascade = (raw: Record<string, unknown>): RouterConfig["cascade"] => {
  const mode = raw.mode ?? "off";
  if (mode !== "off" && mode !== "shadow" && mode !== "auto") {
    fail("cascade.mode", '"off", "shadow" or "auto"');
  }
  const gateThreshold = numberOr(raw.gateThreshold, "cascade.gateThreshold", 0.5);
  if (gateThreshold > 1) fail("cascade.gateThreshold", "a probability between 0 and 1");
  const gateTimeoutMs = numberOr(raw.gateTimeoutMs, "cascade.gateTimeoutMs", 1_500);
  const fetchTimeoutMs = numberOr(raw.fetchTimeoutMs, "cascade.fetchTimeoutMs", 30_000);
  if (gateTimeoutMs <= 0) fail("cascade.gateTimeoutMs", "a positive number");
  if (fetchTimeoutMs <= 0) fail("cascade.fetchTimeoutMs", "a positive number");
  return {
    mode: mode as CascadeMode,
    targetTier: typeof raw.targetTier === "string" && raw.targetTier.length > 0 ? raw.targetTier : "pro",
    gateThreshold,
    gateTimeoutMs,
    fetchTimeoutMs,
  };
};

/** Backwards-compatible wrapper used by tests and legacy call sites. */
export function parseConfig(options: unknown): { config: RouterConfig; warnings: string[] } {
  return { config: parseConfigObject(options), warnings: [] };
}

export interface CatalogEntry {
  variants: string[];
}

/**
 * Keeps only tiers the provider can actually serve. An explicit table with an
 * unusable entry is a configuration error; the shipped default drops unusable
 * tiers with a warning instead of refusing to start.
 */
export function validateTiers(
  tiers: Tier[],
  catalog: Map<string, CatalogEntry>,
  explicit: boolean,
): { tiers: Tier[]; warnings: string[] } {
  const kept: Tier[] = [];
  const warnings: string[] = [];
  for (const tier of tiers) {
    const entry = catalog.get(tier.model);
    let reason: string | undefined;
    if (!entry) reason = `model ${tier.model} not in provider catalog`;
    else if (tier.variant === null && entry.variants.length > 0)
      reason = `model ${tier.model} exposes efforts (${entry.variants.join(", ")}) so variant cannot be null`;
    else if (tier.variant !== null && !entry.variants.includes(tier.variant))
      reason = `model ${tier.model} has no variant ${tier.variant}`;
    if (reason) {
      const message = `tier-router: tier ${tier.name} dropped: ${reason}`;
      if (explicit) throw new Error(message);
      warnings.push(message);
      continue;
    }
    kept.push(tier);
  }
  if (kept.length < 2) {
    throw new Error(
      `tier-router: fewer than 2 paliers are usable (${kept.length}); configure at least 2 valid tiers`,
    );
  }
  return { tiers: kept, warnings };
}
