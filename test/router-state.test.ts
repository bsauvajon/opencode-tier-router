import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRouter } from "../src/router";
import { createControl } from "../src/control";
import { createSessionStateStore } from "../src/session-state";
import type { AppliedTier, StoredSession } from "../src/types";
import { fakeDeps } from "./helpers";

const quick: AppliedTier = { name: "quick", providerID: "opencode-go", model: "glm-5.3-flash", variant: "low" };
const pro: AppliedTier = { name: "pro", providerID: "opencode-go", model: "qwen4-max", variant: "high" };
const stored = (applied = quick): Extract<StoredSession, { version: 1 }> => ({ version: 1, applied, configRevision: 0, turn: 0 });
const event = (sessionID: string) => ({ sessionID, kind: "primary", model: { providerID: "opencode-go", id: "auto", variant: undefined as string | undefined } });

function fixture() {
  const base = fakeDeps({ jev: null, prompt: "ok" });
  const config = base.config();
  const records = new Map<string, unknown>();
  const cancelled: string[] = [];
  const stateStore = createSessionStateStore({
    get: async (key) => records.get(key),
    set: async (key, value) => { records.set(key, structuredClone(value)); },
  });
  const deps = {
    ...base,
    snapshot: () => ({ config, tiers: base.tiers(), revision: 1, routingAllowed: true }),
    stateStore,
    confirm: async () => ({ kind: "rejected" as const }),
    cancelForm: async (sessionID: string, formID: string) => { cancelled.push(`${sessionID}:${formID}`); },
    emit: () => {},
  };
  return { deps, config, records, stateStore, cancelled };
}

test("fresh session defers configured fallback identity until provider is known", async () => {
  const h = fixture();
  h.config.fallbackTier = "pro";
  await createRouter(h.deps).onPrompt({ sessionID: "fresh" });
  expect(await h.stateStore.load("fresh")).toEqual({ version: 2, applied: null, configRevision: 1, turn: 1 });
  await createRouter(h.deps).onModelResolve(event("fresh"));
  expect(await h.stateStore.load("fresh")).toEqual({ version: 1, applied: pro, configRevision: 1, turn: 1 });
});

test("reordered tiers preserve selected full identity", async () => {
  const h = fixture();
  await h.stateStore.save("reorder", stored(pro));
  h.config.tiers.reverse();
  const router = createRouter(h.deps);
  const request = event("reorder");
  await router.onModelResolve(request);
  expect(request.model).toEqual({ providerID: "opencode-go", id: "qwen4-max", variant: "high" });
  expect(router.status("reorder")?.tier.name).toBe("pro");
});

test("removed or changed selected identity blocks instead of substituting", async () => {
  const h = fixture();
  const original = stored(pro);
  await h.stateStore.save("missing", original);
  const removed = h.config.tiers.find((tier) => tier.name === "pro")!;
  h.config.tiers = h.config.tiers.filter((tier) => tier.name !== "pro");
  const lines: Record<string, unknown>[] = [];
  h.deps.log = (line) => { lines.push(line); };
  const router = createRouter(h.deps);
  for (let i = 0; i < 2; i++) {
    const request = event("missing");
    await router.onModelResolve(request);
    expect(request.model.id).toBe("auto");
    expect(await h.stateStore.load("missing")).toEqual(original);
  }
  expect(lines.filter((line) => line.source === "identity_missing")).toEqual([expect.objectContaining({ sessionID: "missing", tier: "pro", model: "qwen4-max", variant: "high" })]);
  const notices: string[] = [];
  const control = createControl({ router, config: h.config, notify: async (_id, text) => { notices.push(text); }, rate: async () => true });
  await control.command.execute({ sessionID: "missing", prompt: { text: "" } });
  expect(notices[0]).toMatch(/unavailable|missing/i);
  expect(notices[0]).toContain("qwen4-max");
  expect(notices[0]).not.toContain("no routed request yet");
  h.config.tiers.push(removed);
  const restored = event("missing"); await router.onModelResolve(restored);
  expect(restored.model.id).toBe("qwen4-max");
  h.config.tiers = h.config.tiers.filter((tier) => tier.name !== "pro");
  await router.onModelResolve(event("missing"));
  expect(lines.filter((line) => line.source === "identity_missing")).toHaveLength(2);
});

