import { expect, test } from "bun:test";
import { classifyHeuristically } from "../src/heuristic";

test("une demande courte de renommage reste au palier 0", () => {
  const r = classifyHeuristically(
    { promptText: "renomme foo en bar", contextTokens: 8_000, lastCachedTokens: 0, recentErrors: 0 },
    6,
  );
  expect(r.index).toBe(0);
  expect(r.kind).toBe("refactor");
});

test("un plantage de test pousse au palier médian", () => {
  const r = classifyHeuristically(
    {
      promptText: "le test vitest échoue avec une race condition dans le scheduler",
      contextTokens: 60_000,
      lastCachedTokens: 0,
      recentErrors: 2,
    },
    6,
  );
  expect(r.index).toBeGreaterThanOrEqual(2);
  expect(r.kind).toBe("debug");
});

test("une demande d'architecture atteint le haut de l'échelle", () => {
  const r = classifyHeuristically(
    {
      promptText: "conçois l'architecture du cache distribué et le plan de migration",
      contextTokens: 120_000,
      lastCachedTokens: 0,
      recentErrors: 0,
    },
    6,
  );
  expect(r.index).toBeGreaterThanOrEqual(4);
  expect(r.kind).toBe("plan");
});

test("le résultat est toujours dans les bornes", () => {
  for (const n of [2, 6, 9]) {
    const r = classifyHeuristically(
      { promptText: "x".repeat(100_000), contextTokens: 10, lastCachedTokens: 0, recentErrors: 9 },
      n,
    );
    expect(r.index).toBeGreaterThanOrEqual(0);
    expect(r.index).toBeLessThan(n);
  }
});
