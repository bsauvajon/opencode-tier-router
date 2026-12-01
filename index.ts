import { Plugin } from "@opencode/plugin";
import { Schema } from "effect";
import { ALIAS_ID, registerAlias } from "./src/alias";
import { checkTiers } from "./src/catalog";
import { createConfirmation } from "./src/confirmation";
import { CONFIG_PATH, openConfigStore } from "./src/configstore";
import { createControl } from "./src/control";
import { askJev, parseModel } from "./src/jev";
import { createJsonlLogger, readDecisions } from "./src/log";
import { estimateStepCost, toTierInfos } from "./src/policy";
import { createRouter, type Turn } from "./src/router";
import { createSessionStateStore } from "./src/session-state";
import { TierRouterRpc } from "./src/rpc";
import { createHandlers, type ModelOption } from "./src/rpc-handlers";
import { openLedger } from "./src/spend";
import type { RouterConfig, TierInfo } from "./src/types";

const MAX_TURN_CHARS = 2_000;

const textOf = (message: Record<string, unknown>): string => {
  if (typeof message.text === "string") return message.text.slice(0, MAX_TURN_CHARS);
  const content: unknown[] = Array.isArray(message.content) ? message.content : [];
  return content
    .flatMap((part) => typeof part === "object" && part !== null && "type" in part && part.type === "text" && "text" in part && typeof part.text === "string" ? [part.text] : [])
    .join("\n")
    .slice(0, MAX_TURN_CHARS);
};