test("command does not claim no routed request before a persisted session is loaded", async () => {
  const h = fixture(); const original = stored(pro);
  await h.stateStore.save("not-loaded", original);
  h.config.tiers = h.config.tiers.filter((tier) => tier.name !== "pro");
  const notices: string[] = [];
  const control = createControl({ router: createRouter(h.deps), config: h.config, notify: async (_id, text) => { notices.push(text); }, rate: async () => true });
  await control.command.execute({ sessionID: "not-loaded", prompt: { text: "" } });
  expect(notices[0]).not.toContain("no routed request yet");
  expect(notices[0]).toMatch(/status.*available/i);
  expect(await h.stateStore.load("not-loaded")).toEqual(original);
});

test("pending recovery cancels its form and durably clears transition", async () => {
  const h = fixture();
  await h.stateStore.save("pending", { ...stored(pro), transition: { id: "t", from: pro, to: quick, phase: "pending", formID: "frm_old" } });
  const request = event("pending");
  await createRouter(h.deps).onModelResolve(request);
  expect(h.cancelled).toEqual(["pending:frm_old"]);
  expect(await h.stateStore.load("pending")).toEqual(stored(pro));
  expect(request.model.id).toBe("qwen4-max");
});

for (const fails of [false, true]) test(`applying recovery cancels its form and remains blocked when cancellation ${fails ? "fails" : "succeeds"}`, async () => {
  const h = fixture();
  const state: StoredSession = { ...stored(), transition: { id: "t", from: quick, to: pro, phase: "applying", formID: "frm_old" } };
  await h.stateStore.save("ambiguous", state);
  const cancel = h.deps.cancelForm;
  h.deps.cancelForm = async (sessionID, formID) => { await cancel(sessionID, formID); if (fails) throw new Error("offline"); };
  const router = createRouter(h.deps);
  for (let i = 0; i < 2; i++) {
    const request = event("ambiguous");
    await router.onModelResolve(request);
    expect(request.model.id).toBe("auto");
    expect(await h.stateStore.load("ambiguous")).toEqual(state);
  }
  await router.onPrompt({ sessionID: "ambiguous" });
  await expect(router.setForced("ambiguous", "max")).rejects.toThrow(/ambiguous/i);
  expect(await h.stateStore.load("ambiguous")).toEqual(state);
  expect(h.cancelled).toEqual(["ambiguous:frm_old"]);
});

test("missing identity is reported even while an applying transition remains blocked", async () => {
  const h = fixture(); const logs: Record<string, unknown>[] = [];
  const state: StoredSession = { ...stored(pro), transition: { id: "t", from: pro, to: quick, phase: "applying", formID: "frm_old" } };
  await h.stateStore.save("missing-applying", state);
  h.config.tiers = h.config.tiers.filter((tier) => tier.name !== "pro");
  h.deps.log = (line) => { logs.push(line); };
  const router = createRouter(h.deps);
  const request = event("missing-applying"); await router.onModelResolve(request);
  expect(request.model.id).toBe("auto");
  expect(await h.stateStore.load("missing-applying")).toEqual(state);
  expect(h.cancelled).toEqual(["missing-applying:frm_old"]);
  expect(logs.filter((line) => line.source === "identity_missing")).toHaveLength(1);
});

