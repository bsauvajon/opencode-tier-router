import { defaultsJson, loadConfigFile, writeConfigFile, type ConfigStore } from "./configstore";
import { parseConfigObject } from "./config";
import type { Router } from "./router";
import type { SpendLedger } from "./spend";
import type { RouterConfig, Tier, TierInfo } from "./types";

export interface ModelOption {
  model: string;
  variants: string[];
  inputPrice: number;
  outputPrice: number;
  cacheReadPrice: number;
  context: number;
  maxOutput: number;
}

export interface HandlerDeps {
  path: string;
  store: ConfigStore;
  router: Router;
  ledger: SpendLedger;
  models: ModelOption[];
  checkTiers: (config: RouterConfig) => string[];
  tiersFor: (config: RouterConfig) => TierInfo[];
  decisions: () => Record<string, unknown>[];
  cascadeDecisions: () => Record<string, unknown>[];
  probe: () => Promise<{ model: string; latencyMs: number }>;
  emit: (at: number) => void;
  now?: () => number;
}

const asTiers = (config: unknown): Tier[] => parseConfigObject(config).tiers;

/** Server side of the settings screen. Pure enough to test without a plugin context. */
export function createHandlers(deps: HandlerDeps) {
  const now = deps.now ?? Date.now;

  return {
    async getConfig(_input: Record<string, never>) {
      return {
        config: deps.store.current() as unknown as Record<string, unknown>,
        models: deps.models as unknown as Record<string, unknown>[],
        errors: [...deps.store.errors],
        optionsIgnored: deps.store.optionsIgnored,
      };
    },

    async saveConfig(input: { config: unknown }) {
      const current = deps.store.current();
      let next: RouterConfig;
      try {
        next = parseConfigObject(input.config);
      } catch (error) {
        return { ok: false, errors: [String((error as Error)?.message ?? error)] };
      }
      if (JSON.stringify(next.providers) !== JSON.stringify(current.providers)) {
        return {
          ok: false,
          errors: ["restart required: providers changed; edit the file and restart OpenCode"],
        };
      }
      const tierErrors = deps.checkTiers(next);
      if (tierErrors.length > 0) return { ok: false, errors: tierErrors };

      const written = await writeConfigFile(deps.path, input.config);
      if (!written.ok) return written;

      deps.store.replace(next);
      deps.emit(now());
      return { ok: true, errors: [] };
    },

    async resetConfig(_input: Record<string, never>) {
      const document = defaultsJson();
      const defaults = parseConfigObject(document);
      if (JSON.stringify(defaults.providers) !== JSON.stringify(deps.store.current().providers)) {
        return {
          ok: false,
          errors: ["restart required: providers changed; edit the file and restart OpenCode"],
        };
      }
      const written = await writeConfigFile(deps.path, document);
      if (!written.ok) return written;
      deps.store.replace(parseConfigObject(document));
      deps.emit(now());
      return { ok: true, errors: [] };
    },

    async status(_input: Record<string, never>) {
      const { config, routingAllowed } = deps.store.snapshot();
      const decisions = deps.decisions();
      const tierErrors = deps.checkTiers(config);
      const cascadeEntries = deps
        .cascadeDecisions()
        .filter((entry) => typeof entry.source === "string" && entry.source.startsWith("cascade"))
        .slice(0, 30);
      const wouldEscalateCount = cascadeEntries.filter((entry) => entry.wouldEscalate === true).length;
      const newest = cascadeEntries[0];
      return {
        mode: config.mode,
        routingActive: routingAllowed && deps.tiersFor(config).length >= 2,
        lastDecision: decisions[0] ?? null,
        spend: {
          ...(deps.ledger.snapshot(now()) as unknown as Record<string, unknown>),
          daily: deps.ledger.daily(7, now()),
        },
        lastDecisions: decisions,
        cascadeStats: {
          mode: config.cascade.mode,
          last: newest
            ? {
                at: newest.at,
                gateProbability: newest.gateProbability,
                accepted: newest.accepted,
                wouldEscalate: newest.wouldEscalate,
                escalated: newest.escalated,
                draftTier: newest.draftTier,
                targetTier: newest.targetTier,
                gateMs: newest.gateMs,
              }
            : null,
          recentCount: cascadeEntries.length,
          wouldEscalateCount,
          rate: cascadeEntries.length > 0 ? wouldEscalateCount / cascadeEntries.length : null,
        },
        fileErrors: [...deps.store.errors, ...tierErrors],
        optionsIgnored: deps.store.optionsIgnored,
      };
    },

    async probeClassifier(_input: Record<string, never>) {
      const started = Date.now();
      try {
        const result = await deps.probe();
        return { ok: true, model: result.model, latencyMs: result.latencyMs || Date.now() - started };
      } catch (error) {
        return { ok: false, error: String((error as Error)?.message ?? error).slice(0, 300) };
      }
    },
  };
}

/** Reads back a document after a save, for callers that need the persisted form. */
export async function reloadFromDisk(path: string, options: unknown) {
  return loadConfigFile(path, options);
}

export type Handlers = ReturnType<typeof createHandlers>;
export type TierLoader = typeof asTiers;
