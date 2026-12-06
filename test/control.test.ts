import { expect, test } from "bun:test";
import { parseConfig } from "../src/config";
import { createControl, formatStatus } from "../src/control";
import { createRouter } from "../src/router";
import { fakeDeps } from "./helpers";

const router = () => createRouter(fakeDeps({ jev: { index: 0, kind: "chat", confidence: 0.9, costUsd: 0, reportedCostUsd: 0, tokens: null, costCapped: false } }));

test("le statut affiche palier, mode et dépense du jour", () => {
  const s = formatStatus({
    index: 2,
    tier: { name: "standard", model: "mimo-v2.6-pro", variant: null },
    spend: { todayUsd: 0.42, monthUsd: 3.1 },
    mode: "auto",
  });
  expect(s).toContain("standard");
  expect(s).toContain("mimo-v2.6-pro");
  expect(s).toContain("0.42");
  expect(s).toContain("auto");
});

test("en shadow, le statut montre aussi la décision non appliquée", () => {
  const s = formatStatus({
    index: 0,
    tier: { name: "quick", model: "glm-5.3-flash", variant: "low" },
    wouldTier: { name: "strong", model: "kimi-k3.1-pro", variant: "high" },
    spend: { todayUsd: 0, monthUsd: 0 },
    mode: "shadow",
  });
  expect(s).toContain("would: strong");
});

test("forcer un palier inconnu renvoie une erreur lisible", async () => {
  const c = createControl({ router: router(), config: parseConfig({}).config, notify: async () => {}, rate: async () => true });
  await expect(c.tool.execute({ tier: "nope" }, { sessionID: "ses_1" })).rejects.toThrow(/unknown tier/);
});

test("forcer null libère le forçage", async () => {
  const c = createControl({ router: router(), config: parseConfig({}).config, notify: async () => {}, rate: async () => true });
  const result = await c.tool.execute({ tier: null }, { sessionID: "ses_1" });
  expect(result.content).toContain("released");
});

test("forcer un palier connu le transmet au routeur", async () => {
  const r = router();
  const c = createControl({ router: r, config: parseConfig({}).config, notify: async () => {}, rate: async () => true });
  const result = await c.tool.execute({ tier: "max" }, { sessionID: "ses_1" });
  expect(result.content).toContain("max");
  await r.onModelResolve({
    sessionID: "ses_1",
    kind: "primary",
    model: { providerID: "opencode-go", id: "auto" },
  } as any);
  expect(r.status("ses_1")?.tier.name).toBe("max");
});

test("outil attend la persistance et décrit une demande, pas une application", async () => {
  const r = router();
  let release!: () => void;
  let done = false;
  let answered = false;
  r.setForced = async () => { await new Promise<void>((resolve) => { release = resolve; }); done = true; };
  const c = createControl({ router: r, config: parseConfig({}).config, notify: async () => {}, rate: async () => true });
  const operation = c.tool.execute({ tier: "max" }, { sessionID: "ses_wait" });
  void operation.then(() => { answered = true; });
  await Promise.resolve();
  expect(done).toBe(false);
  expect(answered).toBe(false);
  release();
  const result = await operation;
  expect(done).toBe(true);
  expect(result.content).toMatch(/request|requested|enregistr/i);
});

test("rate 4 appelle deps.rate avec 4", async () => {
  const calls: number[] = [];
  const c = createControl({ router: router(), config: parseConfig({}).config, notify: async () => {}, rate: async (_id, n) => { calls.push(n); return true; } });
  await c.command.execute({ sessionID: "ses_1", prompt: { text: "rate 4" } });
  expect(calls).toEqual([4]);
});

test("rate 0 notifie l'usage et n'appelle pas deps.rate", async () => {
  const calls: number[] = [];
  const notices: string[] = [];
  const c = createControl({ router: router(), config: parseConfig({}).config, notify: async (_id, text) => { notices.push(text); }, rate: async (_id, n) => { calls.push(n); return true; } });
  await c.command.execute({ sessionID: "ses_1", prompt: { text: "rate 0" } });
  expect(calls).toEqual([]);
  expect(notices.join(" ")).toContain("usage");
});

test("rate abc notifie l'usage et n'appelle pas deps.rate", async () => {
  const calls: number[] = [];
  const notices: string[] = [];
  const c = createControl({ router: router(), config: parseConfig({}).config, notify: async (_id, text) => { notices.push(text); }, rate: async (_id, n) => { calls.push(n); return true; } });
  await c.command.execute({ sessionID: "ses_1", prompt: { text: "rate abc" } });
  expect(calls).toEqual([]);
  expect(notices.join(" ")).toContain("usage");
});

test("rate 6 notifie l'usage et n'appelle pas deps.rate", async () => {
  const calls: number[] = [];
  const notices: string[] = [];
  const c = createControl({ router: router(), config: parseConfig({}).config, notify: async (_id, text) => { notices.push(text); }, rate: async (_id, n) => { calls.push(n); return true; } });
  await c.command.execute({ sessionID: "ses_1", prompt: { text: "rate 6" } });
  expect(calls).toEqual([]);
  expect(notices.join(" ")).toContain("usage");
});

test("rate sans message connu notifie qu'aucune décision n'est à noter", async () => {
  const calls: number[] = [];
  const notices: string[] = [];
  const c = createControl({ router: router(), config: parseConfig({}).config, notify: async (_id, text) => { notices.push(text); }, rate: async () => false });
  await c.command.execute({ sessionID: "ses_1", prompt: { text: "rate 4" } });
  expect(calls).toEqual([]);
  expect(notices.join(" ")).toContain("aucune décision");
});

test("sans argument, la commande garde le comportement de statut", async () => {
  const notices: string[] = [];
  const c = createControl({ router: router(), config: parseConfig({}).config, notify: async (_id, text) => { notices.push(text); }, rate: async () => true });
  await c.command.execute({ sessionID: "ses_1", prompt: { text: "" } });
  expect(notices.length).toBe(1);
});