for (const field of ["name", "model", "variant"] as const) test(`changed ${field} reports the missing identity without substitution`, async () => {
  const h = fixture(); const logs: Record<string, unknown>[] = [];
  const state = stored(pro); await h.stateStore.save("changed-identity", state);
  h.config.tiers = h.config.tiers.map((tier) => tier.name === "pro" ? { ...tier, [field]: "different" } : tier);
  h.deps.log = (line) => { logs.push(line); };
  const router = createRouter(h.deps); const request = event("changed-identity");
  await router.onModelResolve(request);
  expect(request.model.id).toBe("auto");
  expect(await h.stateStore.load("changed-identity")).toEqual(state);
  expect(logs.filter((line) => line.source === "identity_missing")).toHaveLength(1);
  expect(router.status("changed-identity")).toMatchObject({ unavailable: true, tier: pro });
});

test("prompt turns persist across router instances", async () => {
  const h = fixture();
  await createRouter(h.deps).onPrompt({ sessionID: "turns" });
  await createRouter(h.deps).onPrompt({ sessionID: "turns" });
  expect((await h.stateStore.load("turns"))?.turn).toBe(2);
});

test("forced tier and release persist across router instances", async () => {
  const h = fixture();
  await createRouter(h.deps).setForced("force", "max");
  expect((await h.stateStore.load("force"))?.forcedTier).toBe("max");
  await createRouter(h.deps).setForced("force", null);
  expect((await h.stateStore.load("force"))?.forcedTier).toBeUndefined();
});

test("malformed stored session and failed reads never become fallback", async () => {
  const h = fixture();
  h.records.set("tier-router:session:bad", { version: 9 });
  const request = event("bad");
  await createRouter(h.deps).onModelResolve(request);
  expect(request.model.id).toBe("auto");
  expect(h.records.get("tier-router:session:bad")).toEqual({ version: 9 });
  h.deps.stateStore = { ...h.stateStore, load: async () => { throw new Error("read failed"); } };
  const failed = event("failed");
  await createRouter(h.deps).onModelResolve(failed);
  expect(failed.model.id).toBe("auto");
});

test("failed writes reject and do not advance in-memory state", async () => {
  const h = fixture();
  let fail = true;
  h.deps.stateStore = { ...h.stateStore, save: async (id, value, signal) => { if (fail) throw new Error("write failed"); await h.stateStore.save(id, value, signal); } };
  const router = createRouter(h.deps);
  await expect(router.onPrompt({ sessionID: "write" })).rejects.toThrow("write failed");
  fail = false;
  await router.onPrompt({ sessionID: "write" });
  expect((await h.stateStore.load("write"))?.turn).toBe(1);
});

test("concurrent prompt writes serialize without losing turns", async () => {
  const h = fixture();
  const router = createRouter(h.deps);
  await Promise.all(Array.from({ length: 10 }, () => router.onPrompt({ sessionID: "parallel" })));
  expect((await h.stateStore.load("parallel"))?.turn).toBe(10);
});

test("write failure after storage commit reloads state before next mutation", async () => {
  const h = fixture();
  await h.stateStore.save("uncertain", stored());
  let fail = true;
  h.deps.stateStore = { ...h.stateStore, save: async (id, value, signal) => {
    await h.stateStore.save(id, value, signal);
    if (fail) { fail = false; throw new Error("write outcome unknown"); }
  } };
  const router = createRouter(h.deps);
  await expect(router.onPrompt({ sessionID: "uncertain" })).rejects.toThrow("write outcome unknown");
  await router.onPrompt({ sessionID: "uncertain" });
  expect((await h.stateStore.load("uncertain"))?.turn).toBe(2);
});

test("pending recovery still clears transition if form cancellation fails", async () => {
  const h = fixture();
  await h.stateStore.save("pending-failure", { ...stored(), transition: { id: "t", from: quick, to: pro, phase: "pending", formID: "frm_old" } });
  h.deps.cancelForm = async () => { throw new Error("offline"); };
  await createRouter(h.deps).onPrompt({ sessionID: "pending-failure" });
  expect(await h.stateStore.load("pending-failure")).toEqual({ ...stored(), turn: 1 });
});

