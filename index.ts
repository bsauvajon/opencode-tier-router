import { Model, Plugin, Tool } from "@opencode/plugin/effect";
import { Effect, Queue, Schema, Stream, type JsonSchema } from "effect";
import { ALIAS_ID, ALIAS_NAME } from "./src/alias";
import { checkTiers } from "./src/catalog";
import { createCascade } from "./src/cascade";
import { createConfirmation } from "./src/confirmation";
import { CONFIG_PATH, openConfigStore } from "./src/configstore";
import { createControl } from "./src/control";
import { askJev, parseModel } from "./src/jev";
import { createJsonlLogger, readCascadeDecisions, readRoutingDecisions } from "./src/log";
import { createOutcomeTracker } from "./src/outcome";
import { estimateStepCost, toTierInfos } from "./src/policy";
import { createRouter, type Turn } from "./src/router";
import { createSessionStateStore } from "./src/session-state";
import { TierRouterRpc } from "./src/rpc";
import { createHandlers, type ModelOption } from "./src/rpc-handlers";
import { openLedger } from "./src/spend";
import type { RouterConfig, RoutingEvent, TierInfo } from "./src/types";

const MAX_TURN_CHARS = 2_000;

const fullTextOf = (message: Record<string, unknown>): string => {
  if (typeof message.text === "string") return message.text;
  const content: unknown[] = Array.isArray(message.content) ? message.content : [];
  return content
    .flatMap((part) => typeof part === "object" && part !== null && "type" in part && part.type === "text" && "text" in part && typeof part.text === "string" ? [part.text] : [])
    .join("\n");
};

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
  effect: (ctx) => Effect.gen(function* () {
    const attempt = <A>(run: (signal: AbortSignal) => Promise<A>) => Effect.tryPromise({ try: run, catch: () => new Error("tier-router operation failed") });
    const instanceID = crypto.randomUUID();
    const store = yield* attempt(() => openConfigStore({ path: CONFIG_PATH, options: ctx.options }));
    const log = createJsonlLogger(store.current().decisionsLogPath);
    log({
      at: new Date().toISOString(),
      source: "config",
      path: CONFIG_PATH,
      mode: store.current().mode,
      errors: store.errors.map(() => "invalid or unreadable configuration"),
      optionsIgnored: store.optionsIgnored,
    });

    const providers = store.current().providers;
    const catalog = new Map<string, { variants: string[] }>();
    const prices = new Map<string, { price: { input: number; output: number; cacheRead: number; cacheWrite: number }; context: number; output: number }>();
    const modelOptions: ModelOption[] = [];
    const listed = yield* ctx.model.list();
    for (const model of listed.data) {
      if (!providers.includes(model.providerID)) continue;
      const id = model.modelID;
      const variants = (model.variants ?? []).map((variant) => variant.id);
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

    const ledger = yield* attempt(() => openLedger(store.current().ledgerPath));
    const lastStep = new Map<string, { input: number; output: number; cacheRead: number; cacheWrite: number }>();
    const stepModels = new Map<string, string>();
    const autoSessions = new Set<string>();
    const lastAssistantMessage = new Map<string, string>();

    const outcomeTracker = createOutcomeTracker({
      log,
      tiers: () => currentTiers,
      now: () => Date.now(),
    });

    const confirmation = createConfirmation({ location: ctx.location.directory, version: ctx.app.version, instanceID });
    yield* Effect.addFinalizer(() => attempt(() => confirmation.dispose()).pipe(Effect.ignore));
    const routingEvents = yield* Queue.unbounded<{ type: "routing"; event: RoutingEvent } | { type: "changed"; at: number }>();
    const stateStore = createSessionStateStore({
      get: async (key, signal) => {
        signal?.throwIfAborted();
        const value = await Effect.runPromise(ctx.storage.get(key), signal ? { signal } : undefined);
        signal?.throwIfAborted();
        return value;
      },
      set: async (key, value, signal) => {
        signal?.throwIfAborted();
        if (!Schema.is(Schema.Json)(value)) throw new TypeError("Session state must be JSON");
        await Effect.runPromise(ctx.storage.set(key, value), signal ? { signal } : undefined);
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
      emit: (event) => { Queue.offerUnsafe(routingEvents, { type: "routing", event }); },
      ledger,
      log: (event) => log(event.source === "error" ? { ...event, message: "routing operation failed" } : event),
      askJev: (input, signal) =>
        askJev(
          {
            decisions: async (request, requestSignal) => {
              const apiRequest = { ...request, model: Schema.decodeUnknownSync(Model.Ref)(request.model) } as Parameters<typeof ctx.experimental.generate.decisions>[0];
              const result = await Effect.runPromise(ctx.experimental.generate.decisions(apiRequest), { signal: requestSignal });
              return { ...result, answers: result.answers.map((answer) => answer.type === "choice" || answer.type === "score" ? { ...answer, probabilities: [...answer.probabilities] } : answer) };
            },
            config: store.current(),
            log,
            ledger,
            now: () => Date.now(),
            onError: () => log({ at: new Date().toISOString(), source: "jev-error", message: "classifier request failed" }),
          },
          input,
          signal,
        ),
      readTurns: async (sessionID, signal) => {
        signal?.throwIfAborted();
        const result = await Effect.runPromise(ctx.session.context({ sessionID: sessionID as Parameters<typeof ctx.session.context>[0]["sessionID"] }), signal ? { signal } : undefined);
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

    const cascade = createCascade({
      config: () => store.current(),
      tiers: () => currentTiers,
      ledger,
      log,
      spend: () => ledger.snapshot(),
      onEscalated: (sessionID, model, variant) => {
        const messageID = lastAssistantMessage.get(sessionID);
        if (messageID) outcomeTracker.escalated({ assistantMessageID: messageID, model, variant: variant ?? undefined });
      },
      decisions: async (request) => {
        const apiRequest = { ...request, model: Schema.decodeUnknownSync(Model.Ref)(request.model) } as Parameters<typeof ctx.experimental.generate.decisions>[0];
        const result = await Effect.runPromise(ctx.experimental.generate.decisions(apiRequest));
        return { ...result, answers: result.answers.map((answer) => answer.type === "choice" || answer.type === "score" ? { ...answer, probabilities: [...answer.probabilities] } : answer) } as never;
      },
      now: () => Date.now(),
      isAutoSession: (sessionID) => autoSessions.has(sessionID),
      lastUserPrompt: async (sessionID) => {
        try {
          const result = await Effect.runPromise(ctx.session.context({ sessionID: sessionID as Parameters<typeof ctx.session.context>[0]["sessionID"] }));
          const messages: unknown[] = Array.isArray(result) ? result : typeof result === "object" && result !== null && "messages" in result && Array.isArray(result.messages) ? result.messages : [];
          const last = [...messages].reverse().find((message) => typeof message === "object" && message !== null && "type" in message && message.type === "user");
          if (!last || typeof last !== "object") return "";
          return fullTextOf(last as Record<string, unknown>);
        } catch {
          return "";
        }
      },
    });

    const handlers = createHandlers({
      path: CONFIG_PATH,
      store,
      router,
      ledger,
      models: modelOptions,
      checkTiers: tiersCheck,
      tiersFor: (config) => tiersFor(config).tiers,
      decisions: () => readRoutingDecisions(store.current().decisionsLogPath, 30),
      cascadeDecisions: () => readCascadeDecisions(store.current().decisionsLogPath, 30),
      probe: async () => {
        const started = Date.now();
        const model = parseModel(store.current().classifier.model);
        await Effect.runPromise(ctx.experimental.generate.decisions({
          model: Schema.decodeUnknownSync(Model.Ref)(model),
          input: [{ type: "text", text: "ping" }],
          questions: [{ type: "predicate", name: "ping", instructions: "Is this a ping?" }],
        }));
        return { model: `${model.providerID}/${model.id}`, latencyMs: Date.now() - started };
      },
      emit: () => {},
    });

    const registration = yield* ctx.rpc.register(TierRouterRpc, {
      hostIdentity: () => Effect.succeed({ instanceID }),
      getConfig: () => attempt(() => handlers.getConfig({})).pipe(Effect.orDie),
      saveConfig: (input) => Effect.gen(function* () {
        const result = yield* attempt(() => handlers.saveConfig(input as { config: unknown }));
        if (result.ok) {
          refreshTiers();
          Queue.offerUnsafe(routingEvents, { type: "changed", at: Date.now() });
        }
        return result;
      }).pipe(Effect.orDie),
      resetConfig: () => Effect.gen(function* () {
        const result = yield* attempt(() => handlers.resetConfig({}));
        if (result.ok) {
          refreshTiers();
          Queue.offerUnsafe(routingEvents, { type: "changed", at: Date.now() });
        }
        return result;
      }).pipe(Effect.orDie),
      status: () => attempt(() => handlers.status({})).pipe(Effect.orDie),
      probeClassifier: () => attempt(() => handlers.probeClassifier({})).pipe(Effect.orDie),
    });
    yield* Effect.forever(Effect.flatMap(Queue.take(routingEvents), (item) => (item.type === "routing"
      ? registration.events.emit("routing", { ...item.event })
      : registration.events.emit("changed", { at: item.at })).pipe(Effect.ignore))).pipe(Effect.forkScoped);

    const control = createControl({
      router,
      config: store.current(),
      notify: async (sessionID, text) => {
        await Effect.runPromise(ctx.session.synthetic({ sessionID: sessionID as Parameters<typeof ctx.session.synthetic>[0]["sessionID"], text }));
      },
      rate: async (sessionID, rating) => outcomeTracker.rate({ sessionID, rating }),
    });
    yield* ctx.command.transform((editor) => {
      editor.add({
        name: control.command.name,
        description: control.command.description,
        execute: (input) => attempt(() => control.command.execute(input)),
      });
    });
    yield* ctx.tool.transform((editor) => {
      editor.add({
        name: control.tool.name,
        description: control.tool.description,
        input: control.tool.input as JsonSchema.JsonSchema,
        execute: (input, context) => Effect.tryPromise({
          try: () => control.tool.execute(Schema.decodeUnknownSync(Schema.Struct({ tier: Schema.NullOr(Schema.String) }))(input), context),
          catch: (error) => new Tool.Error({ message: String((error as Error)?.message ?? error) }),
        }),
      });
    });

    if (currentTiers.length > 0) {
      const missing: string[] = [];
      yield* ctx.model.transform((editor) => {
        for (const providerID of providers) {
          const source = editor.get(providerID, store.current().sourceModelID);
          if (!source) { missing.push(providerID); continue; }
          const limit = { ...source.limit };
          editor.update(providerID, ALIAS_ID, (model) => {
            model.name = ALIAS_NAME;
            model.limit = limit;
            model.capabilities = { tools: true, input: ["text"], output: ["text"] };
            model.variants = [];
          });
        }
      });
      if (missing.length) {
        log({ at: new Date().toISOString(), source: "config", error: "source model not found" });
      } else {
        for (const providerID of providers) {
          yield* ctx.session.hook(
            "experimental.model.resolve",
            (event) => {
              // Only the primary kind decides the marker: title/compaction
              // resolves (decision models like gpt-6-luna) must not clear it.
              if (event.kind === "primary") {
                if (event.model.id === store.current().aliasID) autoSessions.add(event.sessionID);
                else autoSessions.delete(event.sessionID);
                if (autoSessions.size > 512) autoSessions.clear();
              }
              return attempt((signal) => router.onModelResolve(event, { signal })).pipe(Effect.orDie);
            },
            { providerID },
          );
          yield* ctx.session.hook(
            "http.response",
            (event) => attempt(() => cascade.onHttpResponse(event as never)).pipe(Effect.orDie),
            { providerID },
          );
        }
        yield* ctx.session.hook("prompt", (event) => {
          const promptText = (event as any)?.prompt?.text;
          if (typeof promptText === "string" && autoSessions.has((event as any).sessionID)) {
            outcomeTracker.prompt({ sessionID: (event as any).sessionID, text: promptText });
          }
          return attempt((signal) => router.onPrompt(event, { signal })).pipe(Effect.orDie);
        });
      }
    }

    yield* ctx.event.subscribe({ types: ["session.step.started", "session.step.ended", "session.tool.called", "session.tool.failed"] }).pipe(
      Stream.runForEach((event) => Effect.sync(() => {
          const data = (event as any).data ?? {};
          const type = (event as any).type;
          if (type === "session.step.started") {
            if (typeof data.assistantMessageID === "string" && typeof data.model?.id === "string") {
              stepModels.set(data.assistantMessageID, data.model.id);
              lastAssistantMessage.set(data.sessionID, data.assistantMessageID);
              if (lastAssistantMessage.size > 512) {
                const first = lastAssistantMessage.keys().next().value;
                if (first !== undefined) lastAssistantMessage.delete(first);
              }
              if (autoSessions.has(data.sessionID)) {
                outcomeTracker.started({
                  sessionID: data.sessionID,
                  assistantMessageID: data.assistantMessageID,
                  model: data.model.id,
                  variant: data.model.variant,
                });
              }
            }
            return;
          }
          if (type === "session.tool.called") {
            if (typeof data.assistantMessageID === "string" && autoSessions.has(data.sessionID)) {
              outcomeTracker.toolCalled(data.assistantMessageID);
            }
            return;
          }
          if (type === "session.tool.failed") {
            if (typeof data.assistantMessageID === "string" && autoSessions.has(data.sessionID)) {
              outcomeTracker.toolFailed(data.assistantMessageID);
            }
            return;
          }
          if (type === "session.step.ended") {
            if (stepModels.size > 512) stepModels.clear();
            // On escalation the cascade recorded the corrected strong cost and
            // the hidden draft pass itself; the native record prices the step
            // at the announced (draft) model, so it must be skipped.
            if (!cascade.takeEscalated(data.sessionID)) {
              const reported = typeof data.cost === "number" ? data.cost : 0;
              const status = router.status(data.sessionID);
              const served = stepModels.get(data.assistantMessageID) ?? (status?.unavailable ? undefined : status?.tier.model);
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
            if (typeof data.assistantMessageID === "string" && autoSessions.has(data.sessionID)) {
              outcomeTracker.stepEnded({
                sessionID: data.sessionID,
                assistantMessageID: data.assistantMessageID,
                finish: typeof data.finish === "string" ? data.finish : "unknown",
              });
            }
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
      })),
      Effect.ignore,
      Effect.forkScoped,
    );
  }).pipe(Effect.orDie),
});
