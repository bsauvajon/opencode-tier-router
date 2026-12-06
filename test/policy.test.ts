import { expect, test } from "bun:test";
import { parseConfig } from "../src/config";
import { decide } from "../src/policy";
import type { TierInfo } from "../src/types";

const tiers = (): TierInfo[] => [
  {
    index: 0,
    tier: { name: "quick", model: "glm-5.3-flash", variant: "low" },
    price: { input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite: 0 },
    context: 1_000_000,
    output: 131_072,
  },
  {
    index: 1,
    tier: { name: "pro", model: "qwen4-max", variant: "high" },
    price: { input: 1.5, output: 4.5, cacheRead: 0.075, cacheWrite: 1.875 },
    context: 1_000_000,
    output: 262_144,
  },
  {
    index: 2,
    tier: { name: "max", model: "gemini-4-argon", variant: "high" },
    price: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 },
    context: 1_000_000,
    output: 65_536,
  },
];

const base = () => ({
  config: parseConfig({}).config,
  tiers: tiers(),
  state: { index: 0, model: "glm-5.3-flash", variant: "low", turn: 0 },
  spend: { todayUsd: 0, monthUsd: 0 },
  signals: { promptText: "implémente le endpoint", contextTokens: 10_000, lastCachedTokens: 0, recentErrors: 0 },
  isNewTurn: true,
  outputTokens: 4_000,
});

test("monte immédiatement vers le palier décidé", () => {
  const d = decide({ ...base(), decision: { index: 2, kind: "implement", confidence: 0.8 } });
  expect(d).toEqual({ index: 2, reason: "jev", source: "jev", proposed: 2, taskKind: "implement" });
});

test("ne descend pas dans le même tour", () => {
  const d = decide({
    ...base(),
    state: { index: 2, model: "gemini-4-argon", variant: "high", turn: 0 },
    isNewTurn: false,
    decision: { index: 0, kind: "chat", confidence: 0.9 },
  });
  expect(d.index).toBe(2);
  expect(d.source).toBe("sticky");
});

test("refuse un palier dont la sortie max est insuffisante", () => {
  const d = decide({ ...base(), outputTokens: 100_000, decision: { index: 2, kind: "implement", confidence: 0.9 } });
  expect(d.index).toBe(0);
  expect(d.source).toBe("capacity");
});

test("garde le modèle courant quand aucun palier ne couvre", () => {
  const d = decide({
    ...base(),
    state: { index: 1, model: "qwen4-max", variant: "high", turn: 0 },
    outputTokens: 10_000_000,
    decision: { index: 2, kind: "implement", confidence: 0.9 },
  });
  expect(d.index).toBe(1);
  expect(d.source).toBe("capacity");
});

test("le plancher hardRatio impose le palier le moins cher", () => {
  const cfg = { ...parseConfig({}).config, budget: { dailyUsd: 1, softRatio: 0.7, hardRatio: 0.9 } };
  const d = decide({
    ...base(),
    config: cfg,
    spend: { todayUsd: 0.95, monthUsd: 0 },
    decision: { index: 2, kind: "implement", confidence: 0.9 },
  });
  expect(d.index).toBe(0);
  expect(d.source).toBe("budget");
});

test("sous softRatio, refuse un palier dont l'appel estimé dépasse la marge", () => {
  const cfg = { ...parseConfig({}).config, budget: { dailyUsd: 1, softRatio: 0.7, hardRatio: 0.9 } };
  const d = decide({
    ...base(),
    config: cfg,
    spend: { todayUsd: 0.69, monthUsd: 0 },
    decision: { index: 2, kind: "implement", confidence: 0.9 },
    signals: { ...base().signals, contextTokens: 200_000 },
  });
  expect(d.index).toBeLessThan(2);
});

test("un cache chaud bloque un changement pour un seul cran", () => {
  const d = decide({
    ...base(),
    state: { index: 1, model: "qwen4-max", variant: "high", turn: 0 },
    signals: { ...base().signals, lastCachedTokens: 80_000 },
    isNewTurn: true,
    decision: { index: 2, kind: "debug", confidence: 0.9 },
  });
  expect(d.index).toBe(1);
  expect(d.source).toBe("cache");
});

test("confiance faible : garde l'état courant", () => {
  const d = decide({
    ...base(),
    state: { index: 1, model: "qwen4-max", variant: "high", turn: 0 },
    decision: { index: 0, kind: "chat", confidence: 0.2 },
  });
  expect(d.index).toBe(1);
  expect(d.source).toBe("sticky");
});