test("a different variant or provider never matches stored identity", async () => {
  const h = fixture();
  await h.stateStore.save("variant", stored({ ...pro, variant: "old" }));
  await h.stateStore.save("provider", stored({ ...pro, providerID: "other" }));
  const router = createRouter(h.deps);
  for (const id of ["variant", "provider"]) {
    const request = event(id);
    await router.onModelResolve(request);
    expect(request.model.id).toBe("auto");
  }
});

test("sessions do not share a storage lock", async () => {
  const h = fixture();
  let release!: () => void;
  let started!: () => void;
  const ready = new Promise<void>((resolve) => { started = resolve; });
  h.deps.stateStore = { ...h.stateStore, load: async (id, signal) => {
    if (id === "slow") { started(); await new Promise<void>((resolve) => { release = resolve; }); }
    return h.stateStore.load(id, signal);
  } };
  const router = createRouter(h.deps);
  const slow = router.onPrompt({ sessionID: "slow" });
  await ready;
  await router.onPrompt({ sessionID: "fast" });
  expect((await h.stateStore.load("fast"))?.turn).toBe(1);
  release();
  await slow;
});

test("prompt invalidates an in-flight session read using a real signal", async () => {
  const h = fixture();
  let release!: () => void;
  let started!: () => void;
  let received: AbortSignal | undefined;
  const ready = new Promise<void>((resolve) => { started = resolve; });
  h.deps.readTurns = async (_id, signal) => {
    received = signal;
    started();
    await new Promise<void>((resolve) => { release = resolve; });
    return [{ role: "user", text: "ok" }];
  };
  const router = createRouter(h.deps);
  const request = event("invalidate");
  const resolving = router.onModelResolve(request);
  await ready;
  const prompt = router.onPrompt({ sessionID: "invalidate" });
  expect(received?.aborted).toBe(true);
  release();
  await Promise.all([resolving, prompt]);
  expect(request.model.id).toBe("auto");
  expect((await h.stateStore.load("invalidate"))?.turn).toBe(1);
});

test("a resolve for another model does not cancel routing in flight", async () => {
  const h = fixture();
  let release!: () => void;
  let started!: () => void;
  let received: AbortSignal | undefined;
  const ready = new Promise<void>((resolve) => { started = resolve; });
  h.deps.readTurns = async (_id, signal) => {
    received = signal;
    started();
    await new Promise<void>((resolve) => { release = resolve; });
    return [{ role: "user", text: "implémente ce changement maintenant" }];
  };
  const router = createRouter(h.deps);
  const primary = event("race");
  const resolving = router.onModelResolve(primary);
  await ready;
  const title = router.onModelResolve({ sessionID: "race", kind: "title", model: { providerID: "opencode-go", id: "gpt-6-luna", variant: "none" } });
  expect(received?.aborted).toBe(false);
  release();
  await Promise.all([resolving, title]);
  expect(primary.model.id).not.toBe("auto");
  expect((await h.stateStore.load("race"))?.version).toBe(1);
});

test("failed pending recovery checkpoint leaves transition and blocks resolve", async () => {
  const h = fixture();
  const initial: StoredSession = { ...stored(), transition: { id: "t", from: quick, to: pro, phase: "pending", formID: "frm_old" } };
  await h.stateStore.save("checkpoint", initial);
  h.deps.stateStore = { ...h.stateStore, save: async () => { throw new Error("offline"); } };
  const request = event("checkpoint");
  await createRouter(h.deps).onModelResolve(request);
  expect(request.model.id).toBe("auto");
  expect(await h.stateStore.load("checkpoint")).toEqual(initial);
});