export default Plugin.define({
  id: "tier-router",
  async setup(ctx) {
    const instanceID = crypto.randomUUID();
    const store = await openConfigStore({ path: CONFIG_PATH, options: ctx.options });
    const log = createJsonlLogger(store.current().decisionsLogPath);
    log({
      at: new Date().toISOString(),
      source: "config",
      path: CONFIG_PATH,
      mode: store.current().mode,
      errors: store.errors,
      optionsIgnored: store.optionsIgnored,
    });

    const providers = store.current().providers;
    const catalog = new Map<string, { variants: string[] }>();
    const prices = new Map<string, { price: { input: number; output: number; cacheRead: number; cacheWrite: number }; context: number; output: number }>();
    const modelOptions: ModelOption[] = [];
    const listed = await ctx.model.list();
    for (const model of (listed as any).data as any[]) {
      if (!providers.includes(model.providerID)) continue;
      const id = (model.modelID ?? model.id) as string;
      const variants = (model.variants ?? []).map((variant: any) => variant.id as string);
      catalog.set(id, { variants });
      const cost = model.cost?.[0];
      if (!cost) continue;
      const price = {
        input: cost.input,
        output: cost.output,
        cacheRead: cost.cache?.read ?? 0,
        cacheWrite: cost.cache?.write ?? 0,
      };
      prices.set(id, { price, context: model.limit.context, output: model.limit.output });
      modelOptions.push({
        model: id,
        variants,
        inputPrice: price.input,
        outputPrice: price.output,
        cacheReadPrice: price.cacheRead,
        context: model.limit.context,
        maxOutput: model.limit.output,
      });
    }

    const priced = new Set(prices.keys());
    const tiersCheck = (config: Parameters<typeof checkTiers>[0]) => checkTiers(config, catalog, priced);

    let currentTiers: TierInfo[] = [];
    const tiersFor = (config: RouterConfig): { tiers: TierInfo[]; sourceFallback: boolean } => {
      let tiers = toTierInfos(config.tiers, prices);
      let sourceFallback = false;
      if (tiers.length < 2) {
        const source = prices.get(config.sourceModelID);
        if (source) {
          sourceFallback = true;
          tiers = [
            {
              index: 0,
              tier: { name: "fallback", model: config.sourceModelID, variant: null },
              price: source.price,
              context: source.context,
              output: source.output,
            },
          ];
        }
      }
      return { tiers, sourceFallback };
    };
    const refreshTiers = (): void => {
      currentTiers = tiersFor(store.current()).tiers;
      if (currentTiers.length < 2) {
        log({ at: new Date().toISOString(), source: "config", error: "routing inactive: no usable tier" });
      }
    };
    refreshTiers();

    const ledger = await openLedger(store.current().ledgerPath);
    const lastStep = new Map<string, { input: number; output: number; cacheRead: number; cacheWrite: number }>();
    const stepModels = new Map<string, string>();

    const confirmation = createConfirmation({ location: ctx.location.directory, version: ctx.app.version, instanceID });
    const stateStore = createSessionStateStore({
      get: async (key, signal) => {
        signal?.throwIfAborted();
        const value = await ctx.storage.get(key);
        signal?.throwIfAborted();
        return value;
      },
      set: async (key, value, signal) => {
        signal?.throwIfAborted();
        if (!Schema.is(Schema.Json)(value)) throw new TypeError("Session state must be JSON");
        await ctx.storage.set(key, value);
        signal?.throwIfAborted();
      },
    });
    const router = createRouter({
      snapshot: () => {
        const snapshot = store.snapshot();
        return { ...snapshot, ...tiersFor(snapshot.config) };
      },
      stateStore,
      confirm: confirmation.confirm,
      cancelForm: confirmation.cancel,
      emit: () => {},
      ledger,
      log,
      askJev: (input, signal) =>
        askJev(
          {
            decisions: (request) => ctx.experimental.generate.decisions(request as never),
            config: store.current(),
            onError: (message) => log({ at: new Date().toISOString(), source: "jev-error", message }),
          },
          input,
          signal,
        ),
      readTurns: async (sessionID, signal) => {
        signal?.throwIfAborted();
        const result: unknown = await ctx.session.context({ sessionID });
        signal?.throwIfAborted();
        const messages: unknown[] = Array.isArray(result) ? result : typeof result === "object" && result !== null && "messages" in result && Array.isArray(result.messages) ? result.messages : [];
        const turns = messages
          .flatMap<Turn>((message) => {
            if (typeof message !== "object" || message === null || !("type" in message) || (message.type !== "user" && message.type !== "assistant")) return [];
            return [{ role: message.type, text: textOf(message as Record<string, unknown>) }];
          })
          .filter((turn) => turn.text.length > 0);
        let lastUser = turns.length - 1;
        while (lastUser >= 0 && turns[lastUser].role !== "user") lastUser -= 1;
        if (lastUser < 0) return turns.slice(-4);
        return turns.slice(Math.max(0, lastUser - 2));
      },
      usage: (sessionID) => {
        const last = lastStep.get(sessionID);
        return {
          contextTokens: last ? last.input + last.cacheRead + last.cacheWrite : 0,
          cachedTokens: last?.cacheRead ?? 0,
          outputTokens: last?.output ?? 0,
        };
      },
    });

    const handlers = createHandlers({
      path: CONFIG_PATH,
      store,
      router,
      ledger,
      models: modelOptions,
      checkTiers: tiersCheck,
      decisions: () =>
        readDecisions(store.current().decisionsLogPath, 60).filter((entry) => typeof entry.tier === "string").slice(0, 30),
      probe: async () => {
        const started = Date.now();
        const model = parseModel(store.current().classifier.model);
        await ctx.experimental.generate.decisions({
          model,
          input: [{ type: "text", text: "ping" }],
          questions: [{ type: "predicate", name: "ping", instructions: "Is this a ping?" }],
        } as never);
        return { model: `${model.providerID}/${model.id}`, latencyMs: Date.now() - started };
      },
      emit: () => {},
    });

    const registration = await ctx.rpc.register(TierRouterRpc, {
      hostIdentity: async () => ({ instanceID }),
      getConfig: (input) => handlers.getConfig(input as never) as never,
      saveConfig: (async (input: { config: unknown }) => {
        const result = await handlers.saveConfig(input);
        if (result.ok) {
          refreshTiers();
          await registration.events.emit("changed", { at: Date.now() });
        }
        return result as never;
      }) as never,
      resetConfig: (async (input: unknown) => {
        const result = await handlers.resetConfig(input as never);
        if (result.ok) {
          refreshTiers();
          await registration.events.emit("changed", { at: Date.now() });
        }
        return result as never;
      }) as never,
      status: (input) => handlers.status(input as never) as never,
      probeClassifier: (input) => handlers.probeClassifier(input as never) as never,
    });

    const control = createControl({
      router,
      config: store.current(),
      notify: async (sessionID, text) => {
        await ctx.session.synthetic({ sessionID, text } as never);
      },
    });
    await ctx.command.transform((editor) => {
      editor.add({
        name: control.command.name,
        description: control.command.description,
        execute: (input) => control.command.execute(input as never),
      });
    });
    await ctx.tool.transform((editor) => {
      editor.add({
        name: control.tool.name,
        description: control.tool.description,
        input: control.tool.input as never,
        execute: (input, context) => control.tool.execute(input as never, context as never),
      });
    });

    if (currentTiers.length > 0) {
      try {
        await registerAlias(ctx, {
          providers,
          aliasID: ALIAS_ID,
          sourceModelID: store.current().sourceModelID,
        });
        for (const providerID of providers) {
          await ctx.session.hook(
            "experimental.model.resolve",
            (event) => router.onModelResolve(event as never),
            { providerID },
          );
        }
        await ctx.session.hook("prompt", (event) => router.onPrompt(event as never));
      } catch (error) {
        log({
          at: new Date().toISOString(),
          source: "config",
          error: String((error as Error)?.message ?? error),
        });
      }
    }

    const controller = new AbortController();
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: ["session.step.started", "session.step.ended"],
          signal: controller.signal,
        })) {
          const data = (event as any).data ?? {};
          if ((event as any).type === "session.step.started") {
            if (typeof data.assistantMessageID === "string" && typeof data.model?.id === "string") {
              stepModels.set(data.assistantMessageID, data.model.id);
            }
            continue;
          }
          if (typeof data.assistantMessageID === "string") {
            const reported = typeof data.cost === "number" ? data.cost : 0;
            const served = stepModels.get(data.assistantMessageID) ?? router.status(data.sessionID)?.tier.model;
            if (stepModels.size > 512) stepModels.clear();
            const price = served ? prices.get(served)?.price : undefined;
            const estimate = price
              ? estimateStepCost(
                  {
                    input: data.tokens?.input,
                    output: data.tokens?.output,
                    reasoning: data.tokens?.reasoning,
                    cacheRead: data.tokens?.cache?.read ?? data.tokens?.cacheRead,
                    cacheWrite: data.tokens?.cache?.write ?? data.tokens?.cacheWrite,
                  },
                  price,
                )
              : 0;
            const costUsd = reported > 0 ? reported : estimate;
            if (costUsd > 0) ledger.record({ id: data.assistantMessageID, at: Date.now(), costUsd });
          }
          if (typeof data.sessionID === "string") {
            const tokens = data.tokens ?? {};
            lastStep.set(data.sessionID, {
              input: tokens.input ?? 0,
              output: (tokens.output ?? 0) + (tokens.reasoning ?? 0),
              cacheRead: tokens.cache?.read ?? tokens.cacheRead ?? 0,
              cacheWrite: tokens.cache?.write ?? tokens.cacheWrite ?? 0,
            });
          }
        }
      } catch {
        /* the subscription ends when the plugin unloads */
      }
    })();

    return async () => {
      controller.abort();
      await confirmation.dispose();
      await registration.dispose();
    };
  },
});
