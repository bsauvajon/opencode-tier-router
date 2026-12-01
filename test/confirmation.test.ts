import { expect, test } from "bun:test";
import type { FormInfo, FormReplied, SessionFormCreateInput, ServerInfo } from "@opencode/client";
import { createConfirmation, type ConfirmationClient, type ConfirmationEvent } from "../src/confirmation";

const proposal = {
  id: "proposal-1", sessionID: "ses_1",
  from: { name: "small", providerID: "provider", model: "model-a", variant: null },
  to: { name: "large", providerID: "provider", model: "model-b", variant: "high" },
  reason: "complex task",
};

function fixture() {
  let now = 0;
  let timerID = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const queues: Array<{ push: (event: ConfirmationEvent) => void; fail: () => void }> = [];
  const created: SessionFormCreateInput[] = [];
  const cancelled: Array<{ sessionID: string; formID: string }> = [];
  const recorded: string[] = [];
  let info: ServerInfo = { version: "2.4.2", pid: 123, urls: [], paths: { tmp: "/tmp" } };
  let identity = "nonce";
  let available = true;
  let createHook: ((input: SessionFormCreateInput) => Promise<FormInfo>) | undefined;
  let cancelHook: (() => Promise<void>) | undefined;
  let cancelFails = false;
  const client: ConfirmationClient = {
    info: async () => info,
    identity: async () => ({ instanceID: identity }),
    subscribe: (signal) => ({
      async *[Symbol.asyncIterator]() {
        const values: ConfirmationEvent[] = [{ id: "evt_connected", type: "server.connected", data: {} }];
        let wake: (() => void) | undefined;
        let failed = false;
        const queue = {
          push(event: ConfirmationEvent) { values.push(event); wake?.(); },
          fail() { failed = true; wake?.(); },
        };
        queues.push(queue);
        signal.addEventListener("abort", () => wake?.(), { once: true });
        while (!signal.aborted) {
          if (failed) throw new Error("SSE failed");
          const value = values.shift();
          if (value) yield value;
          else await new Promise<void>((resolve) => { wake = resolve; });
        }
      },
    }),
    create: async (input) => {
      created.push(input);
      expect(recorded).toContain(input.id!);
      if (createHook) return createHook(input);
      return { id: input.id!, sessionID: input.sessionID, title: input.title, fields: [{ key: "decision", type: "string" }] };
    },
    cancel: async (input) => { cancelled.push(input); if (cancelFails) throw new Error("cancel failed"); await cancelHook?.(); },
  };
  const confirmation = createConfirmation({
    location: "/project", version: "2.4.2", instanceID: "nonce", pid: 123,
    discover: async () => available ? { url: "http://service", auth: undefined } : undefined,
    makeClient: () => client,
    setTimeout: (fn, ms) => { const id = ++timerID; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimeout: (id) => { if (typeof id === "number") timers.delete(id); },
  });
  const advance = (ms: number) => {
    now += ms;
    for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.fn(); }
  };
  const start = (p = proposal, controller = new AbortController()) => confirmation.confirm(p, {
    signal: controller.signal, isCurrent: () => true, recordFormID: async (id) => { recorded.push(id); },
  });
  const ready = async (count = 1) => {
    for (let i = 0; i < 100 && created.length < count; i++) await Promise.resolve();
    expect(created).toHaveLength(count);
  };
  const reply = (id: string, value: string, overrides: Partial<FormReplied> = {}): FormReplied => ({
    id: "evt_reply", created: 1, type: "form.replied", location: { directory: "/project" },
    data: { id, sessionID: "ses_1", answer: { decision: value } }, ...overrides,
  });
  return { confirmation, client, created, cancelled, recorded, queues, start, ready, advance, reply,
    setInfo: (value: ServerInfo) => { info = value; }, setIdentity: (value: string) => { identity = value; },
    setAvailable: (value: boolean) => { available = value; }, setCreate: (value: typeof createHook) => { createHook = value; },
    setCancelFails: () => { cancelFails = true; }, setCancel: (value: typeof cancelHook) => { cancelHook = value; },
  };
}

