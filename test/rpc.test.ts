import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfigFile, openConfigStore, writeConfigFile } from "../src/configstore";
import { createHandlers, type HandlerDeps } from "../src/rpc-handlers";
import { createRouter } from "../src/router";
import { fakeDeps } from "./helpers";
import { TierRouterRpc } from "../src/rpc";

test("RPC host identity declares read-only nonce contract", () => {
  expect(Reflect.get(TierRouterRpc.methods, "hostIdentity")).toEqual({
    input: { type: "object", additionalProperties: false },
    output: { type: "object", properties: { instanceID: { type: "string" } }, required: ["instanceID"], additionalProperties: false },
  });
});

const setup = async (overrides: Partial<HandlerDeps> = {}) => {
  const path = join(mkdtempSync(join(tmpdir(), "tr-rpc-")), "config.json");
  const store = await openConfigStore({ path, options: {} });
  const base = fakeDeps({ jev: { index: 2, kind: "implement", confidence: 0.9, costUsd: 0, reportedCostUsd: 0, tokens: null, costCapped: false } });
  const router = createRouter(base);
  await router.onModelResolve({
    sessionID: "ses_rpc",
    kind: "primary",
    model: { providerID: "opencode-go", id: "auto" },
  } as never);
  const emitted: number[] = [];
  const deps: HandlerDeps = {
    path,
    store,
    router,
    ledger: base.ledger,
    models: [
      { model: "glm-5.3-flash", variants: ["low", "high", "max"], inputPrice: 0.15, outputPrice: 0.5, cacheReadPrice: 0.03, context: 1_000_000, maxOutput: 131_072 },
    ],
    checkTiers: () => [],
    tiersFor: () => router.tiers(),
    decisions: () => [],
    cascadeDecisions: () => [],
    probe: async () => ({ model: "opencode-go/jev-1.14", latencyMs: 42 }),
    emit: (at) => emitted.push(at),
    ...overrides,
  };
  return { path, store, handlers: createHandlers(deps), emitted };
};

test("getConfig renvoie la config, les erreurs et le catalogue", async () => {
  const { handlers } = await setup();
  const out = await handlers.getConfig({});
  expect(out.config.mode).toBe("auto");
  expect(out.config.feedback).toBe("information");
  expect(out.models[0].variants).toContain("high");
  expect(out.optionsIgnored).toBe(false);
});

test("saveConfig refuse une modification de providers", async () => {
  const { handlers, store } = await setup();
  const out = await handlers.saveConfig({
    config: { ...JSON.parse(JSON.stringify(store.current())), providers: ["opencode"] },
  });
  expect(out.ok).toBe(false);
  expect(out.errors[0]).toMatch(/restart/i);
});

test("saveConfig refuse un palier inconnu et ne touche pas au fichier", async () => {
  const { handlers, path } = await setup({ checkTiers: () => ["tier pro: model nope not in catalog"] });
  const before = readFileSync(path, "utf8");
  const doc = JSON.parse(before);
  const out = await handlers.saveConfig({ config: { ...doc, mode: "shadow" } });
  expect(out.ok).toBe(false);
  expect(out.errors[0]).toMatch(/nope/);
  expect(readFileSync(path, "utf8")).toBe(before);
});

test("saveConfig valide remplace la config et émet changed", async () => {
  const { handlers, store, emitted } = await setup();
  const doc = JSON.parse(JSON.stringify(store.current()));
  const out = await handlers.saveConfig({ config: { ...doc, mode: "shadow" } });
  expect(out.ok).toBe(true);
  expect(store.current().mode).toBe("shadow");
  expect(emitted).toHaveLength(1);
});

test("saveConfig applique feedback indépendamment du mode et refuse une valeur invalide", async () => {
  const { handlers, store, path } = await setup();
  const doc = JSON.parse(JSON.stringify(store.current()));
  const saved = await handlers.saveConfig({ config: { ...doc, mode: "shadow", feedback: "confirmation" } });
  expect(saved.ok).toBe(true);
  expect((await handlers.getConfig({})).config).toMatchObject({ mode: "shadow", feedback: "confirmation" });
  expect((await loadConfigFile(path, {})).config.feedback).toBe("confirmation");
  const before = readFileSync(path, "utf8");
  const bad = await handlers.saveConfig({ config: { ...doc, feedback: "invalid" } });
  expect(bad.ok).toBe(false);
  expect(readFileSync(path, "utf8")).toBe(before);
  expect(store.current().feedback).toBe("confirmation");
});

test("status expose la dernière décision et la dépense", async () => {
  const { handlers } = await setup({
    decisions: () => [{ at: "2026-11-29T13:24:31.703Z", tier: "standard", source: "jev", model: "mimo-v2.6-pro" }],
  });
  const out = await handlers.status({});
  expect(out.routingActive).toBe(true);
  expect(out.lastDecision).toMatchObject({ tier: "standard" });
  expect(out.spend).toHaveProperty("todayUsd");
  expect(out.lastDecisions).toHaveLength(1);
});

