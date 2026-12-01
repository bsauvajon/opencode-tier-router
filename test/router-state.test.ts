import { expect, test } from "bun:test";
import { createRouter } from "../src/router";
import { createSessionStateStore } from "../src/session-state";
import type { AppliedTier, StoredSession } from "../src/types";
import { fakeDeps } from "./helpers";

const quick: AppliedTier = { name: "quick", providerID: "opencode-go", model: "glm-5.3-flash", variant: "low" };
const pro: AppliedTier = { name: "pro", providerID: "opencode-go", model: "qwen4-max", variant: "high" };
const stored = (applied = quick): StoredSession => ({ version: 1, applied, configRevision: 0, turn: 0 });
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

test("fresh session persists configured fallback identity", async () => {
  const h = fixture();
  h.config.fallbackTier = "pro";
  await createRouter(h.deps).onPrompt({ sessionID: "fresh" });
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
  await h.stateStore.save("missing", stored(pro));
  h.config.tiers = h.config.tiers.filter((tier) => tier.name !== "pro");
  const request = event("missing");
  const router = createRouter(h.deps);
  await router.onModelResolve(request);
  expect(request.model.id).toBe("auto");
  expect(router.status("missing")).toBeUndefined();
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

test("applying recovery remains ambiguous and blocks resolution", async () => {
  const h = fixture();
  const state: StoredSession = { ...stored(), transition: { id: "t", from: quick, to: pro, phase: "applying", formID: "frm_old" } };
  await h.stateStore.save("ambiguous", state);
  const request = event("ambiguous");
  await createRouter(h.deps).onModelResolve(request);
  expect(request.model.id).toBe("auto");
  expect(await h.stateStore.load("ambiguous")).toEqual(state);
  expect(h.cancelled).toEqual([]);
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

test("removing durable identity blocks even after a legacy transient choice", async () => {
  const h = fixture();
  await h.stateStore.save("removed-durable", stored(pro));
  h.deps.readTurns = async () => [{ role: "user", text: "please implement this longer change" }];
  h.deps.askJev = async () => ({ index: 4, kind: "debug", confidence: 0.9, costUsd: 0 });
  const router = createRouter(h.deps);
  await router.onModelResolve(event("removed-durable"));
  h.config.tiers = h.config.tiers.filter((tier) => tier.name !== "pro");
  const request = event("removed-durable");
  await router.onModelResolve(request);
  expect(request.model.id).toBe("auto");
  expect(router.status("removed-durable")).toBeUndefined();
});