test("accept reply uses persisted form and displays transition", async () => {
  const f = fixture(); const result = f.start(); await f.ready();
  const input = f.created[0];
  expect(input.id).toMatch(/^frm_/);
  expect(input.metadata).toEqual({ kind: "question" });
  expect(JSON.stringify(input)).toContain("model-a"); expect(JSON.stringify(input)).toContain("model-b");
  expect(JSON.stringify(input)).toContain("high"); expect(JSON.stringify(input)).toContain("complex task");
  expect(input.fields[0]).toMatchObject({ key: "decision", type: "string", required: true, custom: true,
    options: [{ value: "accept" }, { value: "reject" }] });
  f.queues[0].push(f.reply(input.id!, "accept"));
  expect(await result).toEqual({ kind: "accepted", via: "reply" });
});

for (const value of ["reject", "Accept", "custom text", ""]) test(`reply ${JSON.stringify(value)} rejects`, async () => {
  const f = fixture(); const result = f.start(); await f.ready();
  f.queues[0].push(f.reply(f.created[0].id!, value)); expect(await result).toEqual({ kind: "rejected" });
});

test("form cancellation rejects", async () => {
  const f = fixture(); const result = f.start(); await f.ready();
  f.queues[0].push({ id: "evt_cancel", created: 1, type: "form.cancelled", location: { directory: "/project" }, data: { id: f.created[0].id!, sessionID: "ses_1" } });
  expect(await result).toEqual({ kind: "rejected" });
});

test("timeout starts after create acknowledgment and not before 60000ms", async () => {
  const f = fixture(); let acknowledge!: (value: FormInfo) => void;
  f.setCreate((input) => new Promise((resolve) => { acknowledge = resolve; }));
  let settled = false; const result = f.start().then((value) => { settled = true; return value; }); await f.ready();
  f.advance(4_000); await Promise.resolve(); expect(settled).toBe(false);
  const input = f.created[0]; acknowledge({ id: input.id!, sessionID: input.sessionID, title: input.title, fields: [{ key: "decision", type: "string" }] });
  for (let i = 0; i < 10; i++) await Promise.resolve();
  f.advance(59_999); await Promise.resolve(); expect(settled).toBe(false);
  f.advance(1); expect(await result).toEqual({ kind: "accepted", via: "timeout" });
});

test("early event before POST response wins", async () => {
  const f = fixture(); let acknowledge!: (value: FormInfo) => void;
  f.setCreate(() => new Promise((resolve) => { acknowledge = resolve; }));
  const result = f.start(); await f.ready(); const input = f.created[0];
  f.queues[0].push(f.reply(input.id!, "accept"));
  for (let i = 0; i < 5; i++) await Promise.resolve();
  acknowledge({ id: input.id!, sessionID: input.sessionID, title: input.title, fields: [{ key: "decision", type: "string" }] });
  expect(await result).toEqual({ kind: "accepted", via: "reply" });
});

test("wrong location, session or form is ignored; first decision wins", async () => {
  const f = fixture(); const result = f.start(); await f.ready(); const id = f.created[0].id!;
  f.queues[0].push(f.reply(id, "accept", { location: { directory: "/other" } }));
  f.queues[0].push(f.reply("frm_other", "accept"));
  f.queues[0].push(f.reply(id, "accept", { data: { id, sessionID: "ses_other", answer: { decision: "accept" } } }));
  f.queues[0].push(f.reply(id, "reject")); f.queues[0].push(f.reply(id, "accept"));
  expect(await result).toEqual({ kind: "rejected" });
});

