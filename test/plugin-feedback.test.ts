import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit, Queue, Scope, Stream } from "effect";
import { DEFAULT_SOURCE_MODEL_ID } from "../src/config";
import { TEST_FALLBACK_TIER, TEST_KIND_MINIMUM, TEST_TIERS } from "./helpers";

if (!process.env.TIER_ROUTER_INTEGRATION_CHILD) {
  test("plugin Effect integration in an isolated home", async () => {
    const home = mkdtempSync(join(tmpdir(), "tier-router-feedback-"));
    try {
      const child = Bun.spawn([process.execPath, "test", import.meta.path], {
        env: { ...process.env, HOME: home, TIER_ROUTER_INTEGRATION_CHILD: "1" },
        stdout: "pipe", stderr: "pipe",
      });
      const [stdout, stderr, status] = await Promise.all([
        new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
      ]);
      expect({ status, output: stdout + stderr }).toEqual({ status: 0, output: expect.any(String) });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
} else {
  type RuntimeOptions = { invalid?: boolean; confirmation?: boolean; gate?: "get" | "set" | "classifier" | "context"; failGet?: boolean; missingSource?: boolean };
  const cancelled: string[] = [];

  async function setup(options: RuntimeOptions = {}) {
    const { defaultsJson, CONFIG_PATH } = await import("../src/configstore");
    mkdirSync(join(process.env.HOME!, ".local/share/opencode/tier-router"), { recursive: true });
    writeFileSync(CONFIG_PATH, options.invalid ? '{"password":SECRET_TEST_VALUE}' : JSON.stringify({ ...defaultsJson(), tiers: TEST_TIERS, kindMinimumTier: TEST_KIND_MINIMUM, fallbackTier: TEST_FALLBACK_TIER, feedback: options.confirmation ? "confirmation" : "information" }));
    const plugin = (await import("../index")).default;
    const scope = await Effect.runPromise(Scope.make());
    const inputEvents = await Effect.runPromise(Queue.unbounded<any>());
    const hooks = new Map<string, (event: any) => Effect.Effect<void>>();
    const data = new Map<string, unknown>();
    const aliases: Array<{ providerID: string; id: string; model: any }> = [];
    const emitted: any[] = [];
    const active = new Set<string>();
    let subscriptionStopped = false;
    let subscriptionStarted = false;
    let rpc: any;
    let formID = "";
    let eventStream!: ReadableStreamDefaultController<Uint8Array>;
    let timerCallback: (() => void) | undefined;
    let formReady!: () => void;
    const formCreated = new Promise<void>((resolve) => { formReady = resolve; });
    const { Service } = await import("@opencode/client/service");
    const originalDiscover = Service.discover;
    const originalFetch = globalThis.fetch;
    const originalTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    Service.discover = async () => ({ url: "http://tier-router-test", auth: undefined });
    globalThis.setTimeout = ((fn: TimerHandler, delay?: number, ...args: unknown[]) => {
      if (delay === 60_000) { timerCallback = () => { if (typeof fn === "function") fn(...args); }; formReady(); return 123456 as unknown as ReturnType<typeof setTimeout>; }
      return originalTimeout(fn, delay, ...args);
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => { if (id !== (123456 as unknown as ReturnType<typeof setTimeout>)) originalClearTimeout(id); }) as typeof clearTimeout;
    const send = (value: unknown) => { try { eventStream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(value)}\n\n`)); } catch { /* closed stream */ } };
    globalThis.fetch = Object.assign(async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/info") return Response.json({ version: "2.4.2", pid: process.pid, urls: [], paths: { tmp: "/tmp" } });
      if (url.pathname === "/api/rpc/tier-router/hostIdentity") return Response.json({ output: await Effect.runPromise(rpc.hostIdentity({})) });
      if (url.pathname === "/api/event") return new Response(new ReadableStream<Uint8Array>({ start(controller) { eventStream = controller; send({ id: "evt_connected", type: "server.connected", data: {} }); } }), { headers: { "content-type": "text/event-stream" } });
      if (url.pathname === "/api/session/ses_confirmation/form" && init.method === "POST") {
        const body = JSON.parse(String(init.body)); formID = body.id;
        return Response.json({ data: { ...body, sessionID: "ses_confirmation" } });
      }
      if (url.pathname === `/api/session/ses_confirmation/form/${formID}` && init.method === "DELETE") {
        cancelled.push(`ses_confirmation:${formID}`); return new Response(null, { status: 204 });
      }
      throw new Error(`unexpected test request ${url.pathname}`);
    }, { preconnect: originalFetch.preconnect }) as typeof fetch;
    let release!: () => void;
    let entered!: () => void;
    let operationSignal: AbortSignal | undefined;
    const gateEntered = new Promise<void>((resolve) => { entered = resolve; });
    const wait = (signal: AbortSignal) => new Promise<void>((resolve) => { operationSignal = signal; release = resolve; entered(); });
    const models = [...new Set([DEFAULT_SOURCE_MODEL_ID, ...TEST_TIERS.map((tier) => tier.model)])].map((modelID) => ({
      providerID: "opencode-go", modelID, variants: [{ id: "low" }, { id: "high" }],
      cost: [{ input: 1, output: 1, cache: { read: 0, write: 0 } }], limit: { context: 1_000_000, output: 16_000 },
    }));
    const registration = { dispose: Effect.void };
    let registrationID = 0;
    const register = <A,>(effect: Effect.Effect<A>) => {
      const id = String(registrationID++);
      return Effect.acquireRelease(effect.pipe(Effect.tap(() => Effect.sync(() => { active.add(id); }))), () => Effect.sync(() => { active.delete(id); }));
    };
    const ctx = {
      options: {}, app: { version: "2.4.2" }, location: { directory: "/project" },
      model: {
        list: () => Effect.succeed({ data: models }),
        transform: (fn: any) => register(Effect.sync(() => { fn({
          get: (providerID: string, modelID: string) => options.missingSource ? undefined : models.find((model) => model.providerID === providerID && model.modelID === modelID),
          update: (providerID: string, id: string, update: (model: any) => void) => {
            const model = { name: "old", limit: {}, capabilities: {}, variants: [{ id: "old" }] };
            update(model); aliases.push({ providerID, id, model });
          },
        }); return registration; })),
      },
      storage: {
        get: (key: string) => options.failGet ? Effect.die(new Error("storage unavailable")) : options.gate === "get" ? Effect.tryPromise({ try: async (signal) => { await wait(signal); return data.get(key); }, catch: (error) => error }) : Effect.sync(() => data.get(key)),
        set: (key: string, value: unknown) => options.gate === "set" ? Effect.tryPromise({ try: async (signal) => { await wait(signal); if (!signal.aborted) data.set(key, structuredClone(value)); }, catch: (error) => error }) : Effect.sync(() => { data.set(key, structuredClone(value)); }),
      },
      experimental: { generate: { decisions: () => options.gate === "classifier" ? Effect.tryPromise({ try: async (signal) => { await wait(signal); return { answers: [{ name: "deserved_tier", type: "score", score: 3, confidence: 1, probabilities: [] }] }; }, catch: (error) => error }) : Effect.succeed({ answers: [{ name: "deserved_tier", type: "score", score: 3, confidence: 1, probabilities: [] }] }) } },
      session: {
        hook: (name: string, fn: any) => register(Effect.sync(() => { hooks.set(name, fn); return registration; })),
        context: () => options.gate === "context" ? Effect.tryPromise({ try: async (signal) => { await wait(signal); return [{ type: "user", text: "Implement a complex endpoint" }]; }, catch: (error) => error }) : Effect.succeed([{ type: "user", text: "Implement a complex endpoint with concurrency safeguards SECRET_TEST_VALUE" }]),
        synthetic: () => Effect.void,
      },
      rpc: { register: (_definition: unknown, handlers: any) => register(Effect.sync(() => { rpc = handlers; return { ...registration, events: { emit: (name: string, payload: unknown) => Effect.sync(() => { emitted.push({ name, payload }); }) } }; })) },
      command: { transform: () => register(Effect.succeed(registration)) },
      tool: { transform: () => register(Effect.succeed(registration)) },
      event: { subscribe: () => Stream.unwrap(Effect.sync(() => { subscriptionStarted = true; return Stream.fromQueue(inputEvents); })).pipe(Stream.ensuring(Effect.sync(() => { subscriptionStopped = true; }))) },
    };
    expect(typeof (plugin as any).effect).toBe("function");
    await Effect.runPromise(Effect.provideService((plugin as any).effect(ctx), Scope.Scope, scope));
    const run = (event: any, controller = new AbortController()) => Effect.runPromise(hooks.get("experimental.model.resolve")!(event), { signal: controller.signal }).catch(() => undefined);
    return { data, aliases, emitted, rpc, hooks, inputEvents, gateEntered, active, subscription: () => ({ started: subscriptionStarted, stopped: subscriptionStopped }), signal: () => operationSignal, release: () => release(), run,
      formCreated, formID: () => formID, lateReply: () => send({ id: "evt_reply", created: 1, type: "form.replied", location: { directory: "/project" }, data: { id: formID, sessionID: "ses_confirmation", answer: { decision: "accept" } } }), fireTimeout: () => timerCallback?.(),
      close: async () => { await Effect.runPromise(Scope.close(scope, Exit.void)); Service.discover = originalDiscover; globalThis.fetch = originalFetch; globalThis.setTimeout = originalTimeout; globalThis.clearTimeout = originalClearTimeout; }, configPath: CONFIG_PATH };
  }
  const event = (sessionID: string) => ({ sessionID, kind: "primary", model: { providerID: "opencode-go", id: "auto" } });

  test("the plugin's registered transform configures the auto model from the source", async () => {
    const f = await setup();
    try {
      expect(f.aliases).toEqual([{ providerID: "opencode-go", id: "auto", model: {
        name: "Auto (tier router)", limit: { context: 1_000_000, output: 16_000 },
        capabilities: { tools: true, input: ["text"], output: ["text"] }, variants: [],
      } }]);
      expect(f.hooks.has("experimental.model.resolve")).toBe(true);
    } finally { await f.close(); }
  });

  test("the plugin does not install routing hooks when its source model is missing", async () => {
    const f = await setup({ missingSource: true });
    try {
      expect(f.aliases).toEqual([]);
      expect(f.hooks.has("experimental.model.resolve")).toBe(false);
      const log = readFileSync(join(process.env.HOME!, ".local/share/opencode/tier-router/decisions.jsonl"), "utf8");
      expect(log).toContain("source model not found");
    } finally { await f.close(); }
  });

  test("routing RPC declares session-scoped, bounded metadata", async () => {
    const { TierRouterRpc } = await import("../src/rpc");
    const routing = (TierRouterRpc.events as Record<string, any>).routing;
    expect(routing).toBeDefined();
    expect(routing.schema.required).toContain("sessionID");
    expect(routing.schema.required).toContain("status");
    expect(routing.schema.additionalProperties).toBe(false);
    expect(JSON.stringify(routing.schema)).not.toContain("prompt");
  });

  test("status disables routing when initial configuration was invalid", async () => {
    const { createHandlers } = await import("../src/rpc-handlers");
    const { parseConfigObject } = await import("../src/config");
    const config = parseConfigObject({});
    const handlers = createHandlers({
      path: "", store: { current: () => config, snapshot: () => ({ config, revision: 0, routingAllowed: false }),
        errors: ["invalid config"], optionsIgnored: false, replace: () => {}, refresh: () => {} },
      router: { tiers: () => config.tiers.map((tier, index) => ({ index, tier })) } as never,
      ledger: { snapshot: () => ({}), daily: () => [] } as never,
      models: [], checkTiers: () => [], tiersFor: () => config.tiers.map((tier, index) => ({ index, tier, price: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, context: 1, output: 1 })), decisions: () => [], cascadeDecisions: () => [], probe: async () => ({ model: "", latencyMs: 0 }), emit: () => {},
    });
    expect((await handlers.status({})).routingActive).toBe(false);
  });

  test("malformed configuration does not leak its contents into the log", async () => {
    const f = await setup({ invalid: true });
    const logPath = join(process.env.HOME!, ".local/share/opencode/tier-router/decisions.jsonl");
    expect(readFileSync(logPath, "utf8")).not.toContain("SECRET_TEST_VALUE");
    expect((await Effect.runPromise(f.rpc.status({})) as { routingActive: boolean }).routingActive).toBe(false);
    await f.close();
  });

  for (const gate of ["get", "set", "classifier", "context"] as const) test(`interrupting ${gate} prevents late selection`, async () => {
    const f = await setup({ gate }); const request = event(`ses_${gate}`); const controller = new AbortController();
    const fiber = f.run(request, controller); await f.gateEntered; controller.abort(); await fiber;
    try {
      try { expect(f.signal()?.aborted).toBe(true); } finally { f.release(); }
      await new Promise((resolve) => setTimeout(resolve, 20));
      if (gate === "set") expect(f.data.has(`tier-router:session:${request.sessionID}`)).toBe(false);
      expect(request.model.id).toBe("auto");
      expect(f.emitted).toEqual([]);
    } finally { await f.close(); }
  });

  test("interrupted storage write cannot commit after release", async () => {
    const f = await setup({ gate: "set" }); const request = event("ses_late_write"); const controller = new AbortController();
    try {
      const fiber = f.run(request, controller); await f.gateEntered; controller.abort(); await fiber; f.release();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(f.data.has("tier-router:session:ses_late_write")).toBe(false);
    } finally { await f.close(); }
  });

  test("storage failure rejects the prompt hook instead of being treated as an absent session", async () => {
    const f = await setup({ failGet: true });
    await expect(Effect.runPromise(f.hooks.get("prompt")!({ sessionID: "ses_failure" }))).rejects.toThrow();
    expect(f.data.size).toBe(0); await f.close();
  });

  test("closing plugin scope releases registrations, subscription and confirmation", async () => {
    const f = await setup();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.active.size).toBeGreaterThan(0); expect(f.subscription().started).toBe(true);
    await f.close();
    expect(f.active.size).toBe(0); expect(f.subscription().stopped).toBe(true);
  });

  test("step started only records accounting and never finalizes a routing selection", async () => {
    const f = await setup();
    await Effect.runPromise(Queue.offer(f.inputEvents, { type: "session.step.started", data: { sessionID: "ses_started", assistantMessageID: "msg_started", model: { id: "qwen4-max" } } }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.data.size).toBe(0); expect(f.emitted).toEqual([]);
    await f.close();
  });

  test("interruption during confirmation invalidates late replies and cancels the targeted form", async () => {
    cancelled.length = 0;
    const f = await setup({ confirmation: true }); const request = event("ses_confirmation"); const controller = new AbortController();
    const fiber = f.run(request, controller); await f.formCreated; controller.abort(); await fiber;
    f.lateReply(); f.fireTimeout();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(request.model.id).toBe("auto"); expect(cancelled).toContain(`ses_confirmation:${f.formID()}`);
    expect(f.emitted).toEqual([]); await f.close();
  });

  test("closing plugin scope cancels an outstanding native confirmation", async () => {
    cancelled.length = 0;
    const f = await setup({ confirmation: true }); const request = event("ses_confirmation");
    const fiber = f.run(request); await f.formCreated; await f.close(); await fiber;
    f.lateReply(); f.fireTimeout();
    expect(request.model.id).toBe("auto");
    expect(cancelled).toContain(`ses_confirmation:${f.formID()}`);
    expect(f.active.size).toBe(0);
  });

  test("RPC identifies the instance and publishes no prompt or secret", async () => {
    const f = await setup(); const identity = await Effect.runPromise(f.rpc.hostIdentity({})) as { instanceID: string };
    expect(identity.instanceID).toBeString();
    expect(await Effect.runPromise(f.rpc.hostIdentity({}))).toEqual(identity);
    const request = event("ses_rpc"); await f.run(request);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.emitted.some((item) => item.name === "routing" && item.payload.sessionID === "ses_rpc")).toBe(true);
    expect(JSON.stringify(f.emitted)).not.toContain("SECRET_TEST_VALUE");
    await f.close();
    const next = await setup();
    expect((await Effect.runPromise(next.rpc.hostIdentity({})) as { instanceID: string }).instanceID).not.toBe(identity.instanceID);
    await next.close();
  });

  test("external config changes produce a coherent tier snapshot and invalid reload preserves it", async () => {
    const f = await setup();
    const document = JSON.parse(readFileSync(f.configPath, "utf8"));
    document.tiers[3].model = "kimi-k3.1-pro";
    writeFileSync(f.configPath, JSON.stringify(document));
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const request = event("ses_external"); await f.run(request);
    expect(request.model.id).toBe("kimi-k3.1-pro");
    writeFileSync(f.configPath, "{"); await new Promise((resolve) => setTimeout(resolve, 1100));
    const again = event("ses_external_again"); await f.run(again);
    expect(again.model.id).toBe("kimi-k3.1-pro"); await f.close();
  });
}