test("removing the newly checkpointed identity blocks without substituting another tier", async () => {
  const h = fixture();
  await h.stateStore.save("removed-durable", stored(pro));
  h.deps.readTurns = async () => [{ role: "user", text: "please implement this longer change" }];
  h.deps.askJev = async () => ({ index: 4, kind: "debug", confidence: 0.9, costUsd: 0, reportedCostUsd: 0, tokens: null, costCapped: false });
  const router = createRouter(h.deps);
  const first = event("removed-durable");
  await router.onModelResolve(first);
  const selected = (await h.stateStore.load("removed-durable"))?.applied;
  expect(selected).toEqual({ name: "strong", providerID: "opencode-go", model: "kimi-k3.1-pro", variant: "high" });
  expect(first.model).toEqual({ providerID: "opencode-go", id: "kimi-k3.1-pro", variant: "high" });
  expect(h.config.providers).toContain(selected!.providerID);
  expect(h.config.tiers.some((tier) => tier.name === selected!.name && tier.model === selected!.model && tier.variant === selected!.variant)).toBe(true);
  h.config.tiers = h.config.tiers.filter((tier) => !(tier.name === selected!.name && tier.model === selected!.model && tier.variant === selected!.variant));
  const request = event("removed-durable");
  await router.onModelResolve(request);
  expect(request.model.id).toBe("auto");
  expect(router.status("removed-durable")).toMatchObject({ unavailable: true, tier: { name: "strong" } });
});

test("first resolution initializes identity from actual second provider", async () => {
  const h = fixture();
  h.config.providers = ["provider-a", "provider-b"];
  const request = event("provider-first");
  request.model.providerID = "provider-b";
  await createRouter(h.deps).onModelResolve(request);
  expect(request.model).toEqual({ providerID: "provider-b", id: "glm-5.3-flash", variant: "low" });
  expect((await h.stateStore.load("provider-first"))?.applied).toEqual({ ...quick, providerID: "provider-b" });
});

test("prompt before provider discovery persists turn then resolves with second provider after restart", async () => {
  const h = fixture();
  h.config.providers = ["provider-a", "provider-b"];
  await createRouter(h.deps).onPrompt({ sessionID: "provider-prompt" });
  expect(await h.stateStore.load("provider-prompt")).toMatchObject({ applied: null, turn: 1 });
  const request = event("provider-prompt");
  request.model.providerID = "provider-b";
  await createRouter(h.deps).onModelResolve(request);
  expect(request.model.id).toBe("glm-5.3-flash");
  expect(await h.stateStore.load("provider-prompt")).toMatchObject({ applied: { ...quick, providerID: "provider-b" }, turn: 1 });
});

test("force before provider discovery persists request then resolves with second provider after restart", async () => {
  const h = fixture();
  h.config.providers = ["provider-a", "provider-b"];
  await createRouter(h.deps).setForced("provider-force", "max");
  expect(await h.stateStore.load("provider-force")).toMatchObject({ applied: null, forcedTier: "max" });
  const request = event("provider-force");
  request.model.providerID = "provider-b";
  await createRouter(h.deps).onModelResolve(request);
  expect(request.model.id).toBe("glm-5.3-flash");
  expect(await h.stateStore.load("provider-force")).toMatchObject({ applied: { ...quick, providerID: "provider-b" }, forcedTier: "max" });
});

test("initialized identity is never replaced by another configured provider", async () => {
  const h = fixture();
  h.config.providers = ["provider-a", "provider-b"];
  const original = stored({ ...quick, providerID: "provider-a" });
  await h.stateStore.save("existing-provider", original);
  const request = event("existing-provider");
  request.model.providerID = "provider-b";
  await createRouter(h.deps).onModelResolve(request);
  expect(request.model.id).toBe("auto");
  expect(await h.stateStore.load("existing-provider")).toEqual(original);
});

test("unconfigured provider cannot initialize deferred identity", async () => {
  const h = fixture();
  await createRouter(h.deps).onPrompt({ sessionID: "unknown-provider" });
  const request = event("unknown-provider");
  request.model.providerID = "unknown";
  await createRouter(h.deps).onModelResolve(request);
  expect(request.model.id).toBe("auto");
  expect(await h.stateStore.load("unknown-provider")).toEqual({ version: 2, applied: null, configRevision: 1, turn: 1 });
});