for (const mismatch of ["missing", "version", "pid", "nonce"]) test(`host ${mismatch} fails closed`, async () => {
  const f = fixture();
  if (mismatch === "missing") f.setAvailable(false);
  if (mismatch === "version") f.setInfo({ version: "wrong", pid: 123, urls: [], paths: { tmp: "/tmp" } });
  if (mismatch === "pid") f.setInfo({ version: "2.4.2", pid: 456, urls: [], paths: { tmp: "/tmp" } });
  if (mismatch === "nonce") f.setIdentity("wrong");
  expect((await f.start()).kind).toBe("error"); expect(f.created).toHaveLength(0);
});

test("abort invalidates and cancellation targets only identified form", async () => {
  const f = fixture(); const controller = new AbortController(); const result = f.start(proposal, controller); await f.ready();
  controller.abort(); expect(await result).toEqual({ kind: "invalidated" });
  await f.confirmation.cancel("ses_other", "frm_other");
  expect(f.cancelled).toContainEqual({ sessionID: "ses_other", formID: "frm_other" });
  expect(f.cancelled.every((entry) => entry.formID === f.created[0].id || entry.formID === "frm_other")).toBe(true);
});

test("SSE failure and POST failure never become timeout acceptance", async () => {
  const f = fixture(); const pending = f.start(); await f.ready(); f.queues[0].fail();
  expect((await pending).kind).toBe("error"); f.advance(60_000);
  const g = fixture(); g.setCreate(async () => { throw new Error("response lost"); });
  expect((await g.start()).kind).toBe("error"); expect(g.cancelled[0]).toEqual({ sessionID: "ses_1", formID: g.created[0].id! });
});

test("second stream connection invalidates host binding", async () => {
  const f = fixture(); const result = f.start(); await f.ready();
  f.queues[0].push({ id: "evt_reconnected", type: "server.connected", data: {} });
  expect((await result).kind).toBe("error");
});

test("cleanup failure cannot change interruption invalidation", async () => {
  const f = fixture(); f.setCancelFails(); const controller = new AbortController(); const result = f.start(proposal, controller); await f.ready();
  controller.abort(); expect(await result).toEqual({ kind: "invalidated" }); expect(f.cancelled).toHaveLength(1);
});

test("network timeout during lost POST response is error and cancels targeted form", async () => {
  const f = fixture(); f.setCreate(() => new Promise(() => {}));
  const result = f.start(); await f.ready(); f.advance(10_000);
  expect(await result).toEqual({ kind: "error", code: "network_timeout" });
  expect(f.cancelled).toEqual([{ sessionID: "ses_1", formID: f.created[0].id! }]);
});

test("late POST acknowledgment after timeout repeats targeted cleanup", async () => {
  const f = fixture(); let acknowledge!: (value: FormInfo) => void;
  f.setCreate(() => new Promise((resolve) => { acknowledge = resolve; }));
  const result = f.start(); await f.ready(); f.advance(10_000); expect((await result).kind).toBe("error");
  const input = f.created[0]; acknowledge({ id: input.id!, sessionID: input.sessionID, title: input.title, fields: [{ key: "decision", type: "string" }] });
  for (let i = 0; i < 10; i++) await Promise.resolve();
  expect(f.cancelled).toEqual([{ sessionID: "ses_1", formID: input.id! }, { sessionID: "ses_1", formID: input.id! }]);
});

test("failed persistence prevents creation", async () => {
  const f = fixture();
  const result = await f.confirmation.confirm(proposal, { signal: new AbortController().signal, isCurrent: () => true, recordFormID: async () => { throw new Error("storage"); } });
  expect(result).toEqual({ kind: "error", code: "transport_error" }); expect(f.created).toHaveLength(0);
});

test("late reply after interruption cannot override invalidation", async () => {
  const f = fixture(); const controller = new AbortController(); const result = f.start(proposal, controller); await f.ready();
  controller.abort(); f.queues[0].push(f.reply(f.created[0].id!, "accept"));
  expect(await result).toEqual({ kind: "invalidated" }); f.advance(60_000);
});

test("dispose invalidates active confirmation", async () => {
  const f = fixture(); const result = f.start(); await f.ready(); await f.confirmation.dispose();
  expect(await result).toEqual({ kind: "invalidated" });
  expect(await f.start()).toEqual({ kind: "invalidated" });
});

