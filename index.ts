import { Plugin } from "@opencode/plugin";
import { ALIAS_ID, registerAlias } from "./src/alias";
import { parseConfig, validateTiers } from "./src/config";
import { askJev } from "./src/jev";
import { createControl } from "./src/control";
import { createJsonlLogger } from "./src/log";
import { estimateStepCost, toTierInfos } from "./src/policy";
import { createRouter } from "./src/router";
import { openLedger } from "./src/spend";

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
    const { config } = parseConfig(ctx.options);

    const catalog = new Map<string, { variants: string[] }>();
    const models = new Map<
      string,
      { price: { input: number; output: number; cacheRead: number; cacheWrite: number }; context: number; output: number }
    >();
    const listed = await ctx.model.list();
    for (const model of (listed as any).data as any[]) {
      if (!config.providers.includes(model.providerID)) continue;
      const id = (model.modelID ?? model.id) as string;
      catalog.set(id, { variants: (model.variants ?? []).map((variant: any) => variant.id) });
      const cost = model.cost?.[0];
      if (cost) {
        models.set(id, {
          price: {
            input: cost.input,
            output: cost.output,
            cacheRead: cost.cache?.read ?? 0,
            cacheWrite: cost.cache?.write ?? 0,
          },
          context: model.limit.context,
          output: model.limit.output,
        });
      }
    }

    const explicit = Array.isArray((ctx.options as { tiers?: unknown }).tiers);
    const validated = validateTiers(config.tiers, catalog, explicit);
    config.tiers = validated.tiers;
    const log = createJsonlLogger(config.decisionsLogPath);
    log({ at: new Date().toISOString(), source: "config", mode: config.mode, budget: config.budget, classifier: config.classifier.model, tiers: config.tiers.map((tier) => tier.name) });
    for (const warning of validated.warnings) log({ at: new Date().toISOString(), source: "config", warning });

    const tiers = toTierInfos(config.tiers, models);
    if (tiers.length < 2) {
      log({ at: new Date().toISOString(), source: "config", error: "fewer than 2 priced tiers" });
      return;
    }

    await registerAlias(ctx, {
      providers: config.providers,
      aliasID: ALIAS_ID,
      sourceModelID: config.sourceModelID,
    });

    if (tiers.length !== config.tiers.length) {
      const priced = new Set(tiers.map((info) => info.tier.name));
      for (const tier of config.tiers) {
        if (!priced.has(tier.name)) {
          log({ at: new Date().toISOString(), source: "config", warning: `tier ${tier.name} dropped: model ${tier.model} has no catalogue price and no usd override` });
        }
      }
      config.tiers = tiers.map((info) => info.tier);
    }

    const ledger = await openLedger(config.ledgerPath);
    const lastStep = new Map<string, { input: number; output: number; cacheRead: number; cacheWrite: number }>();
    const stepModels = new Map<string, string>();

    const router = createRouter({
      config: () => config,
      tiers,
      ledger,
      log,
      askJev: (input) =>
        askJev(
          {
            decisions: (request) => ctx.experimental.generate.decisions(request as never),
            config,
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

    const control = createControl({
      router,
      config,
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

    for (const providerID of config.providers) {
      await ctx.session.hook(
        "experimental.model.resolve",
        (event) => router.onModelResolve(event as never),
        { providerID },
      );
    }
    await ctx.session.hook("prompt", (event) => router.onPrompt(event as never));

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
            const price = served ? models.get(served)?.price : undefined;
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

    return () => controller.abort();
  },
});
