import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULT_FALLBACK_TIER, DEFAULT_KIND_MINIMUM, DEFAULT_TIERS, parseConfigObject } from "./config";
import type { RouterConfig } from "./types";

export const CONFIG_DIR = join(homedir(), ".local", "share", "opencode", "tier-router");
export const CONFIG_PATH = join(CONFIG_DIR, "config.json");

export interface StoredConfig {
  config: RouterConfig;
  source: "defaults" | "file" | "migrated";
  errors: string[];
  optionsIgnored: boolean;
  mtimeMs: number;
  routingAllowed: boolean;
}

/** The document a fresh install gets. Every key is explicit, no implicit defaults. */
export function defaultsJson(): Record<string, unknown> {
  return {
    version: 1,
    providers: ["opencode-go"],
    mode: "auto",
    feedback: "information",
    tiers: DEFAULT_TIERS.map((tier) => ({ ...tier })),
    classifier: {
      model: "opencode-go/jev-1.14",
      timeoutMs: 900,
      minPromptChars: 12,
      confidenceThreshold: 0.34,
    },
    kindMinimumTier: { ...DEFAULT_KIND_MINIMUM },
    budget: { softRatio: 0.7, hardRatio: 0.9 },
    cache: { minTokens: 20_000, minTierDelta: 1, maxPenaltyUsd: 0.05 },
    downgradeDelta: 1,
    fallbackTier: DEFAULT_FALLBACK_TIER,
    cascade: { mode: "off", targetTier: "pro", gateThreshold: 0.5, gateTimeoutMs: 1_500, fetchTimeoutMs: 30_000 },
  };
}

/** Serialises a parsed config back into the stored document shape. */
export function documentOf(config: RouterConfig): Record<string, unknown> {
  return {
    version: 1,
    providers: config.providers,
    mode: config.mode,
    feedback: config.feedback,
    tiers: config.tiers.map((tier) => ({ ...tier })),
    classifier: { ...config.classifier },
    kindMinimumTier: { ...config.kindMinimumTier },
    budget: {
      ...(config.budget.dailyUsd === undefined ? {} : { dailyUsd: config.budget.dailyUsd }),
      ...(config.budget.monthlyUsd === undefined ? {} : { monthlyUsd: config.budget.monthlyUsd }),
      softRatio: config.budget.softRatio,
      hardRatio: config.budget.hardRatio,
    },
    cache: { ...config.cache },
    downgradeDelta: config.downgradeDelta,
    fallbackTier: config.fallbackTier,
    cascade: { ...config.cascade },
  };
}

const CONFIG_KEYS = [
  "providers",
  "mode",
  "feedback",
  "tiers",
  "classifier",
  "kindMinimumTier",
  "budget",
  "cache",
  "downgradeDelta",
  "fallbackTier",
  "cascade",
];

const hasConfigKeys = (options: unknown): boolean => {
  if (typeof options !== "object" || options === null) return false;
  return CONFIG_KEYS.some((key) => key in (options as Record<string, unknown>));
};

