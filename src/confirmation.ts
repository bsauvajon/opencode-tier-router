import { OpenCode, type FormCancelled, type FormInfo, type FormReplied, type ServerInfo, type SessionFormCancelInput, type SessionFormCreateInput, type V2EventServerConnected } from "@opencode/client";
import { Service, type Endpoint } from "@opencode/client/service";
import { TierRouterRpc } from "./rpc";
import type { AppliedTier } from "./types";

export type Proposal = { id: string; sessionID: string; from: AppliedTier; to: AppliedTier; reason: string };
export type ConfirmResult = { kind: "accepted"; via: "reply" | "timeout" } | { kind: "rejected" } | { kind: "invalidated" } | { kind: "error"; code: string };
export type ConfirmationEvent = FormReplied | FormCancelled | V2EventServerConnected;
type Timer = number | NodeJS.Timeout;
export interface ConfirmationClient {
  info(signal: AbortSignal): Promise<ServerInfo>;
  identity(location: string, signal: AbortSignal): Promise<{ instanceID: string }>;
  subscribe(signal: AbortSignal): AsyncIterable<ConfirmationEvent>;
  create(input: SessionFormCreateInput, signal: AbortSignal): Promise<FormInfo>;
  cancel(input: SessionFormCancelInput, signal: AbortSignal): Promise<void>;
}
export interface ConfirmationDeps {
  location: string;
  version: string;
  instanceID: string;
  pid?: number;
  discover?: () => Promise<Endpoint | undefined>;
  makeClient?: (endpoint: Endpoint) => ConfirmationClient;
  setTimeout?: (fn: () => void, ms: number) => Timer;
  clearTimeout?: (id: Timer) => void;
}

const networkTimeout = 10_000;

function makeClient(endpoint: Endpoint): ConfirmationClient {
  const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) });
  return {
    info: (signal) => client.server.info({ signal }),
    identity: async (location, signal) => {
      const value = await client.rpc(TierRouterRpc).hostIdentity({}, { location: { directory: location }, signal });
      if (typeof value !== "object" || value === null || !("instanceID" in value) || typeof value.instanceID !== "string") throw new Error("host_mismatch");
      return { instanceID: value.instanceID };
    },
    subscribe: (signal) => client.event.subscribe({ types: ["form.replied", "form.cancelled"], signal }),
    create: (input, signal) => client.session.form.create(input, { signal }),
    cancel: (input, signal) => client.session.form.cancel(input, { signal }),
  };
}

