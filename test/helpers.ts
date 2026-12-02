import { parseConfig } from "../src/config";
import type { SpendLedger } from "../src/spend";
import { toTierInfos } from "../src/policy";
import type { JevDecision } from "../src/jev";
import type { RouterDeps } from "../src/router";
import { createSessionStateStore } from "../src/session-state";
import type { RouterConfig, TierInfo } from "../src/types";

const entry = (input: number, output: number) => ({
  input,
  output,
  cacheRead: input / 10,
  cacheWrite: 0,
});

const PRICES: Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number }> = {
  "glm-5.3-flash": entry(0.15, 0.5),
  "deepseek-v4.1-flash": entry(0.15, 0.6),
  "mimo-v2.6-pro": entry(0.435, 0.87),
  "qwen4-max": entry(1.5, 4.5),
  "kimi-k3.1-pro": entry(2, 10),
  "gemini-4-argon": entry(4, 20),
};

const LIMITS: Record<string, { context: number; output: number }> = {
  "glm-5.3-flash": { context: 1_000_000, output: 131_072 },
  "deepseek-v4.1-flash": { context: 1_000_000, output: 384_000 },
  "mimo-v2.6-pro": { context: 1_048_576, output: 131_072 },
  "qwen4-max": { context: 1_000_000, output: 262_144 },
  "kimi-k3.1-pro": { context: 1_048_576, output: 1_048_576 },
  "gemini-4-argon": { context: 1_048_576, output: 65_536 },
};

export interface FakeDepsOptions {
  jev: JevDecision | null;
  throws?: boolean;
  mode?: "auto" | "shadow" | "off";
  prompt?: string;
  log?: (entry: Record<string, unknown>) => void;
  spend?: { todayUsd: number; monthUsd: number };
  cached?: number;
}

export function fakeDeps(options: FakeDepsOptions): RouterDeps & { calls: number; config(): RouterConfig; tiers(): TierInfo[] } {
  const parsed = parseConfig({ mode: options.mode ?? "auto" }).config;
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
