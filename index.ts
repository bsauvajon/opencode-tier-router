import { Plugin } from "@opencode/plugin";
import { ALIAS_ID, registerAlias } from "./src/alias";
import { parseConfigObject } from "./src/config";
import { CONFIG_PATH, openConfigStore } from "./src/configstore";
import { createControl } from "./src/control";
import { askJev, parseModel } from "./src/jev";
import { createJsonlLogger, readDecisions } from "./src/log";
import { estimateStepCost, toTierInfos } from "./src/policy";
import { createRouter } from "./src/router";
import { TierRouterRpc } from "./src/rpc";
import { createHandlers, type ModelOption } from "./src/rpc-handlers";
import { openLedger } from "./src/spend";
import type { RouterConfig, TierInfo } from "./src/types";

const MAX_TURN_CHARS = 2_000;

const textOf = (message: any): string => {
  if (typeof message?.text === "string") return message.text.slice(0, MAX_TURN_CHARS);
  const content = Array.isArray(message?.content) ? message.content : [];
  return content
    .filter((part: any) => part?.type === "text" && typeof part.text === "string")
    .map((part: any) => part.text as string)
    .join("\n")
    .slice(0, MAX_TURN_CHARS);
};

export default Plugin.define({
  id: "tier-router",
  async setup(ctx) {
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

    const checkTiers = (config: RouterConfig): string[] => {
      const errors: string[] = [];
      for (const tier of config.tiers) {
        const entry = catalog.get(tier.model);
        if (!entry) {
          errors.push(`tier ${tier.name}: model ${tier.model} not in the provider catalog`);
          continue;
        }
        if (tier.variant !== null && !entry.variants.includes(tier.variant)) {
          errors.push(`tier ${tier.name}: model ${tier.model} has no variant ${tier.variant}`);
        }
        if (!prices.has(tier.model) && !tier.usd) {
          errors.push(`tier ${tier.name}: model ${tier.model} has no price and no usd override`);
        }
      }
      if (config.tiers.length < 2) errors.push("at least 2 tiers are required");
      return errors;
    };

    let currentTiers: TierInfo[] = [];
    const refreshTiers = (): void => {
      const config = store.current();
      let tiers = toTierInfos(config.tiers, prices);
      if (tiers.length < 2) {
        const source = prices.get(config.sourceModelID);
        if (source) {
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
      currentTiers = tiers;
      if (currentTiers.length < 2) {
        log({ at: new Date().toISOString(), source: "config", error: "routing inactive: no usable tier" });
      }
    };
    refreshTiers();

    const ledger = await openLedger(store.current().ledgerPath);
    const lastStep = new Map<string, { input: number; output: number; cacheRead: number; cacheWrite: number }>();
    const stepModels = new Map<string, string>();

    const router = createRouter({
      config: () => store.current(),
      tiers: () => currentTiers,
      ledger,
      log,
      askJev: (input) =>
        askJev(
          {
            decisions: (request) => ctx.experimental.generate.decisions(request as never),
            config: store.current(),
            onError: (message) => log({ at: new Date().toISOString(), source: "jev-error", message }),
          },
          input,
        ),
      readTurns: async (sessionID) => {
        const messages = await ctx.session.context({ sessionID } as never);
        const turns = (messages as any[])
          .filter((message) => message?.type === "user" || message?.type === "assistant")
          .map((message) => ({
            role: message.type === "user" ? ("user" as const) : ("assistant" as const),
            text: textOf(message),
          }))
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
      checkTiers,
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
      await registration.dispose();
    };
  },
});