export function createConfirmation(deps: ConfirmationDeps) {
  const later = deps.setTimeout ?? setTimeout;
  const clear = deps.clearTimeout ?? clearTimeout;
  const active = new Map<AbortController, Promise<void>>();
  let disposed = false;

  async function verified(signal: AbortSignal): Promise<ConfirmationClient> {
    const endpoint = await (deps.discover ?? Service.discover)();
    if (!endpoint || signal.aborted) throw new Error("service_unavailable");
    const client = (deps.makeClient ?? makeClient)(endpoint);
    const info = await client.info(signal);
    if (signal.aborted || info.version !== deps.version || info.pid !== (deps.pid ?? process.pid)) throw new Error("host_mismatch");
    const identity = await client.identity(deps.location, signal);
    if (signal.aborted || identity.instanceID !== deps.instanceID) throw new Error("host_mismatch");
    return client;
  }

  async function boundedCancel(client: ConfirmationClient, sessionID: string, formID: string): Promise<void> {
    const controller = new AbortController();
    let timer: Timer | undefined;
    try {
      await Promise.race([
        client.cancel({ sessionID, formID }, controller.signal),
        new Promise<void>((resolve) => { timer = later(() => { controller.abort(); resolve(); }, networkTimeout); }),
      ]);
    } catch { /* cancellation is best effort */ }
    finally { if (timer !== undefined) clear(timer); controller.abort(); }
  }

  async function cancel(sessionID: string, formID: string): Promise<void> {
    const controller = new AbortController();
    let timer: Timer | undefined;
    try {
      await Promise.race([
        (async () => { const client = await verified(controller.signal); await boundedCancel(client, sessionID, formID); })(),
        new Promise<void>((resolve) => { timer = later(() => { controller.abort(); resolve(); }, networkTimeout); }),
      ]);
    } catch { /* stale forms may already be gone */ }
    finally { if (timer !== undefined) clear(timer); controller.abort(); }
  }

  async function confirm(proposal: Proposal, context: { signal: AbortSignal; isCurrent(): boolean; recordFormID(formID: string): Promise<void> }): Promise<ConfirmResult> {
    if (disposed || context.signal.aborted) return { kind: "invalidated" };
    const controller = new AbortController();
    let completed!: () => void;
    active.set(controller, new Promise<void>((resolve) => { completed = resolve; }));
    let done = false;
    let acknowledged = false;
    let posted = false;
    let early: ConfirmResult | undefined;
    let client: ConfirmationClient | undefined;
    const formID = `frm_${crypto.randomUUID().replaceAll("-", "")}`;
    let resolveResult!: (result: ConfirmResult) => void;
    const result = new Promise<ConfirmResult>((resolve) => { resolveResult = resolve; });
    const finish = (value: ConfirmResult) => { if (!done) { done = true; resolveResult(value); } };
    const abort = () => finish({ kind: "invalidated" });
    context.signal.addEventListener("abort", abort, { once: true });
    controller.signal.addEventListener("abort", abort, { once: true });
    let setupTimer: Timer | undefined = later(() => finish({ kind: "error", code: "network_timeout" }), networkTimeout);
    let decisionTimer: Timer | undefined;
    void (async () => {
      try {
        client = await verified(controller.signal);
        if (done) return;
        const iterator = client.subscribe(controller.signal)[Symbol.asyncIterator]();
        const first = await iterator.next();
        if (done) return;
        if (first.done || first.value.type !== "server.connected") throw new Error("event_unavailable");
        void (async () => {
          try {
            while (!done) {
              const next = await iterator.next();
              if (done) return;
              if (next.done) throw new Error("event_unavailable");
              const event = next.value;
              if (event.type === "server.connected") throw new Error("event_reconnected");
              if (event.location?.directory !== deps.location || event.data.sessionID !== proposal.sessionID || event.data.id !== formID) continue;
              const decision: ConfirmResult = event.type === "form.replied" && event.data.answer.decision === "accept" ? { kind: "accepted", via: "reply" } : { kind: "rejected" };
              if (acknowledged) finish(decision); else early ??= decision;
            }
          } catch { if (!done) finish({ kind: "error", code: "event_unavailable" }); }
        })();
        await context.recordFormID(formID);
        if (done) return;
        if (!context.isCurrent()) { finish({ kind: "invalidated" }); return; }
        const describe = (tier: AppliedTier) => `${tier.name} (${tier.providerID}/${tier.model}, variant: ${tier.variant ?? "none"})`;
        const input: SessionFormCreateInput = {
          id: formID, sessionID: proposal.sessionID,
          title: `Routing: ${describe(proposal.from)} → ${describe(proposal.to)}. ${proposal.reason}. Auto-accept after 60 seconds.`,
          metadata: { kind: "question" },
          fields: [{ key: "decision", type: "string", required: true, custom: true, options: [{ value: "accept", label: "Accept" }, { value: "reject", label: "Reject" }] }],
        };
        posted = true;
        const created = await client.create(input, controller.signal);
        if (done) { void boundedCancel(client, proposal.sessionID, formID); return; }
        if (created.id !== formID || created.sessionID !== proposal.sessionID) throw new Error("form_mismatch");
        acknowledged = true;
        if (setupTimer !== undefined) { clear(setupTimer); setupTimer = undefined; }
        if (early) finish(early);
        else decisionTimer = later(() => finish({ kind: "accepted", via: "timeout" }), 60_000);
      } catch { if (!done) finish(context.isCurrent() ? { kind: "error", code: "transport_error" } : { kind: "invalidated" }); }
    })();
    const outcome = await result;
    if (setupTimer !== undefined) clear(setupTimer);
    if (decisionTimer !== undefined) clear(decisionTimer);
    context.signal.removeEventListener("abort", abort);
    controller.signal.removeEventListener("abort", abort);
    controller.abort();
    if (posted && client && (outcome.kind === "invalidated" || outcome.kind === "error" || (outcome.kind === "accepted" && outcome.via === "timeout"))) {
      await boundedCancel(client, proposal.sessionID, formID);
    }
    active.delete(controller);
    completed();
    return outcome;
  }

  return { confirm, cancel, async dispose() { disposed = true; for (const controller of active.keys()) controller.abort(); await Promise.all(active.values()); } };
}