const writeAtomic = (path: string, document: unknown): void => {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(document, null, 2)}\n`, "utf8");
  renameSync(tmp, path);
};

/**
 * Reads the single config file. Creates it from defaults when missing, copies
 * `options` into it once when that is the case, and never rewrites an existing
 * file. A schema-invalid file leaves the defaults active and reports why.
 */
export async function loadConfigFile(path: string, options: unknown): Promise<StoredConfig> {
  let text: string | undefined;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return {
        config: parseConfigObject(defaultsJson()), source: "defaults",
        errors: [String((error as Error)?.message ?? error)], optionsIgnored: false, mtimeMs: 0,
        routingAllowed: false,
      };
    }
    text = undefined;
  }

  if (text === undefined) {
    const migrate = hasConfigKeys(options);
    let document: Record<string, unknown>;
    let config: RouterConfig;
    const errors: string[] = [];
    if (migrate) {
      try {
        config = parseConfigObject(options);
        document = documentOf(config);
      } catch (error) {
        return {
          config: parseConfigObject(defaultsJson()), source: "defaults",
          errors: [String((error as Error)?.message ?? error)], optionsIgnored: true, mtimeMs: 0,
          routingAllowed: false,
        };
      }
    } else {
      document = defaultsJson();
      config = parseConfigObject(document);
    }
    try {
      writeAtomic(path, document);
    } catch (error) {
      errors.push(`config file not written: ${String((error as Error)?.message ?? error)}`);
    }
    return {
      config,
      source: migrate ? "migrated" : "defaults",
      errors,
      optionsIgnored: migrate,
      mtimeMs: 0,
      routingAllowed: true,
    };
  }

  try {
    const document = JSON.parse(text) as unknown;
    if (typeof document !== "object" || document === null || Array.isArray(document)) throw new TypeError("config must be an object");
    return {
      config: parseConfigObject(document),
      source: "file",
      errors: [],
      optionsIgnored: false,
      mtimeMs: 0,
      routingAllowed: true,
    };
  } catch (error) {
    return {
      config: parseConfigObject(defaultsJson()),
      source: "defaults",
      errors: [String((error as Error)?.message ?? error)],
      optionsIgnored: false,
      mtimeMs: 0,
      routingAllowed: false,
    };
  }
}

/**
 * Validates and writes the config document atomically. A refused document
 * leaves the existing file untouched.
 */
export async function writeConfigFile(
  path: string,
  config: unknown,
): Promise<{ ok: true } | { ok: false; errors: string[] }> {
  let document: Record<string, unknown>;
  try {
    const parsed = parseConfigObject(config);
    document = documentOf(parsed);
  } catch (error) {
    return { ok: false, errors: [String((error as Error)?.message ?? error)] };
  }
  try {
    writeAtomic(path, document);
    return { ok: true };
  } catch (error) {
    return { ok: false, errors: [`config file not written: ${String((error as Error)?.message ?? error)}`] };
  }
}

export interface ConfigSnapshot {
  config: RouterConfig;
  revision: number;
  routingAllowed: boolean;
}

export interface ConfigStore {
  current(): RouterConfig;
  snapshot(): ConfigSnapshot;
  errors: string[];
  optionsIgnored: boolean;
  replace(config: RouterConfig): void;
  refresh(force?: boolean): void;
}

const RECHECK_MS = 1_000;

/**
 * Keeps the active config in memory and re-reads the shared file when its mtime
 * changes, so a save made by any instance reaches every running server. A file
 * that disappears or stops parsing leaves the last valid config in place.
 */
export async function openConfigStore(deps: { path: string; options: unknown }): Promise<ConfigStore> {
  const stored = await loadConfigFile(deps.path, deps.options);
  let config = stored.config;
  let revision = 0;
  let routingAllowed = stored.routingAllowed;
  let errors = [...stored.errors];
  let lastCheck = 0;
  let lastMtime = stored.routingAllowed ? mtimeOf(deps.path) : undefined;

  const refresh = (force = false): void => {
    const now = Date.now();
    if (!force && now - lastCheck < RECHECK_MS) return;
    lastCheck = now;
    const mtime = mtimeOf(deps.path);
    if (mtime === undefined || (!force && mtime === lastMtime)) return;
    try {
      const document = JSON.parse(readFileSync(deps.path, "utf8")) as unknown;
      if (typeof document !== "object" || document === null || Array.isArray(document)) throw new TypeError("config must be an object");
      config = parseConfigObject(document);
      lastMtime = mtime;
      revision++;
      routingAllowed = true;
      errors = [];
    } catch (error) {
      errors = [String((error as Error)?.message ?? error)];
    }
  };

  return {
    current() {
      refresh();
      return config;
    },
    snapshot() {
      refresh();
      return { config, revision, routingAllowed };
    },
    get errors() {
      return errors;
    },
    get optionsIgnored() {
      return stored.optionsIgnored;
    },
    replace(next) {
      config = next;
      revision++;
      routingAllowed = true;
      errors = [];
      lastMtime = mtimeOf(deps.path);
    },
    refresh,
  };
}

function mtimeOf(path: string): number | undefined {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return undefined;
  }
}
