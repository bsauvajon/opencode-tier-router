import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { TierRouterRpc } from "../src/rpc";

const solid = require("../node_modules/solid-js/dist/solid.js") as typeof import("solid-js");
const quick = { name: "quick", providerID: "provider", model: "model-a", variant: "low" };
const pro = { name: "pro", providerID: "provider", model: "model-b", variant: "high" };
const event = (id: string, data: object, directory = "/project") => ({ id, created: Date.now(), type: "rpc.tier-router.routing", location: { directory }, data });
const selected = { sessionID: "ses_1", turn: 1, status: "selected", to: quick, reason: "initial" };
const changed = { sessionID: "ses_1", turn: 2, status: "selected", from: quick, to: pro, reason: "capacity" };

function client() {
  const listeners = new Map<string, Set<(event: any) => void>>();
  let latest: ((event: any) => void) | undefined;
  return {
    rpc: (_definition: unknown) => ({
      events: { on: (name: string, fn: (event: any) => void) => {
        const entries = listeners.get(name) ?? new Set(); listeners.set(name, entries); entries.add(fn);
        if (name === "routing") latest = fn;
        return () => { entries.delete(fn); };
      } },
      getConfig: async () => ({ config: {}, models: [], errors: [] }),
      status: async () => ({}),
    }),
    emit: (value: ReturnType<typeof event>) => { for (const fn of listeners.get("routing") ?? []) fn(value); },
    old: () => latest,
    count: () => listeners.get("routing")?.size ?? 0,
  };
}

function guiPlugin() {
  const code = readFileSync("dist/gui-experimental.cjs", "utf8");
  const exports: { default?: { setup: (ctx: any) => void } } = {};
  const web = new Proxy({}, { get: () => () => () => ({}) });
  const load = (name: string) => {
    if (name === "solid-js") return solid;
    if (name === "solid-js/web") return web;
    if (name === "@opencode/plugin/gui") return { Plugin: { define: (value: unknown) => value }, SettingsPage: {} };
    if (name === "@opencode/plugin/rpc") return { Rpc: { define: (value: unknown) => value } };
    throw new Error(`Unexpected bundle dependency: ${name}`);
  };
  new Function("require", "exports", "module", code)(load, exports, { exports });
  return exports.default!;
}

