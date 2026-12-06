import { parseConfig } from "../src/config";
import type { SpendLedger } from "../src/spend";
import { toTierInfos } from "../src/policy";
import type { JevDecision } from "../src/jev";
import type { RouterDeps } from "../src/router";
import { createSessionStateStore } from "../src/session-state";
import type { RouterConfig, TaskKind, Tier, TierInfo } from "../src/types";

const entry = (input: number, output: number) => ({
  input,
  output,
  cacheRead: input / 10,
  cacheWrite: 0,
});

const PRICES: Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number }> = {
  "beam-contributor": entry(0, 0),
  "hy4-flash": entry(0.07, 0.281),
  "glm-5.3-flash": entry(0.15, 0.5),
  "deepseek-v4.1-flash": entry(0.15, 0.6),
  "mimo-v2.6-pro": entry(0.435, 0.87),
  "minimax-m4": entry(0.8, 3.1),
  "qwen4-max": entry(1.5, 4.5),
  "kimi-k3.1-pro": entry(2, 10),
  "gemini-4-argon": entry(4, 20),
};

const LIMITS: Record<string, { context: number; output: number }> = {
  "beam-contributor": { context: 1_048_576, output: 131_072 },
  "hy4-flash": { context: 1_048_576, output: 65_536 },
  "glm-5.3-flash": { context: 1_000_000, output: 131_072 },
  "deepseek-v4.1-flash": { context: 1_000_000, output: 384_000 },
  "mimo-v2.6-pro": { context: 1_048_576, output: 131_072 },
  "minimax-m4": { context: 1_000_000, output: 262_144 },
  "qwen4-max": { context: 1_000_000, output: 262_144 },
  "kimi-k3.1-pro": { context: 1_048_576, output: 1_048_576 },
  "gemini-4-argon": { context: 1_048_576, output: 65_536 },
};

/**
 * Ladder used by router tests, deliberately independent from DEFAULT_TIERS: a
 * shipped-default change must not rewrite every routing assertion. The shipped
 * table is covered by test/defaults-routing.test.ts and test/config.test.ts.
 */
export const TEST_TIERS: Tier[] = [
  { name: "quick", model: "glm-5.3-flash", variant: "low" },
  { name: "light", model: "deepseek-v4.1-flash", variant: "low" },
  { name: "standard", model: "mimo-v2.6-pro", variant: null },
  { name: "pro", model: "qwen4-max", variant: "high" },
  { name: "strong", model: "kimi-k3.1-pro", variant: "high" },
  { name: "max", model: "gemini-4-argon", variant: "high" },
];

export const TEST_KIND_MINIMUM: Partial<Record<TaskKind, string>> = {
  plan: "pro",
  review: "pro",
  debug: "standard",
  implement: "standard",
};

export const TEST_FALLBACK_TIER = "quick";

export interface FakeDepsOptions {
  jev: JevDecision | null;
  throws?: boolean;
  mode?: "auto" | "shadow" | "off";
  prompt?: string;
  log?: (entry: Record<string, unknown>) => void;
  spend?: { todayUsd: number; monthUsd: number };
  cached?: number;
  tiers?: Tier[];
  floors?: Partial<Record<TaskKind, string>>;
  fallbackTier?: string;
}

export function fakeDeps(options: FakeDepsOptions): RouterDeps & { calls: number; config(): RouterConfig; tiers(): TierInfo[] } {
  const parsed = parseConfig({
    mode: options.mode ?? "auto",
    tiers: options.tiers ?? TEST_TIERS,
    kindMinimumTier: options.floors ?? TEST_KIND_MINIMUM,
    fallbackTier: options.fallbackTier ?? TEST_FALLBACK_TIER,
  }).config;
  const models = new Map(
    Object.entries(PRICES).map(([id, price]) => [id, { price, ...LIMITS[id] }]),
  );
  const ledger: SpendLedger = {
    record() {},
    snapshot: () => options.spend ?? { todayUsd: 0, monthUsd: 0 },
    daily: () => [],
  };
  const records = new Map<string, unknown>();
  const deps = {
    calls: 0,
    config: () => parsed,
    tiers: () => { const infos = toTierInfos(parsed.tiers, models); return infos; },
    snapshot() { return { config: this.config(), tiers: this.tiers(), revision: 0, routingAllowed: true }; },
    stateStore: createSessionStateStore({ get: async (key) => records.get(key), set: async (key, value) => { records.set(key, structuredClone(value)); } }),
    confirm: async () => ({ kind: "rejected" as const }),
    cancelForm: async () => {},
    emit: () => {},
    ledger,
    askJev: async () => {
      deps.calls += 1;
      if (options.throws) throw new Error("jev down");
      return options.jev;
    },
    readTurns: async () => [{ role: "user" as const, text: options.prompt ?? "implémente le endpoint" }],
    usage: () => ({ contextTokens: 0, cachedTokens: options.cached ?? 0, outputTokens: 0 }),
    log: options.log ?? (() => {}),
  };
  return deps;
}
