import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultsJson, openConfigStore, writeConfigFile } from "../src/configstore";
import { createRouter, type RouterDeps } from "../src/router";
import { createSessionStateStore } from "../src/session-state";
import { createConfirmation, type ConfirmationClient, type ConfirmResult, type Proposal } from "../src/confirmation";
import type { RoutingEvent, StoredSession } from "../src/types";
import { fakeDeps, TEST_FALLBACK_TIER, TEST_KIND_MINIMUM, TEST_TIERS } from "./helpers";

function fixture() {
  const base = fakeDeps({ jev: { index: 3, kind: "implement", confidence: 0.9, costUsd: 0, reportedCostUsd: 0, tokens: null, costCapped: false } });
  const config = base.config();
  config.feedback = "confirmation";
  let revision = 0;
  const records = new Map<string, unknown>();
  const events: RoutingEvent[] = [];
  const store = createSessionStateStore({
    get: async (key) => records.get(key),
    set: async (key, value) => { records.set(key, structuredClone(value)); },
  });
  const deps: RouterDeps = {
    ...base, stateStore: store,
    snapshot: () => ({ config, tiers: base.tiers(), revision, routingAllowed: true }),
    emit: (event) => events.push(event),
    confirm: async (_proposal, context) => { await context.recordFormID("frm_test"); return { kind: "accepted", via: "reply" }; },
  };
  return { deps, config, store, events, revise: () => revision++ };
}
const request = (sessionID: string) => ({ sessionID, kind: "primary", model: { providerID: "opencode-go", id: "auto", variant: undefined as string | undefined } });

for (const stage of ["rejected", "error"] as const) for (const change of ["revision", "permission", "mode", "signal"] as const) {
  test(`failed ${stage} checkpoint cannot publish an error after ${change} invalidation`, async () => {
    const h = fixture(); let allowed = true;
    const snapshot = h.deps.snapshot; h.deps.snapshot = () => ({ ...snapshot(), routingAllowed: allowed });
    const logs: Record<string, unknown>[] = []; h.deps.log = (line) => { logs.push(line); };
    h.deps.confirm = async (_proposal, context) => {
      if (stage === "error") { await context.recordFormID("frm_test"); return { kind: "error", code: "offline" }; }
      return { kind: "rejected" };
    };
    let started!: () => void; let reject!: (error: Error) => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    h.deps.stateStore = { ...h.store, save: async (id, value, signal) => {
      if (value.version === 1 && (stage === "rejected" ? !!value.lastRejected : !value.transition && value.applied.name === "quick")) {
        started(); await new Promise<void>((_resolve, fail) => { reject = fail; });
      }
      await h.store.save(id, value, signal);
    } };
    await h.store.save("failed-stale", { version: 1, applied: { name: "quick", providerID: "opencode-go", model: "glm-5.3-flash", variant: "low" }, configRevision: 0, turn: 0 });
    const controller = new AbortController(); const event = request("failed-stale");
    const operation = createRouter(h.deps).onModelResolve(event, { signal: controller.signal });
    await ready;
    if (change === "revision") h.revise();
    if (change === "permission") allowed = false;
    if (change === "mode") h.config.mode = "off";
    if (change === "signal") controller.abort();
    reject(new Error("storage rejected")); await operation;
    expect(event.model.id).toBe("auto");
    expect(h.events).toEqual([]);
    expect(logs.some((line) => line.phase === "error")).toBe(false);
  });
}

for (const change of ["revision", "permission", "mode"] as const) {
  test(`selected checkpoint remains authoritative without stale publication after ${change} changes`, async () => {
    const h = fixture(); let allowed = true;
    const snapshot = h.deps.snapshot; h.deps.snapshot = () => ({ ...snapshot(), routingAllowed: allowed });
    const logs: Record<string, unknown>[] = []; h.deps.log = (line) => { logs.push(line); };
    let started!: () => void; let release!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    h.deps.stateStore = { ...h.store, save: async (id, value, signal) => {
      await h.store.save(id, value, signal);
      if (value.version === 1 && value.applied.name === "pro" && !value.transition) { started(); await new Promise<void>((resolve) => { release = resolve; }); }
    } };
    const router = createRouter(h.deps); const event = request("final-stale");
    const operation = router.onModelResolve(event); await ready;
    if (change === "revision") h.revise();
    if (change === "permission") allowed = false;
    if (change === "mode") h.config.mode = "off";
    release(); await operation;
    expect(event.model.id).toBe("qwen4-max");
    expect(h.events).toEqual([]);
    expect(logs.some((line) => line.phase === "selected")).toBe(false);
    expect(await h.store.load("final-stale")).toMatchObject({ applied: { name: "pro" } });
    expect((await h.store.load("final-stale"))?.transition).toBeUndefined();
    allowed = true; h.config.mode = "auto"; h.deps.stateStore = h.store;
    const retry = request("final-stale"); await router.onModelResolve(retry);
    expect(retry.model.id).toBe("qwen4-max");
  });
}