test("Desktop GUI filters sessions, shows changes and simulations, and cleans up on reconnect", () => {
  const first = client(); const second = client(); const toasts: any[] = [];
  const [currentClient, setClient] = solid.createSignal(first);
  const [connected, setConnected] = solid.createSignal(true);
  let session = "ses_1";
  let dispose!: () => void;
  solid.createRoot((stop) => {
    dispose = stop;
    guiPlugin().setup({
      app: { platform: "desktop" },
      get client() { return currentClient(); },
      sessions: { current: () => ({ id: session, location: { directory: "/project" }, server: { builtin: true } }) },
      servers: { list: () => ["sidecar"], get: () => ({ builtin: true, connected: connected() }) },
      toast: { show: (toast: any) => { toasts.push(toast); } },
      ui: {}, t: (key: string) => key, add: () => {},
    });
  });
  expect(first.count()).toBe(1);
  first.emit(event("evt_initial", selected));
  expect(JSON.stringify(toasts)).toContain("Tier Router a sélectionné");
  expect(JSON.stringify(toasts)).toContain("quick");
  expect(JSON.stringify(toasts)).toContain("model-a");
  expect(JSON.stringify(toasts)).toContain("low");
  first.emit(event("evt_other", { ...changed, sessionID: "ses_other" }));
  first.emit(event("evt_wrong_location", changed, "/other"));
  first.emit(event("evt_unchanged", { ...selected, turn: 2 }));
  expect(toasts).toHaveLength(1);
  first.emit(event("evt_change", changed));
  expect(JSON.stringify(toasts[1])).toContain("quick");
  expect(JSON.stringify(toasts[1])).toContain("pro");
  expect(JSON.stringify(toasts[1])).toContain("→");
  expect(JSON.stringify(toasts[1])).toContain("capacity");
  expect(JSON.stringify(toasts[1])).not.toContain("exécuté");
  first.emit(event("evt_shadow", { ...changed, status: "simulated", from: pro, to: quick }));
  expect(JSON.stringify(toasts[2]).toLowerCase()).toContain("simulation");
  first.emit(event("evt_shadow", { ...changed, status: "simulated", from: pro, to: quick }));
  expect(toasts).toHaveLength(3);
  first.emit(event("evt_rejected", { ...changed, status: "rejected", from: pro, to: quick, reason: "budget" }));
  first.emit(event("evt_error", { ...changed, status: "error", from: pro, to: quick, reason: "transport" }));
  expect(JSON.stringify(toasts[3])).toContain("conservé"); expect(JSON.stringify(toasts[3])).toContain("budget");
  expect(JSON.stringify(toasts[4])).toContain("erreur"); expect(JSON.stringify(toasts[4])).not.toContain("a sélectionné");
  const stale = first.old()!;
  setConnected(false); setClient(second); setConnected(true);
  expect(first.count()).toBe(0); expect(second.count()).toBe(1);
  stale(event("evt_stale", changed)); second.emit(event("evt_change", changed));
  second.emit({ ...event("evt_change", { ...changed, to: { ...pro, variant: "old" } }), created: 1 });
  expect(toasts).toHaveLength(5);
  second.emit(event("evt_new", { ...changed, to: { ...pro, variant: "max" } }));
  expect(toasts).toHaveLength(6);
  session = "ses_other"; second.emit(event("evt_hidden", changed));
  expect(toasts).toHaveLength(6);
  const closed = second.old()!; dispose(); expect(second.count()).toBe(0);
  session = "ses_1"; closed(event("evt_after_close", { ...changed, to: quick })); expect(toasts).toHaveLength(6);
});

test("GUI web never subscribes to informational routing events", () => {
  const remote = client(); let dispose!: () => void;
  solid.createRoot((stop) => { dispose = stop; guiPlugin().setup({ app: { platform: "web" }, client: remote, sessions: { current: () => undefined }, toast: { show: () => { throw new Error("web toast"); } }, ui: {}, t: (key: string) => key, add: () => {} }); });
  expect(remote.count()).toBe(0); dispose();
});

