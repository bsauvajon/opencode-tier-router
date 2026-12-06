import { expect, test } from "bun:test";
import { parseConfig, parseConfigObject, validateTiers } from "../src/config";

test("applique la table par défaut à 6 paliers", () => {
  const { config } = parseConfig({});
  expect(config.tiers.map((t) => t.name)).toEqual([
    "quick",
    "light",
    "standard",
    "pro",
    "strong",
    "max",
  ]);
  expect(config.tiers[2]).toEqual({ name: "standard", model: "deepseek-v4.1-flash", variant: "high" });
  expect(config.tiers[0]).toEqual({ name: "quick", model: "beam-contributor", variant: "low" });
  expect(config.tiers[5]).toEqual({ name: "max", model: "kimi-k3.1-pro", variant: "max" });
  expect(config.tiers[4]).toEqual({ name: "strong", model: "qwen4-max", variant: "high" });
  expect(config.kindMinimumTier).toEqual({
    plan: "pro",
    review: "pro",
    debug: "standard",
    implement: "standard",
    refactor: "pro",
    explain: "standard",
    chat: "quick",
  });
  expect(config.fallbackTier).toBe("standard");
});

test("écarte un palier dont le modèle ou le variant est inconnu (défaut)", () => {
  const catalog = new Map([
    ["beam-contributor", { variants: ["low", "high", "xhigh"] }],
    ["hy4-flash", { variants: ["none", "high"] }],
    ["deepseek-v4.1-flash", { variants: ["low", "high", "max"] }],
    ["minimax-m4", { variants: ["low", "high", "xhigh"] }],
    ["kimi-k3.1-pro", { variants: ["low", "high", "max"] }],
  ]);
  const { tiers, warnings } = validateTiers(parseConfig({}).config.tiers, catalog, false);
  expect(tiers.map((t) => t.name)).toEqual(["quick", "light", "standard", "pro", "max"]);
  expect(warnings.some((w) => w.includes("strong"))).toBe(true);
});

test("refuse une table explicite invalide", () => {
  expect(() =>
    validateTiers([{ name: "x", model: "nope", variant: null }], new Map(), true),
  ).toThrow(/nope/);
});

test("refuse variant null si le modèle expose des efforts", () => {
  const catalog = new Map([["qwen4-max", { variants: ["low", "high", "xhigh"] }]]);
  expect(() =>
    validateTiers([{ name: "x", model: "qwen4-max", variant: null }], catalog, true),
  ).toThrow(/variant/);
});

test("refuse moins de 2 paliers valides", () => {
  expect(() =>
    validateTiers(
      [{ name: "x", model: "glm-5.3-flash", variant: "low" }],
      new Map([["glm-5.3-flash", { variants: ["low"] }]]),
      false,
    ),
  ).toThrow(/2 paliers/);
});

test("rejette un mode inconnu", () => {
  expect(() => parseConfig({ mode: "sometimes" })).toThrow(/mode/);
});

test("feedback utilise information par défaut et reste indépendant du mode", () => {
  expect(parseConfigObject({}).feedback).toBe("information");
  for (const mode of ["auto", "shadow", "off"]) {
    expect(parseConfigObject({ mode, feedback: "confirmation" })).toMatchObject({ mode, feedback: "confirmation" });
    expect(parseConfigObject({ mode, feedback: "information" })).toMatchObject({ mode, feedback: "information" });
  }
});

test("rejette un feedback invalide", () => {
  for (const feedback of ["invalid", null, false, 1]) {
    expect(() => parseConfigObject({ feedback })).toThrow(/feedback/);
  }
});

test("accepte une surcharge usd par palier", () => {
  const { config } = parseConfig({
    tiers: [
      { name: "a", model: "m", variant: null, usd: { input: 1, output: 2, cacheRead: 0.1 } },
      { name: "b", model: "n", variant: null, usd: { input: 3, output: 4 } },
    ],
  });
  expect(config.tiers[0].usd).toEqual({ input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 });
  expect(config.tiers[1].usd).toEqual({ input: 3, output: 4, cacheRead: 0, cacheWrite: 0 });
});

test("les constantes ne viennent jamais du fichier", () => {
  const config = parseConfigObject({
    aliasID: "proxy",
    sourceModelID: "kimi-k3.1-pro",
    decisionsLogPath: "/tmp/elsewhere.jsonl",
    ledgerPath: "/tmp/ledger.jsonl",
  });
  expect(config.aliasID).toBe("auto");
  expect(config.sourceModelID).toBe("beam-contributor");
  expect(config.decisionsLogPath).toContain("tier-router/decisions.jsonl");
  expect(config.ledgerPath).toContain("tier-router/spend.jsonl");
});
