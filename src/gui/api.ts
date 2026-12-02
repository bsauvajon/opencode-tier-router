import { createSignal } from "solid-js";
import type { Context } from "@opencode/plugin/gui";
import { TierRouterRpc } from "../rpc";
import type { RouterConfig, Spend } from "../types";

export interface ModelOption {
  model: string;
  variants: string[];
  inputPrice: number;
  outputPrice: number;
  cacheReadPrice: number;
  context: number;
  maxOutput: number;
}

export interface LastDecision {
  at?: string;
  sessionID?: string;
  kind?: string;
  source?: string;
  tier?: string;
  model?: string;
  variant?: string | null;
  confidence?: number;
}

export interface DailySpend {
  day: string;
  usd: number;
}

export interface CascadeStats {
  mode: string;
  last: {
    at?: string;
    gateProbability?: number;
    accepted?: boolean;
    wouldEscalate?: boolean;
    escalated?: boolean;
    draftTier?: string;
    targetTier?: string;
    gateMs?: number;
  } | null;
  recentCount: number;
  wouldEscalateCount: number;
  rate: number | null;
}

export interface StatusPayload {
  mode: string;
  routingActive: boolean;
  lastDecision: LastDecision | null;
  spend: Spend & { daily?: DailySpend[] };
  lastDecisions: LastDecision[];
  cascadeStats?: CascadeStats;
  fileErrors: string[];
  optionsIgnored: boolean;
}

/**
 * Signal store behind the settings page. All writes go through the plugin's
 * RPC, so the server stays the only writer of the config file.
 */
export function createApi(ctx: Context) {
  const [config, setConfig] = createSignal<RouterConfig | null>(null);
  const [models, setModels] = createSignal<ModelOption[]>([]);
  const [status, setStatus] = createSignal<StatusPayload | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  const [dirty, setDirty] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [probe, setProbe] = createSignal<{ ok: boolean; latencyMs?: number; error?: string } | null>(null);

  const rpc = () => ctx.client.rpc(TierRouterRpc) as any;

  const refreshStatus = async (): Promise<void> => {
    setStatus((await rpc().status({})) as StatusPayload);
  };

  /** Reloads everything, but never discards an unsaved draft. */
  const refresh = async (): Promise<void> => {
    const [loaded, state] = await Promise.all([rpc().getConfig({}), rpc().status({})]);
    if (!dirty()) setConfig(loaded.config as RouterConfig);
    setModels((loaded.models ?? []) as ModelOption[]);
    setStatus(state as StatusPayload);
    setError(loaded.errors?.[0] ?? null);
  };

  const patch = (next: Partial<RouterConfig>): void => {
    const current = config();
    if (!current) return;
    setConfig({ ...current, ...next });
    setDirty(true);
  };

  const patchNested = (key: "classifier" | "budget" | "cache" | "cascade", next: Record<string, unknown>): void => {
    const current = config();
    if (!current) return;
    patch({ [key]: { ...(current[key] as object), ...next } } as Partial<RouterConfig>);
  };

  const save = async (): Promise<boolean> => {
    const current = config();
    if (!current) return false;
    setBusy(true);
    try {
      const result = await rpc().saveConfig({ config: current });
      if (!result.ok) {
        setError(result.errors?.[0] ?? "save refused");
        return false;
      }
      setError(null);
      await refresh();
      return true;
    } catch (cause) {
      setError(String((cause as Error)?.message ?? cause));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const resetDefaults = async (): Promise<void> => {
    setBusy(true);
    try {
      // The server owns the defaults: drop the file, keep the options empty, reload.
      const result = await rpc().resetConfig({});
      if (result.ok) {
        await refresh();
        setError(null);
      } else {
        setError(result.errors?.[0] ?? "reset refused");
      }
    } catch (cause) {
      setError(String((cause as Error)?.message ?? cause));
    } finally {
      setBusy(false);
    }
  };

  const testClassifier = async (): Promise<void> => {
    setProbe({ ok: true, latencyMs: undefined });
    try {
      const result = await rpc().probeClassifier({});
      setProbe(result);
    } catch (cause) {
      setProbe({ ok: false, error: String((cause as Error)?.message ?? cause) });
    }
  };

  return {
    config,
    models,
    status,
    error,
    dirty,
    busy,
    probe,
    refresh,
    refreshStatus,
    patch,
    patchNested,
    save,
    resetDefaults,
    testClassifier,
  };
}

export type Api = ReturnType<typeof createApi>;