test("TUI filters sessions, reconnects without stale events, and unsubscribes", async () => {
  const entry = await import("@bsauvajon/opencode-tier-router/tui").catch(() => undefined);
  expect(entry?.default).toBeDefined();
  const first = client(); const second = client(); const toasts: any[] = [];
  let current = first; let route: { type: "session"; sessionID: string } | { type: "home" } = { type: "session", sessionID: "ses_1" };
  let reconnect!: () => void; let stopped = false;
  const context = {
    get client() { return current; }, location: { directory: "/project" },
    data: { on: (type: string, fn: () => void) => { if (type === "server.connected") reconnect = fn; return () => { stopped = true; }; } },
    ui: { router: { current: () => route }, toast: { show: (toast: any) => { toasts.push(toast); } } },
  };
  const stop = await entry!.default.setup(context as never);
  expect(first.count()).toBe(1);
  first.emit(event("evt_initial", selected));
  expect(JSON.stringify(toasts)).toContain("Tier Router a sélectionné");
  expect(JSON.stringify(toasts)).toContain("model-a"); expect(JSON.stringify(toasts)).toContain("low");
  first.emit(event("evt_other", { ...changed, sessionID: "ses_other" }));
  first.emit(event("evt_wrong_location", changed, "/other"));
  first.emit(event("evt_same", { ...selected, turn: 2 }));
  expect(toasts).toHaveLength(1);
  first.emit(event("evt_change", changed));
  expect(JSON.stringify(toasts[1])).toContain("quick"); expect(JSON.stringify(toasts[1])).toContain("pro"); expect(JSON.stringify(toasts[1])).toContain("→"); expect(JSON.stringify(toasts[1])).toContain("capacity");
  expect(JSON.stringify(toasts[1])).not.toContain("exécuté");
  first.emit(event("evt_shadow", { ...changed, status: "simulated", from: pro, to: quick }));
  expect(JSON.stringify(toasts[2]).toLowerCase()).toContain("simulation");
  first.emit(event("evt_shadow", { ...changed, status: "simulated", from: pro, to: quick }));
  expect(toasts).toHaveLength(3);
  first.emit(event("evt_rejected", { ...changed, status: "rejected", from: pro, to: quick, reason: "budget" }));
  first.emit(event("evt_error", { ...changed, status: "error", from: pro, to: quick, reason: "transport" }));
  expect(JSON.stringify(toasts[3])).toContain("conservé"); expect(JSON.stringify(toasts[3])).toContain("budget");
  expect(JSON.stringify(toasts[4])).toContain("erreur"); expect(JSON.stringify(toasts[4])).not.toContain("a sélectionné");
  const stale = first.old()!; current = second; reconnect();
  expect(first.count()).toBe(0); expect(second.count()).toBe(1);
  stale(event("evt_stale", changed)); second.emit(event("evt_change", changed));
  second.emit({ ...event("evt_change", { ...changed, to: { ...pro, variant: "old" } }), created: 1 });
  expect(toasts).toHaveLength(5);
  second.emit(event("evt_new", { ...changed, to: { ...pro, variant: "max" } })); expect(toasts).toHaveLength(6);
  route = { type: "home" }; second.emit(event("evt_home", changed)); expect(toasts).toHaveLength(6);
  const closed = second.old()!; await stop?.(); expect(second.count()).toBe(0); expect(stopped).toBe(true);
  route = { type: "session", sessionID: "ses_1" }; closed(event("evt_after_close", { ...changed, to: quick })); expect(toasts).toHaveLength(6);
  expect(TierRouterRpc.events.routing).toBeDefined();
});