for (const stage of ["before", "during", "after", "rejected"] as const) for (const change of ["revision", "permission", "mode"] as const) {
  test(`real confirmation never creates a stale form when ${change} changes ${stage} form ID persistence`, async () => {
    const h = fixture(); let allowed = true;
    const snapshot = h.deps.snapshot; h.deps.snapshot = () => ({ ...snapshot(), routingAllowed: allowed });
    let started!: () => void; let release!: () => void; let creates = 0;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const gate = () => new Promise<void>((resolve) => { release = resolve; started(); });
    const client: ConfirmationClient = {
      info: async () => ({ version: "2.4.2", pid: 123, urls: [], paths: { tmp: "/tmp" } }),
      identity: async () => ({ instanceID: "nonce" }),
      subscribe: (signal) => ({ async *[Symbol.asyncIterator]() {
        if (stage === "before") await gate();
        yield { id: "evt_connected", type: "server.connected", data: {} };
        await new Promise<void>((resolve) => { if (signal.aborted) resolve(); else signal.addEventListener("abort", () => resolve(), { once: true }); });
      } }),
      create: async () => { creates++; throw new Error("stale form was created"); },
      cancel: async () => {},
    };
    const confirmation = createConfirmation({ location: "/project", version: "2.4.2", instanceID: "nonce", pid: 123,
      discover: async () => ({ url: "http://test", auth: undefined }), makeClient: () => client });
    const results: ConfirmResult[] = [];
    h.deps.confirm = async (proposal, context) => {
      const result = await confirmation.confirm(proposal, { ...context, recordFormID: async (id) => { await context.recordFormID(id); if (stage === "after") await gate(); } });
      results.push(result); return result;
    };
    if (stage === "during" || stage === "rejected") h.deps.stateStore = { ...h.store, save: async (id, value, signal) => {
      if (stage === "rejected" && value.version === 1 && value.transition?.phase === "pending" && value.transition.formID) {
        await gate(); throw new Error("form ID storage failed");
      }
      await h.store.save(id, value, signal);
      if (stage === "during" && value.version === 1 && value.transition?.phase === "pending" && value.transition.formID) await gate();
    } };
    const event = request("stale-form"); const operation = createRouter(h.deps).onModelResolve(event);
    await ready;
    if (change === "revision") h.revise();
    if (change === "permission") allowed = false;
    if (change === "mode") h.config.mode = "off";
    release(); await operation; await confirmation.dispose();
    expect(creates).toBe(0); expect(results).toEqual([{ kind: "invalidated" }]);
    expect(event.model.id).toBe("auto"); expect(h.events).toEqual([]);
    if (stage === "before") expect((await h.store.load("stale-form"))?.transition?.formID).toBeUndefined();
  });
}

for (const stage of ["unchanged", "rejected", "error"] as const) {
  for (const change of ["revision", "permission", "mode"] as const) {
    test(`${stage} does not serve stale configuration after ${change} changes during an await`, async () => {
      const h = fixture(); let allowed = true;
      const snapshot = h.deps.snapshot;
      h.deps.snapshot = () => ({ ...snapshot(), routingAllowed: allowed });
      const sessionID = `${stage}-${change}`;
      await h.store.save(sessionID, { version: 1, applied: { name: "quick", providerID: "opencode-go", model: "glm-5.3-flash", variant: "low" }, configRevision: 0, turn: 0 });
      let release!: () => void; let started!: () => void;
      const ready = new Promise<void>((resolve) => { started = resolve; });
      const gate = () => new Promise<void>((resolve) => { release = resolve; started(); });
      if (stage === "unchanged") h.deps.askJev = async () => ({ index: 0, kind: "chat", confidence: 1, costUsd: 0, reportedCostUsd: 0, tokens: null, costCapped: false });
      if (stage === "rejected") h.deps.confirm = async () => ({ kind: "rejected" });
      if (stage === "error") {
        h.deps.confirm = async (_proposal, context) => { await context.recordFormID("frm_test"); return { kind: "error", code: "offline" }; };
        h.deps.cancelForm = async () => { await gate(); };
      } else {
        h.deps.stateStore = { ...h.store, save: async (id, value, signal) => {
          await h.store.save(id, value, signal);
          if (value.version === 1 && (stage === "unchanged" ? value.lastRoutedTurn === 0 && !value.transition : !!value.lastRejected)) await gate();
        } };
      }
      const event = request(sessionID);
      const operation = createRouter(h.deps).onModelResolve(event);
      await ready;
      if (change === "revision") h.revise();
      if (change === "permission") allowed = false;
      if (change === "mode") h.config.mode = "off";
      release(); await operation;
      expect(event.model.id).toBe("auto");
      expect(h.events).toEqual([]);
    });
  }
}