test("legacy missing identity and deferred state with transition are rejected", async () => {
  const h = fixture();
  for (const [id, value] of [
    ["legacy-null", { version: 1, applied: null, configRevision: 0, turn: 0 }],
    ["deferred-transition", { version: 2, applied: null, configRevision: 0, turn: 0, transition: { id: "t", from: quick, to: pro, phase: "applying" } }],
    ["unknown-version", { version: 3, applied: null, configRevision: 0, turn: 0 }],
  ] as const) {
    h.records.set(`tier-router:session:${id}`, value);
    const request = event(id);
    await createRouter(h.deps).onModelResolve(request);
    expect(request.model.id).toBe("auto");
    expect(h.records.get(`tier-router:session:${id}`)).toEqual(value);
    await expect(h.stateStore.load(id)).rejects.toThrow("Invalid stored session");
  }
});

test("actual plugin snapshot routes fresh session to synthetic source fallback", async () => {
  const home = mkdtempSync(join(tmpdir(), "fallback-test-"));
  const script = `
    import plugin from './index.ts';
    import { DEFAULT_SOURCE_MODEL_ID } from './src/config';
    import { Effect, Exit, Scope, Stream } from 'effect';
    const hooks = new Map(), values = new Map();
    const source = { providerID: 'opencode-go', modelID: DEFAULT_SOURCE_MODEL_ID, variants: [], cost: [{ input: 1, output: 1 }], limit: { context: 100000, output: 10000 } };
    const ctx = {
      app: { version: 'test' }, location: { directory: process.cwd() }, options: {},
      model: { list: () => Effect.succeed({ data: [source] }), transform: (fn) => Effect.sync(() => fn({ get: () => source, update: () => {} })) },
      storage: { get: (k) => Effect.sync(() => values.get(k)), set: (k, v) => Effect.sync(() => { values.set(k, v); }) },
      rpc: { register: () => Effect.succeed({ events: { emit: () => Effect.void }, dispose: Effect.void }) },
      command: { transform: (fn) => Effect.sync(() => fn({ add() {} })) }, tool: { transform: (fn) => Effect.sync(() => fn({ add() {} })) },
      session: { hook: (name, fn) => Effect.sync(() => { hooks.set(name, fn); }), context: () => Effect.succeed([]), synthetic: () => Effect.void },
      event: { subscribe: () => Stream.never }, experimental: { generate: { decisions: () => Effect.succeed({ answers: [] }) } },
    };
    const scope = await Effect.runPromise(Scope.make());
    await Effect.runPromise(Effect.provideService(plugin.effect(ctx), Scope.Scope, scope));
    const request = { sessionID: 'fallback', kind: 'primary', model: { providerID: 'opencode-go', id: 'auto' } };
    await Effect.runPromise(hooks.get('experimental.model.resolve')(request));
    values.set('tier-router:session:existing', { version: 1, configRevision: 0, turn: 0, applied: { name: 'quick', providerID: 'opencode-go', model: 'glm-5.3-flash', variant: 'low' } });
    const existing = { sessionID: 'existing', kind: 'primary', model: { providerID: 'opencode-go', id: 'auto' } };
    await Effect.runPromise(hooks.get('experimental.model.resolve')(existing));
    console.log(JSON.stringify({ model: request.model, state: values.get('tier-router:session:fallback'), existing: existing.model }));
    await Effect.runPromise(Scope.close(scope, Exit.void));
  `;
  try {
    const child = Bun.spawn([process.execPath, "-e", script], { cwd: process.cwd(), env: { ...process.env, HOME: home }, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    const result: { model: { id: string }; state?: { applied: AppliedTier }; existing: { id: string } } = JSON.parse(stdout);
    expect(result.model.id).toBe("beam-contributor");
    expect(result.state?.applied).toEqual({ name: "fallback", providerID: "opencode-go", model: "beam-contributor", variant: null });
    expect(result.existing.id).toBe("auto");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