test("dispose waits for bounded cleanup of active forms", async () => {
  const f = fixture(); let release!: () => void;
  f.setCancel(() => new Promise<void>((resolve) => { release = resolve; }));
  const result = f.start(); await f.ready();
  let finished = false; const disposal = f.confirmation.dispose().then(() => { finished = true; });
  for (let i = 0; i < 10; i++) await Promise.resolve();
  expect(finished).toBe(false); expect(f.cancelled).toHaveLength(1);
  release(); await disposal; expect(await result).toEqual({ kind: "invalidated" });
});

test("independent sessions retain separate decisions", async () => {
  const f = fixture(); const first = f.start(); const second = f.start({ ...proposal, sessionID: "ses_2", id: "proposal-2" }); await f.ready(2);
  const a = f.created.find((entry) => entry.sessionID === "ses_1")!; const b = f.created.find((entry) => entry.sessionID === "ses_2")!;
  for (const q of f.queues) { q.push(f.reply(a.id!, "accept")); q.push(f.reply(b.id!, "reject", { data: { id: b.id!, sessionID: "ses_2", answer: { decision: "reject" } } })); }
  expect(await first).toEqual({ kind: "accepted", via: "reply" }); expect(await second).toEqual({ kind: "rejected" });
});

test("public SDK binds discovered endpoint, RPC location and native form without real network", async () => {
  const original = globalThis.fetch;
  const requests: Array<{ url: URL; init: RequestInit }> = [];
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder();
  const event = (value: ConfirmationEvent) => stream.enqueue(encoder.encode(`data: ${JSON.stringify(value)}\n\n`));
  const fakeFetch: typeof globalThis.fetch = Object.assign(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input)); requests.push({ url, init });
    if (url.pathname === "/api/info") return Response.json({ version: "2.4.2", pid: 123, urls: [], paths: { tmp: "/tmp" } });
    if (url.pathname === "/api/rpc/tier-router/hostIdentity") return Response.json({ output: { instanceID: "nonce" } });
    if (url.pathname === "/api/event") return new Response(new ReadableStream<Uint8Array>({
      start(controller) { stream = controller; event({ id: "evt_connected", type: "server.connected", data: {} }); },
    }), { headers: { "content-type": "text/event-stream" } });
    if (url.pathname === "/api/session/ses_1/form") {
      const body: { id: string; title: string; fields: FormInfo["fields"]; metadata: FormInfo["metadata"] } = JSON.parse(String(init.body));
      event({ id: "evt_reply", created: 1, type: "form.replied", location: { directory: "/project" }, data: { id: body.id, sessionID: "ses_1", answer: { decision: "accept" } } });
      return Response.json({ data: { ...body, sessionID: "ses_1" } });
    }
    throw new Error(`unexpected request ${url}`);
  }, { preconnect: original.preconnect });
  globalThis.fetch = fakeFetch;
  try {
    const f = createConfirmation({ location: "/project", version: "2.4.2", instanceID: "nonce", pid: 123,
      discover: async () => ({ url: "http://service", auth: { type: "basic", username: "user", password: "password" } }),
    });
    let saved = "";
    expect(await f.confirm(proposal, { signal: new AbortController().signal, isCurrent: () => true, recordFormID: async (id) => { saved = id; } })).toEqual({ kind: "accepted", via: "reply" });
    expect(saved).toMatch(/^frm_/);
    expect(requests.map(({ url }) => url.pathname)).toEqual(["/api/info", "/api/rpc/tier-router/hostIdentity", "/api/event", "/api/session/ses_1/form"]);
    expect(requests[1].url.searchParams.get("location[directory]")).toBe("/project");
    expect(new Headers(requests[0].init.headers).get("authorization")).toBe(`Basic ${btoa("user:password")}`);
  } finally { globalThis.fetch = original; }
});