for (const stage of ["unchanged", "rejected", "final"] as const) {
  test(`abort between save and caller prevents late ${stage} effects`, async () => {
    const h = fixture();
    const controller = new AbortController();
    let confirmations = 0;
    if (stage === "unchanged") {
      h.deps.askJev = async () => ({ index: 0, kind: "chat", confidence: 1, costUsd: 0, reportedCostUsd: 0, tokens: null, costCapped: false });
    } else if (stage === "rejected") {
      h.deps.confirm = async () => { confirmations++; return { kind: "rejected" }; };
    }
    h.deps.stateStore = { ...h.store, save: async (id, value, signal) => {
      await h.store.save(id, value, signal);
      const target = value.version === 1 && (stage === "unchanged"
        ? value.lastRoutedTurn === 0 && !value.transition
        : stage === "rejected" ? !!value.lastRejected : value.applied.name === "pro");
      if (target) await new Promise<void>((resolve) => {
        queueMicrotask(() => { resolve(); queueMicrotask(() => queueMicrotask(() => controller.abort())); });
      });
    } };
    const router = createRouter(h.deps);
    const event = request(stage);
    await router.onModelResolve(event, { signal: controller.signal });
    expect(controller.signal.aborted).toBe(true);
    expect(event.model.id).toBe(stage === "final" ? "qwen4-max" : "auto");
    expect(h.events).toEqual([]);
    if (stage === "final") {
      const retry = request(stage);
      await router.onModelResolve(retry);
      expect(retry.model.id).toBe("auto");
    } else if (stage === "rejected") {
      await router.onModelResolve(request(stage));
      expect(confirmations).toBe(1);
    }
  });
}

for (const stage of ["initial", "pending", "form"] as const) {
  test(`abort between save and caller prevents late ${stage} work`, async () => {
    const h = fixture();
    const controller = new AbortController();
    let reads = 0, confirmations = 0, forms = 0;
    const readTurns = h.deps.readTurns;
    h.deps.readTurns = (...args) => { reads++; return readTurns(...args); };
    h.deps.confirm = async (_proposal, context) => {
      confirmations++;
      await context.recordFormID("frm_test");
      forms++;
      return { kind: "accepted", via: "reply" };
    };
    h.deps.stateStore = { ...h.store, save: async (id, value, signal) => {
      await h.store.save(id, value, signal);
      const target = value.version === 1 && (stage === "initial"
        ? !value.transition && value.lastRoutedTurn === undefined
        : value.transition?.phase === "pending" && (stage === "form" ? !!value.transition.formID : !value.transition.formID));
      if (target) await new Promise<void>((resolve) => {
        queueMicrotask(() => { resolve(); queueMicrotask(() => queueMicrotask(() => controller.abort())); });
      });
    } };
    const event = request(stage);
    await createRouter(h.deps).onModelResolve(event, { signal: controller.signal });
    expect(controller.signal.aborted).toBe(true);
    expect(event.model.id).toBe("auto");
    expect(h.events).toEqual([]);
    expect(reads).toBe(stage === "initial" ? 0 : 1);
    expect(confirmations).toBe(stage === "form" ? 1 : 0);
    expect(forms).toBe(0);
  });
}

for (const action of ["prompt", "force"] as const) {
  test(`abort between save and caller prevents late ${action} memory update`, async () => {
    const h = fixture();
    const controller = new AbortController();
    await h.store.save(action, { version: 1, applied: { name: "quick", providerID: "opencode-go", model: "glm-5.3-flash", variant: "low" }, configRevision: 0, turn: 0 });
    h.deps.stateStore = { ...h.store, save: async (id, value, signal) => {
      await h.store.save(id, value, signal);
      await new Promise<void>((resolve) => {
        queueMicrotask(() => { resolve(); queueMicrotask(() => queueMicrotask(() => controller.abort())); });
      });
    } };
    const router = createRouter(h.deps);
    const operation = action === "prompt"
      ? router.onPrompt({ sessionID: action }, { signal: controller.signal })
      : router.setForced(action, "max", controller.signal);
    await expect(operation).rejects.toThrow();
    expect(controller.signal.aborted).toBe(true);
    if (action === "prompt") {
      await router.onPrompt({ sessionID: action });
      expect((await h.store.load(action))?.turn).toBe(2);
    } else {
      let proposed: Proposal | undefined;
      h.deps.confirm = async (proposal) => { proposed = proposal; return { kind: "rejected" }; };
      await router.onModelResolve(request(action));
      expect(proposed?.to.name).toBe("max");
    }
  });
}