test("status signale un routage inactif", async () => {
  const { handlers } = await setup({ checkTiers: () => ["no priced tier"], tiersFor: () => [] });
  const out = await handlers.status({});
  expect(out.routingActive).toBe(false);
  expect(out.fileErrors).toContain("no priced tier");
});

test("status conserve le routage actif avec une erreur catalogue si deux paliers restent utilisables", async () => {
  const tiers = fakeDeps({ jev: null }).tiers();
  expect(tiers.length).toBeGreaterThanOrEqual(2);
  const { handlers } = await setup({ checkTiers: () => ["unknown variant"], tiersFor: () => tiers });
  const out = await handlers.status({});
  expect(out.routingActive).toBe(true);
  expect(out.fileErrors).toContain("unknown variant");
});

test("probeClassifier rapporte une erreur sans lever", async () => {
  const { handlers } = await setup({
    probe: async () => {
      throw new Error("402 Insufficient balance");
    },
  });
  const out = await handlers.probeClassifier({});
  expect(out.ok).toBe(false);
  expect(out.error).toContain("402");
});

test("probeClassifier rapporte la latence quand Jev répond", async () => {
  const { handlers } = await setup();
  const out = await handlers.probeClassifier({});
  expect(out).toMatchObject({ ok: true, latencyMs: 42 });
});

test("resetConfig réécrit les défauts et applique", async () => {
  const { handlers, store, path } = await setup();
  await handlers.saveConfig({ config: { ...JSON.parse(JSON.stringify(store.current())), mode: "off", feedback: "confirmation" } });
  expect(store.current().mode).toBe("off");
  expect(store.current().feedback).toBe("confirmation");
  const out = await handlers.resetConfig({});
  expect(out.ok).toBe(true);
  expect(store.current().mode).toBe("auto");
  expect(store.current().feedback).toBe("information");
  expect(JSON.parse(readFileSync(path, "utf8")).feedback).toBe("information");
  expect(JSON.parse(readFileSync(path, "utf8")).version).toBe(1);
});

test("resetConfig refuse quand providers diffère du runtime", async () => {
  const { handlers, path } = await setup();
  const doc = JSON.parse(readFileSync(path, "utf8"));
  await writeConfigFile(path, { ...doc, providers: ["opencode"] });
  const out = await handlers.resetConfig({});
  expect(out.ok).toBe(false);
  expect(out.errors[0]).toMatch(/restart/i);
  expect(JSON.parse(readFileSync(path, "utf8")).providers).toEqual(["opencode"]);
});

const cascadeEntry = (over: Record<string, unknown> = {}) => ({
  at: "2026-11-29T13:24:31.703Z",
  source: "cascade",
  sessionID: "ses_x",
  gateProbability: 0.9,
  accepted: true,
  wouldEscalate: false,
  escalated: false,
  draftTier: "quick",
  targetTier: "pro",
  gateMs: 200,
  ...over,
});

test("status sans entrées cascade : last null, rate null, recentCount 0", async () => {
  const { handlers } = await setup({ cascadeDecisions: () => [] });
  const out = await handlers.status({});
  expect(out.cascadeStats.mode).toBe("off");
  expect(out.cascadeStats.last).toBeNull();
  expect(out.cascadeStats.rate).toBeNull();
  expect(out.cascadeStats.recentCount).toBe(0);
});

test("status calcule le taux d'escalade virtuel et le dernier verdict", async () => {
  const newest = cascadeEntry({ at: "2026-11-29T14:00:00.000Z", gateProbability: 0.35, accepted: false, wouldEscalate: true });
  const { handlers } = await setup({
    cascadeDecisions: () => [
      newest,
      cascadeEntry({ at: "2026-11-29T13:50:00.000Z" }),
      cascadeEntry({ at: "2026-11-29T13:40:00.000Z" }),
      cascadeEntry({ at: "2026-11-29T13:30:00.000Z", source: "cascade-gate-error", accepted: true, wouldEscalate: false }),
    ],
  });
  const out = await handlers.status({});
  expect(out.cascadeStats.recentCount).toBe(4);
  expect(out.cascadeStats.wouldEscalateCount).toBe(1);
  expect(out.cascadeStats.rate).toBe(0.25);
  expect(out.cascadeStats.last).toMatchObject({ gateProbability: 0.35, accepted: false, wouldEscalate: true, draftTier: "quick", targetTier: "pro", gateMs: 200 });
});

test("status ignore les entrées jev dans cascadeStats mais les garde dans lastDecisions", async () => {
  const jev = { at: "2026-11-29T13:24:31.703Z", tier: "standard", source: "jev", model: "mimo-v2.6-pro" };
  const { handlers } = await setup({
    decisions: () => [jev],
    cascadeDecisions: () => [cascadeEntry(), jev],
  });
  const out = await handlers.status({});
  expect(out.cascadeStats.recentCount).toBe(1);
  expect(out.lastDecisions).toHaveLength(1);
});