test("un forçage prime sur Jev mais pas sur le plancher budget", () => {
  const forced = { index: 0, model: "glm-5.3-flash", variant: "low", turn: 0, forcedTier: "max" };
  expect(decide({ ...base(), state: forced, decision: null }).index).toBe(2);
  const cfg = { ...parseConfig({}).config, budget: { dailyUsd: 1, softRatio: 0.7, hardRatio: 0.9 } };
  expect(
    decide({ ...base(), config: cfg, state: forced, decision: null, spend: { todayUsd: 0.95, monthUsd: 0 } })
      .index,
  ).toBe(0);
});

test("decision null retombe sur l'état courant, jamais sur un index hors bornes", () => {
  const d = decide({ ...base(), state: { index: 99, model: "x", variant: null, turn: 0 }, decision: null });
  expect(d.index).toBeGreaterThanOrEqual(0);
  expect(d.index).toBeLessThan(base().tiers.length);
});

test("un kindMinimumTier inconnu de la table est ignoré", () => {
  const d = decide({ ...base(), decision: { index: 1, kind: "plan", confidence: 0.9 } });
  expect(d.index).toBe(1);
});

test("une montée due au plancher de kind n'est pas étiquetée budget", () => {
  const cfg = { ...parseConfig({}).config, budget: { dailyUsd: 5, softRatio: 0.7, hardRatio: 0.9 } };
  const d = decide({
    ...base(),
    config: cfg,
    spend: { todayUsd: 1.02, monthUsd: 1.02 },
    decision: { index: 0, kind: "plan", confidence: 0.9 },
  });
  expect(d.index).toBe(1);
  expect(d.source).toBe("jev");
});

test("le budget reste étiqueté budget quand il abaisse un palier monté par le plancher de kind", () => {
  const cfg = { ...parseConfig({}).config, budget: { dailyUsd: 1, softRatio: 0.7, hardRatio: 0.9 } };
  const d = decide({
    ...base(),
    config: cfg,
    spend: { todayUsd: 0.69, monthUsd: 0 },
    decision: { index: 0, kind: "plan", confidence: 0.9 },
    signals: { ...base().signals, contextTokens: 200_000 },
  });
  expect(d.index).toBe(0);
  expect(d.source).toBe("budget");
});

test("estime le coût d'un pas depuis les tokens et le prix du modèle", async () => {
  const { estimateStepCost } = await import("../src/policy");
  const price = { input: 1.5, output: 4.5, cacheRead: 0.075, cacheWrite: 1.875 };
  const cost = estimateStepCost({ input: 1_000, output: 2_000, cacheRead: 10_000, cacheWrite: 4_000 }, price);
  expect(cost).toBeCloseTo((1_000 * 1.5 + 2_000 * 4.5 + 10_000 * 0.075 + 4_000 * 1.875) / 1_000_000);
});

test("le coût d'un pas compte les tokens de raisonnement au prix de sortie", async () => {
  const { estimateStepCost } = await import("../src/policy");
  const price = { input: 1.5, output: 4.5, cacheRead: 0.075, cacheWrite: 1.875 };
  const cost = estimateStepCost({ output: 1_000, reasoning: 2_000 }, price);
  expect(cost).toBeCloseTo((3_000 * 4.5) / 1_000_000);
});

test("une surcharge usd par palier remplace le prix du catalogue absent", async () => {
  const { toTierInfos } = await import("../src/policy");
  const infos = toTierInfos(
    [{ name: "a", model: "m", variant: null, usd: { input: 1, output: 2, cacheRead: 0.1 } }],
    new Map(),
  );
  expect(infos).toHaveLength(1);
  expect(infos[0].price.input).toBe(1);
});

test("l'estimation d'un appel facture la part en cache au prix cache read", async () => {
  const { estimateNextCallUsd } = await import("../src/policy");
  const price = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 };
  expect(estimateNextCallUsd(price, 660_000, 650_000, 1_000)).toBeCloseTo(
    (650_000 * 0.2 + 10_000 * 4 + 1_000 * 20) / 1_000_000,
  );
});

test("un gros contexte déjà en cache ne déclenche pas le budget", () => {
  const cfg = { ...parseConfig({}).config, budget: { dailyUsd: 5, monthlyUsd: 100, softRatio: 0.7, hardRatio: 0.9 } };
  const d = decide({
    ...base(),
    config: cfg,
    spend: { todayUsd: 0.5, monthUsd: 0.5 },
    decision: { index: 5, kind: "implement", confidence: 0.9 },
    signals: { ...base().signals, contextTokens: 660_000, lastCachedTokens: 650_000 },
  });
  expect(d.source).not.toBe("budget");
});