test("refusal survives config store restart but changed config, turn or target permits confirmation", async () => {
  const h = fixture();
  const dir = mkdtempSync(join(tmpdir(), "routing-config-"));
  try {
    const path = join(dir, "config.json");
    const config = { ...defaultsJson(), tiers: TEST_TIERS, kindMinimumTier: TEST_KIND_MINIMUM, fallbackTier: TEST_FALLBACK_TIER, feedback: "confirmation" };
    expect(await writeConfigFile(path, config)).toEqual({ ok: true });
    let configStore = await openConfigStore({ path, options: {} });
    configStore.refresh(true);
    expect(configStore.snapshot().revision).toBe(1);
    const tiers = h.deps.snapshot().tiers;
    h.deps.snapshot = () => ({ ...configStore.snapshot(), tiers });
    const proposals: Proposal[] = [];
    h.deps.confirm = async (proposal) => { proposals.push(proposal); return { kind: "rejected" }; };
    await createRouter(h.deps).onModelResolve(request("refusal"));
    expect((await h.store.load("refusal"))?.lastRejected).toMatchObject({ configFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) });
    configStore = await openConfigStore({ path, options: {} });
    expect(configStore.snapshot().revision).toBe(0);
    await createRouter(h.deps).onModelResolve(request("refusal"));
    expect(proposals).toHaveLength(1);
    expect(await writeConfigFile(path, { ...config, downgradeDelta: 2 })).toEqual({ ok: true });
    configStore = await openConfigStore({ path, options: {} });
    expect(configStore.snapshot().revision).toBe(0);
    await createRouter(h.deps).onModelResolve(request("refusal"));
    expect(proposals).toHaveLength(2);
    await createRouter(h.deps).onPrompt({ sessionID: "refusal" });
    await createRouter(h.deps).onModelResolve(request("refusal"));
    expect(proposals).toHaveLength(3);
    await createRouter(h.deps).setForced("refusal", "max");
    await createRouter(h.deps).onModelResolve(request("refusal"));
    expect(proposals).toHaveLength(4);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("all refused targets survive restart and are cleared when the turn or configuration changes", async () => {
  const h = fixture(); let index = 3;
  const proposals: string[] = [];
  h.deps.askJev = async () => ({ index, kind: "chat", confidence: 1, costUsd: 0, reportedCostUsd: 0, tokens: null, costCapped: false });
  h.deps.confirm = async (proposal) => { proposals.push(proposal.to.name); return { kind: "rejected" }; };
  await createRouter(h.deps).onModelResolve(request("multi-refusal"));
  index = 5; await createRouter(h.deps).onModelResolve(request("multi-refusal"));
  index = 3; await createRouter(h.deps).onModelResolve(request("multi-refusal"));
  expect(proposals).toEqual(["pro", "max"]);
  expect((await h.store.load("multi-refusal"))?.rejections?.entries.map((item) => item.to.name)).toEqual(["pro", "max"]);
  await createRouter(h.deps).onPrompt({ sessionID: "multi-refusal" });
  expect((await h.store.load("multi-refusal"))?.rejections).toBeUndefined();
  await createRouter(h.deps).onModelResolve(request("multi-refusal"));
  expect(proposals).toEqual(["pro", "max", "pro"]);
  h.config.downgradeDelta += 1;
  index = 0; await createRouter(h.deps).onModelResolve(request("multi-refusal"));
  expect((await h.store.load("multi-refusal"))?.rejections).toBeUndefined();
  index = 3;
  await createRouter(h.deps).onModelResolve(request("multi-refusal"));
  expect(proposals).toEqual(["pro", "max", "pro", "pro"]);
  expect((await h.store.load("multi-refusal"))?.rejections?.entries.map((item) => item.to.name)).toEqual(["pro"]);
});

test("a fingerprint-based legacy refusal is retained when a second target is rejected", async () => {
  const h = fixture(); let index = 3; const proposals: string[] = [];
  h.deps.askJev = async () => ({ index, kind: "chat", confidence: 1, costUsd: 0, reportedCostUsd: 0, tokens: null, costCapped: false });
  h.deps.confirm = async (proposal) => { proposals.push(proposal.to.name); return { kind: "rejected" }; };
  await createRouter(h.deps).onModelResolve(request("legacy-multiple"));
  const saved = (await h.store.load("legacy-multiple"))!;
  const { rejections: _rejections, ...legacy } = saved;
  await h.store.save("legacy-multiple", legacy);
  index = 5; await createRouter(h.deps).onModelResolve(request("legacy-multiple"));
  index = 3; await createRouter(h.deps).onModelResolve(request("legacy-multiple"));
  expect(proposals).toEqual(["pro", "max"]);
});

test("legacy revision-based refusal cannot suppress a proposal after restart", async () => {
  const h = fixture();
  const from = { name: "quick", providerID: "opencode-go", model: "glm-5.3-flash", variant: "low" };
  const to = { name: "pro", providerID: "opencode-go", model: "qwen4-max", variant: "high" };
  await h.store.save("legacy", { version: 1, applied: from, configRevision: 0, turn: 1, lastRejected: { turn: 1, configRevision: 0, from, to } });
  let count = 0;
  h.deps.confirm = async () => { count++; return { kind: "rejected" }; };
  await createRouter(h.deps).onModelResolve(request("legacy"));
  expect(count).toBe(1);
});

test("pending and form ID precede confirmation; applying precedes selection checkpoint and event", async () => {
  const h = fixture();
  const event = request("order");
  const writes: StoredSession[] = [];
  h.deps.stateStore = { ...h.store, save: async (id, value, signal) => {
    if (value.version === 1 && value.transition?.phase === "applying") expect(event.model.id).toBe("auto");
    if (value.version === 1 && value.applied.name === "pro") {
      expect(event.model.id).toBe("qwen4-max");
      expect(h.events).toHaveLength(0);
    }
    await h.store.save(id, value, signal); writes.push(structuredClone(value));
  } };
  h.deps.confirm = async (proposal, context): Promise<ConfirmResult> => {
    expect(await h.store.load("order")).toMatchObject({ transition: { id: proposal.id, phase: "pending", from: proposal.from, to: proposal.to } });
    await context.recordFormID("frm_exact");
    expect(await h.store.load("order")).toMatchObject({ transition: { id: proposal.id, formID: "frm_exact" } });
    expect(event.model.id).toBe("auto");
    return { kind: "accepted", via: "timeout" };
  };
  await createRouter(h.deps).onModelResolve(event);
  expect(writes.map((state) => state.version === 1 ? state.transition?.phase ?? state.applied.name : "deferred")).toEqual(["quick", "pending", "pending", "applying", "pro"]);
  expect(h.events.at(-1)?.status).toBe("selected");
});

test("timeout acceptance is logged as proposal, decision and selection only after the durable checkpoint", async () => {
  const h = fixture();
  const timeline: Array<Record<string, unknown>> = [];
  h.deps.log = (entry) => { timeline.push(entry); };
  h.deps.stateStore = { ...h.store, save: async (id, value, signal) => {
    await h.store.save(id, value, signal);
    if (value.version === 1 && value.applied.name === "pro" && !value.transition) timeline.push({ phase: "checkpoint" });
  } };
  h.deps.confirm = async (_proposal, context) => { await context.recordFormID("frm_test"); return { kind: "accepted", via: "timeout" }; };
  await createRouter(h.deps).onModelResolve(request("log-timeout"));
  const phases = timeline.filter((entry) => ["proposal", "decision", "checkpoint", "selected"].includes(String(entry.phase)));
  expect(phases.map((entry) => entry.phase)).toEqual(["proposal", "decision", "checkpoint", "selected"]);
  expect(phases[1]).toMatchObject({ outcome: "accepted", via: "timeout" });
  expect(phases[0].proposalID).toBeString();
  expect(phases[1].proposalID).toBe(phases[0].proposalID);
  expect(phases[3].proposalID).toBe(phases[0].proposalID);
  expect(JSON.stringify(timeline)).not.toContain("implémente le endpoint");
});

for (const result of [{ kind: "accepted", via: "reply" }, { kind: "rejected" }, { kind: "error", code: "offline" }] as const) {
  test(`confirmation ${result.kind} is recorded distinctly`, async () => {
    const h = fixture(); const logs: Record<string, unknown>[] = [];
    h.deps.log = (line) => { logs.push(line); };
    h.deps.confirm = async () => result;
    await createRouter(h.deps).onModelResolve(request(`log-${result.kind}`));
    const proposal = logs.find((line) => line.phase === "proposal");
    const decision = logs.find((line) => line.phase === "decision");
    expect(proposal?.proposalID).toBeString();
    expect(decision).toMatchObject({ proposalID: proposal?.proposalID, outcome: result.kind, ...(result.kind === "accepted" ? { via: "reply" } : {}) });
    expect(logs.some((line) => line.phase === "selected")).toBe(result.kind === "accepted");
  });
}

test("routing errors do not put arbitrary exception text in phase logs", async () => {
  const h = fixture(); const logs: Record<string, unknown>[] = [];
  h.deps.log = (line) => { logs.push(line); };
  h.deps.readTurns = async () => { throw new Error("PROMPT_SECRET_123"); };
  await createRouter(h.deps).onModelResolve(request("log-secret"));
  expect(logs.some((line) => line.phase === "error")).toBe(true);
  expect(JSON.stringify(logs)).not.toContain("PROMPT_SECRET_123");
});

test("information mode records automatic acceptance rather than a form reply", async () => {
  const h = fixture(); const logs: Record<string, unknown>[] = [];
  h.config.feedback = "information";
  h.deps.log = (line) => { logs.push(line); };
  await createRouter(h.deps).onModelResolve(request("log-automatic"));
  expect(logs.find((line) => line.phase === "decision")).toMatchObject({ outcome: "accepted", via: "automatic" });
});

test("failed final checkpoint leaves applying and blocks subsequent selection", async () => {
  const h = fixture();
  const logs: Record<string, unknown>[] = [];
  h.deps.log = (line) => { logs.push(line); };
  h.deps.stateStore = { ...h.store, save: async (id, value, signal) => {
    if (value.version === 1 && value.applied.name === "pro") throw new Error("final checkpoint failed");
    await h.store.save(id, value, signal);
  } };
  const router = createRouter(h.deps);
  await router.onModelResolve(request("failed-final"));
  expect(await h.store.load("failed-final")).toMatchObject({ applied: { name: "quick" }, transition: { phase: "applying" } });
  expect(h.events.some((event) => event.status === "selected")).toBe(false);
  expect(h.events).toContainEqual(expect.objectContaining({ status: "error", reason: "selection_ambiguous" }));
  expect(logs.some((line) => line.phase === "selected")).toBe(false);
  expect(router.status("failed-final")).toBeUndefined();
  const retry = request("failed-final");
  await router.onModelResolve(retry);
  expect(retry.model.id).toBe("auto");
});

test("uncertain final write restores applying even when storage committed before throwing", async () => {
  const h = fixture();
  let fail = true;
  h.deps.stateStore = { ...h.store, save: async (id, value, signal) => {
    await h.store.save(id, value, signal);
    if (fail && value.version === 1 && value.applied.name === "pro") { fail = false; throw new Error("unknown commit result"); }
  } };
  await createRouter(h.deps).onModelResolve(request("uncertain"));
  expect(await h.store.load("uncertain")).toMatchObject({ applied: { name: "quick" }, transition: { phase: "applying" } });
  expect(h.events.some((event) => event.status === "selected")).toBe(false);
  const retry = request("uncertain");
  await createRouter(h.deps).onModelResolve(retry);
  expect(retry.model.id).toBe("auto");
});

test("an ambiguous error does not override a valid selected checkpoint after restart", async () => {
  const h = fixture(); let finalCommitted = false;
  h.deps.stateStore = { ...h.store, save: async (id, value, signal) => {
    if (finalCommitted && value.version === 1 && value.transition?.phase === "applying") throw new Error("restore failed");
    await h.store.save(id, value, signal);
    if (value.version === 1 && value.applied.name === "pro" && !value.transition) { finalCommitted = true; throw new Error("response lost"); }
  } };
  await createRouter(h.deps).onModelResolve(request("committed-selected"));
  expect(h.events).toContainEqual(expect.objectContaining({ status: "error", reason: "selection_ambiguous" }));
  expect(await h.store.load("committed-selected")).toMatchObject({ applied: { name: "pro" } });
  expect((await h.store.load("committed-selected"))?.transition).toBeUndefined();
  h.deps.stateStore = h.store;
  const retry = request("committed-selected");
  await createRouter(h.deps).onModelResolve(retry);
  expect(retry.model.id).toBe("qwen4-max");
});

test("unchanged selection, off, shadow and unconfigured provider never ask", async () => {
  const h = fixture();
  let count = 0;
  h.deps.confirm = async () => { count++; return { kind: "accepted", via: "reply" }; };
  h.deps.readTurns = async () => [{ role: "user", text: "ok" }];
  await createRouter(h.deps).onModelResolve(request("same"));
  h.config.mode = "off";
  const off = request("off");
  await createRouter(h.deps).onModelResolve(off);
  expect(off.model.id).toBe("auto");
  h.config.mode = "shadow";
  h.deps.readTurns = async () => [{ role: "user", text: "implement this larger change" }];
  await createRouter(h.deps).onModelResolve(request("shadow"));
  h.config.mode = "auto";
  const other = request("other"); other.model.providerID = "other";
  await createRouter(h.deps).onModelResolve(other);
  expect(other.model.id).toBe("auto");
  expect(count).toBe(0);
});

test("unchanged routed decision prevents another downgrade in the same turn after restart", async () => {
  const h = fixture();
  h.config.feedback = "information";
  await h.store.save("sticky-turn", { version: 1, applied: { name: "pro", providerID: "opencode-go", model: "qwen4-max", variant: "high" }, configRevision: 0, turn: 1 });
  let index = 3;
  h.deps.askJev = async () => ({ index, kind: "chat", confidence: 1, costUsd: 0, reportedCostUsd: 0, tokens: null, costCapped: false });
  const router = createRouter(h.deps);
  const first = request("sticky-turn");
  await router.onModelResolve(first);
  expect(first.model.id).toBe("qwen4-max");
  expect(await h.store.load("sticky-turn")).toMatchObject({ lastRoutedTurn: 1 });
  index = 0;
  const second = request("sticky-turn");
  await router.onModelResolve(second);
  expect(second.model.id).toBe("qwen4-max");
  const resumed = request("sticky-turn");
  await createRouter(h.deps).onModelResolve(resumed);
  expect(resumed.model.id).toBe("qwen4-max");
  expect(h.events).toEqual([]);
});

test("transport error and failed pending or form ID writes never select or count as refusal", async () => {
  for (const failure of ["transport", "pending", "form"] as const) {
    const h = fixture();
    await h.store.save(failure, { version: 1, applied: { name: "pro", providerID: "opencode-go", model: "qwen4-max", variant: "high" }, configRevision: 0, turn: 1, forcedTier: "quick" });
    let attempts = 0;
    h.deps.stateStore = { ...h.store, save: async (id, value, signal) => {
      if (value.version === 1 && value.transition?.phase === "pending" && (failure === "pending" || (failure === "form" && value.transition.formID))) throw new Error("storage failure");
      await h.store.save(id, value, signal);
    } };
    h.deps.confirm = async (_proposal, context) => {
      attempts++;
      if (failure === "form") await context.recordFormID("frm_test");
      return { kind: "error", code: "offline" };
    };
    const first = request(failure);
    await createRouter(h.deps).onModelResolve(first);
    expect(first.model.id).toBe(failure === "transport" ? "qwen4-max" : "auto");
    if (failure === "transport") {
      expect(first.model.variant).toBe("high");
      expect(h.events.map((event) => event.status)).toEqual(["error"]);
    }
    expect(h.events.some((event) => event.status === "selected" || event.status === "rejected")).toBe(false);
    expect((await h.store.load(failure))?.lastRejected).toBeUndefined();
    expect(attempts).toBe(failure === "pending" ? 0 : 1);
  }
});

test("new prompt during confirmation error cleanup prevents stale model mutation and error event", async () => {
  const h = fixture();
  let releaseCleanup!: () => void;
  let cleanupStarted!: () => void;
  const started = new Promise<void>((resolve) => { cleanupStarted = resolve; });
  const release = new Promise<void>((resolve) => { releaseCleanup = resolve; });
  h.deps.cancelForm = async () => { cleanupStarted(); await release; };
  h.deps.confirm = async (_proposal, context) => {
    await context.recordFormID("frm_test");
    return { kind: "error", code: "offline" };
  };
  const router = createRouter(h.deps);
  const event = request("stale-error");
  const resolving = router.onModelResolve(event);
  await started;
  const prompt = router.onPrompt({ sessionID: "stale-error" });
  releaseCleanup();
  await Promise.all([resolving, prompt]);
  expect([event.model.id, h.events.map((item) => item.status)]).toEqual(["auto", []]);
  expect(await h.store.load("stale-error")).toMatchObject({ turn: 1 });
});

test("aborting after durable applying leaves transition ambiguous and no selected event", async () => {
  const h = fixture();
  const controller = new AbortController();
  h.deps.stateStore = { ...h.store, save: async (id, value, signal) => {
    await h.store.save(id, value, signal);
    if (value.version === 1 && value.transition?.phase === "applying") controller.abort();
  } };
  const first = request("abort-applying");
  const router = createRouter(h.deps);
  await router.onModelResolve(first, { signal: controller.signal });
  expect(first.model.id).toBe("auto");
  expect(await h.store.load("abort-applying")).toMatchObject({ transition: { phase: "applying" } });
  expect(h.events.some((event) => event.status === "selected")).toBe(false);
  const retry = request("abort-applying");
  await router.onModelResolve(retry);
  expect(retry.model.id).toBe("auto");
});

test("config changes during applying leave a blocking durable transition", async () => {
  for (const change of ["off", "removed", "revision"] as const) {
    const h = fixture();
    h.deps.stateStore = { ...h.store, save: async (id, value, signal) => {
      await h.store.save(id, value, signal);
      if (value.version === 1 && value.transition?.phase === "applying") {
        if (change === "off") h.config.mode = "off";
        if (change === "removed") h.config.tiers = h.config.tiers.filter((tier) => tier.name !== "pro");
        if (change === "revision") h.revise();
      }
    } };
    const router = createRouter(h.deps);
    const first = request(change);
    await router.onModelResolve(first);
    expect(first.model.id).toBe("auto");
    expect(await h.store.load(change)).toMatchObject({ applied: { name: "quick" }, transition: { phase: "applying" } });
    expect(h.events.some((event) => event.status === "selected")).toBe(false);
    h.config.mode = "auto";
    const retry = request(change);
    await router.onModelResolve(retry);
    expect(retry.model.id).toBe("auto");
    const resumed = request(change);
    await createRouter(h.deps).onModelResolve(resumed);
    expect(resumed.model.id).toBe("auto");
  }
});

test("tier-only and variant-only differences require confirmation", async () => {
  for (const change of [{ name: "other-tier", variant: "low" }, { name: "quick", variant: "high" }]) {
    const h = fixture();
    h.config.tiers[1] = { ...h.config.tiers[0], ...change };
    h.deps.askJev = async () => ({ index: 1, kind: "chat", confidence: 1, costUsd: 0, reportedCostUsd: 0, tokens: null, costCapped: false });
    const proposals: Proposal[] = [];
    h.deps.confirm = async (proposal) => { proposals.push(proposal); return { kind: "rejected" }; };
    await createRouter(h.deps).onModelResolve(request("different"));
    expect(proposals[0]?.from).toMatchObject({ name: "quick", model: "glm-5.3-flash", variant: "low" });
    expect(proposals[0]?.to).toMatchObject({ ...change, model: "glm-5.3-flash" });
  }
});

test("refusing budget downgrade or capacity upgrade retains current model", async () => {
  for (const reason of ["budget", "capacity"] as const) {
    const h = fixture();
    const proposals: Proposal[] = [];
    h.deps.confirm = async (proposal) => { proposals.push(proposal); return { kind: "rejected" }; };
    if (reason === "budget") {
      await h.store.save(reason, { version: 1, applied: { name: "pro", providerID: "opencode-go", model: "qwen4-max", variant: "high" }, configRevision: 0, turn: 1 });
      h.config.budget.dailyUsd = 1;
      h.deps.ledger = { ...h.deps.ledger, snapshot: () => ({ todayUsd: 2, monthUsd: 2 }) };
    } else {
      h.deps.usage = () => ({ contextTokens: 90_000, cachedTokens: 0, outputTokens: 200_000 });
      h.deps.askJev = async () => ({ index: 5, kind: "implement", confidence: 1, costUsd: 0, reportedCostUsd: 0, tokens: null, costCapped: false });
    }
    const event = request(reason);
    await createRouter(h.deps).onModelResolve(event);
    expect(proposals[0]?.reason).toBe(reason);
    expect(event.model.id).toBe(reason === "budget" ? "qwen4-max" : "glm-5.3-flash");
    expect((await h.store.load(reason))?.applied?.name).toBe(reason === "budget" ? "pro" : "quick");
  }
});

test("second configured provider remains in proposal and selection", async () => {
  const h = fixture();
  h.config.providers = ["provider-a", "provider-b"];
  let proposal: Proposal | undefined;
  h.deps.confirm = async (value) => { proposal = value; return { kind: "accepted", via: "reply" }; };
  const event = request("provider"); event.model.providerID = "provider-b";
  await createRouter(h.deps).onModelResolve(event);
  expect(proposal?.from.providerID).toBe("provider-b");
  expect(proposal?.to.providerID).toBe("provider-b");
  expect(event.model.providerID).toBe("provider-b");
  expect((await h.store.load("provider"))?.applied?.providerID).toBe("provider-b");
});