for (const kind of ["Desktop", "TUI"] as const) {
  async function setup() {
    const first = client(); const second = client(); const toasts: any[] = [];
    const [currentClient, setClient] = solid.createSignal(first);
    const [connected, setConnected] = solid.createSignal(true);
    let session = "ses_1"; let reconnect!: () => void; let stop!: () => void | Promise<void>;
    if (kind === "Desktop") {
      solid.createRoot((dispose) => {
        stop = dispose;
        guiPlugin().setup({
          app: { platform: "desktop" }, get client() { return currentClient(); },
          sessions: { current: () => ({ id: session, location: { directory: "/project" }, server: { builtin: true } }) },
          servers: { list: () => ["sidecar"], get: () => ({ builtin: true, connected: connected() }) },
          toast: { show: (toast: any) => { toasts.push(toast); } }, ui: {}, t: (key: string) => key, add: () => {},
        });
      });
    } else {
      const tui = (await import("@bsauvajon/opencode-tier-router/tui")).default;
      const context = {
        get client() { return currentClient(); }, location: { directory: "/project" },
        data: { on: (_type: string, fn: () => void) => { reconnect = fn; return () => {}; } },
        ui: { router: { current: () => ({ type: "session", sessionID: session }) }, toast: { show: (toast: any) => { toasts.push(toast); } } },
      };
      stop = (await tui.setup(context as never))!;
    }
    return { first, second, toasts, session: (value: string) => { session = value; }, stop,
      disconnect: () => { if (kind === "Desktop") setConnected(false); setClient(second); },
      reconnect: () => { if (kind === "Desktop") setConnected(true); else reconnect(); } };
  }

  test(`${kind}: returning to a session displays a real transition`, async () => {
    const f = await setup();
    try {
      f.first.emit(event("initial", selected));
      f.session("ses_other"); f.first.emit(event("hidden", changed));
      f.session("ses_1"); f.first.emit(event("return", { ...changed, from: pro, to: quick }));
      expect(f.toasts).toHaveLength(2);
      expect(JSON.stringify(f.toasts[1])).toContain("pro"); expect(JSON.stringify(f.toasts[1])).toContain("quick");
    } finally { await f.stop(); }
  });

  test(`${kind}: a post-mutation error reports ambiguity, not preservation`, async () => {
    const f = await setup();
    try {
      f.first.emit(event("ambiguous", { ...changed, status: "error", reason: "selection_ambiguous" }));
      expect(f.toasts).toHaveLength(1);
      expect(JSON.stringify(f.toasts[0]).toLowerCase()).toContain("ambigu");
      expect(JSON.stringify(f.toasts[0]).toLowerCase()).not.toContain("conservé");
    } finally { await f.stop(); }
  });

  test(`${kind}: headline keeps tier names only, details carry model, variant and reason`, async () => {
    const f = await setup();
    try {
      f.first.emit(event("change", changed));
      expect(f.toasts).toHaveLength(1);
      const toast = f.toasts[0];
      const headline: string = toast.title ?? "";
      const detail: string = kind === "Desktop" ? toast.description ?? "" : toast.message ?? "";
      expect(headline).toContain("quick");
      expect(headline).toContain("pro");
      expect(headline).not.toContain("model-a");
      expect(headline).not.toContain("model-b");
      expect(detail).toContain("model-a");
      expect(detail).toContain("model-b");
      expect(detail).toContain("high");
      expect(detail).toContain("capacity");
    } finally { await f.stop(); }
  });

  test(`${kind}: toasts stay on screen long enough to read`, async () => {
    const f = await setup();
    try {
      f.first.emit(event("initial", selected));
      expect(f.toasts).toHaveLength(1);
      expect(f.toasts[0].duration).toBeGreaterThanOrEqual(10_000);
    } finally { await f.stop(); }
  });

  test(`${kind}: repeated initial choice and unchanged transition produce no duplicate`, async () => {
    const f = await setup();
    try {
      f.first.emit(event("initial", selected));
      f.first.emit(event("initial-again", selected));
      f.first.emit(event("unchanged", { ...selected, from: quick }));
      expect(f.toasts).toHaveLength(1);
    } finally { await f.stop(); }
  });

  test(`${kind}: a transition after a missed disconnected event is displayed`, async () => {
    const f = await setup();
    try {
      f.first.emit(event("initial", selected));
      f.disconnect(); f.first.emit(event("missed", changed)); f.reconnect();
      f.second.emit(event("after", { ...changed, from: pro, to: quick }));
      expect(f.toasts).toHaveLength(2);
    } finally { await f.stop(); }
  });

  test(`${kind}: a valid new event survives server clock rollback`, async () => {
    const f = await setup();
    try {
      f.first.emit({ ...event("before", selected), created: 5000 });
      f.first.emit({ ...event("after", changed), created: 1000 });
      expect(f.toasts).toHaveLength(2);
    } finally { await f.stop(); }
  });

  test(`${kind}: unchanged simulations deduplicate across navigation and reconnect without hiding changes`, async () => {
    const f = await setup();
    try {
      const simulation = { ...changed, status: "simulated" };
      f.first.emit(event("simulation-one", simulation)); f.first.emit(event("simulation-two", simulation));
      expect(f.toasts).toHaveLength(1);
      f.session("ses_other"); f.first.emit(event("hidden", simulation)); f.session("ses_1");
      f.first.emit(event("simulation-three", simulation));
      f.disconnect(); f.reconnect(); f.second.emit(event("simulation-four", simulation));
      expect(f.toasts).toHaveLength(1);
      f.second.emit(event("simulation-change", { ...simulation, to: { ...pro, variant: "max" } }));
      expect(f.toasts).toHaveLength(2);
      f.second.emit(event("real-transition", changed));
      expect(f.toasts).toHaveLength(3);
      f.second.emit(event("simulation-after-selection", { ...simulation, to: { ...pro, variant: "max" } }));
      expect(f.toasts).toHaveLength(4);
    } finally { await f.stop(); }
  });
}
