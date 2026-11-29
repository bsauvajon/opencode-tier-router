import { expect, test } from "bun:test";
import { parseConfig } from "../src/config";
import { askJev, buildQuestions, interpret } from "../src/jev";

test("les niveaux de deserved_tier sont les noms de paliers", () => {
  const q = buildQuestions(parseConfig({}).config.tiers).find((x) => x.name === "deserved_tier");
  expect(q?.levels?.map((l: any) => l.label)).toEqual([
    "quick",
    "light",
    "standard",
    "pro",
    "strong",
    "max",
  ]);
});

test("interprète un score 3.4 comme l'index 3", () => {
  const tiers = parseConfig({}).config.tiers;
  const r = interpret(
    {
      answers: [
        { type: "choice", name: "task_kind", choice: "debug", probabilities: [], confidence: 0.9 },
        { type: "score", name: "deserved_tier", score: 3.4, probabilities: [], confidence: 0.8 },
      ],
      cost: 0.0002,
    },
    tiers,
  );
  expect(r).toEqual({ index: 3, kind: "debug", confidence: 0.8, costUsd: 0.0002 });
});

test("score hors bornes est ramené dans l'échelle", () => {
  const tiers = parseConfig({}).config.tiers;
  expect(
    interpret(
      { answers: [{ type: "score", name: "deserved_tier", score: 99, probabilities: [], confidence: 0.5 }] },
      tiers,
    )?.index,
  ).toBe(5);
});

test("une réponse inexploitable donne null", () => {
  expect(
    interpret({ answers: [{ type: "error", name: "deserved_tier" }] }, parseConfig({}).config.tiers),
  ).toBeNull();
});

test("une erreur de transport donne null sans lever", async () => {
  const r = await askJev(
    {
      decisions: async () => {
        throw new Error("timeout");
      },
      config: parseConfig({}).config,
    },
    {
      signals: { promptText: "x".repeat(20), contextTokens: 0, lastCachedTokens: 0, recentErrors: 0 },
      turns: [],
      spendTodayUsd: 0,
    },
  );
  expect(r).toBeNull();
});

test("le second modèle est tenté quand le premier est inconnu", async () => {
  const seen: string[] = [];
  const r = await askJev(
    {
      decisions: async (input: any) => {
        seen.push(input.model.id);
        if (input.model.id === "jev-1.13-free") throw new Error("model not found");
        return {
          answers: [{ type: "score", name: "deserved_tier", score: 2, probabilities: [], confidence: 0.7 }],
        };
      },
      config: parseConfig({}).config,
    },
    {
      signals: { promptText: "implémente le endpoint", contextTokens: 0, lastCachedTokens: 0, recentErrors: 0 },
      turns: ["implémente le endpoint"],
      spendTodayUsd: 0,
    },
  );
  expect(seen).toEqual(["jev-1.13-free", "jev-1.13"]);
  expect(r?.index).toBe(2);
});

test("un timeout rend la main sans attendre", async () => {
  const started = Date.now();
  const r = await askJev(
    {
      decisions: () => new Promise((resolve) => setTimeout(() => resolve({ answers: [] }), 5_000)),
      config: { ...parseConfig({}).config, classifier: { ...parseConfig({}).config.classifier, timeoutMs: 20 } },
    },
    {
      signals: { promptText: "implémente le endpoint", contextTokens: 0, lastCachedTokens: 0, recentErrors: 0 },
      turns: [],
      spendTodayUsd: 0,
    },
  );
  expect(r).toBeNull();
  expect(Date.now() - started).toBeLessThan(2_000);
});

test("rapporte l'erreur du classifieur sans lever", async () => {
  const seen: string[] = [];
  const r = await askJev(
    {
      decisions: async () => {
        throw new Error("ModelNotFound: jev-1.13-free");
      },
      config: parseConfig({}).config,
      onError: (message) => seen.push(message),
    },
    {
      signals: { promptText: "implémente le endpoint", contextTokens: 0, lastCachedTokens: 0, recentErrors: 0 },
      turns: [],
      spendTodayUsd: 0,
    },
  );
  expect(r).toBeNull();
  expect(seen.length).toBe(2);
  expect(seen[0]).toContain("jev-1.13-free");
});
