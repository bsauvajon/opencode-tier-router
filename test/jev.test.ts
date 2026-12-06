import { expect, spyOn, test } from "bun:test";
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
  expect(r).toEqual({
    index: 3,
    kind: "debug",
    confidence: 0.8,
    costUsd: 0.0002,
    reportedCostUsd: 0.0002,
    tokens: null,
    costCapped: false,
  });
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
      sessionID: "session-1", signals: { promptText: "x".repeat(20), contextTokens: 0, lastCachedTokens: 0, recentErrors: 0 },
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
        if (input.model.id === "jev-1.14") throw new Error("model not found");
        return {
          answers: [{ type: "score", name: "deserved_tier", score: 2, probabilities: [], confidence: 0.7 }],
        };
      },
      config: parseConfig({}).config,
    },
    {
      sessionID: "session-1", signals: { promptText: "implémente le endpoint", contextTokens: 0, lastCachedTokens: 0, recentErrors: 0 },
      turns: ["implémente le endpoint"],
      spendTodayUsd: 0,
    },
  );
  expect(seen).toEqual(["jev-1.14", "jev-1.13"]);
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
      sessionID: "session-1", signals: { promptText: "implémente le endpoint", contextTokens: 0, lastCachedTokens: 0, recentErrors: 0 },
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
        throw new Error("ModelNotFound: jev-1.14");
      },
      config: parseConfig({}).config,
      onError: (message) => seen.push(message),
    },
    {
      sessionID: "session-1", signals: { promptText: "implémente le endpoint", contextTokens: 0, lastCachedTokens: 0, recentErrors: 0 },
      turns: [],
      spendTodayUsd: 0,
    },
  );
  expect(r).toBeNull();
  expect(seen.length).toBe(2);
  expect(seen[0]).toContain("jev-1.14");
});

test("arrêt du classifieur transmet le signal et n'essaie jamais le modèle de repli", async () => {
  const controller = new AbortController();
  let calls = 0;
  let received: AbortSignal | undefined;
  const operation = (askJev as any)(
    { config: parseConfig({}).config, decisions: async (_input: unknown, signal: AbortSignal) => {
      calls++;
      received = signal;
      controller.abort();
      throw new Error("model not found");
    } },
    { sessionID: "session-1", signals: { promptText: "implémente le endpoint", contextTokens: 0, lastCachedTokens: 0, recentErrors: 0 }, turns: [], spendTodayUsd: 0 },
    controller.signal,
  );
  await operation;
  expect(calls).toBe(1);
  expect(received).toBe(controller.signal);
});

test("arrêt immédiat avant exécution ne lance aucune décision", async () => {
  const controller = new AbortController();
  let calls = 0;
  const operation = askJev({
    config: parseConfig({}).config,
    decisions: async () => { calls++; return { answers: [] }; },
  }, {
    sessionID: "session-1", signals: { promptText: "implémente le endpoint", contextTokens: 0, lastCachedTokens: 0, recentErrors: 0 },
    turns: [], spendTodayUsd: 0,
  }, controller.signal);
  controller.abort();
  await operation;
  expect(calls).toBe(0);
});

test("le timer du classifieur est nettoyé après succès et interruption", async () => {
  const clear = spyOn(globalThis, "clearTimeout");
  try {
    const config = parseConfig({}).config;
    const input = { sessionID: "session-1", signals: { promptText: "implémente le endpoint", contextTokens: 0, lastCachedTokens: 0, recentErrors: 0 }, turns: [], spendTodayUsd: 0 };
    const success = await askJev({ config, decisions: async () => ({ answers: [{ type: "score", name: "deserved_tier", score: 2 }] }) }, input);
    expect(success?.index).toBe(2);
    expect(clear).toHaveBeenCalledTimes(1);

    const controller = new AbortController();
    let started!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const operation = askJev({ config, decisions: () => { started(); return new Promise(() => {}); } }, input, controller.signal);
    await ready;
    controller.abort();
    expect(await operation).toBeNull();
    expect(clear).toHaveBeenCalledTimes(2);
  } finally {
    clear.mockRestore();
  }
});

test("l'arrêt ignore une erreur tardive même si le transport ne respecte pas le signal", async () => {
  const controller = new AbortController();
  const errors: string[] = [];
  let calls = 0;
  let started!: () => void;
  let fail!: (error: Error) => void;
  const ready = new Promise<void>((resolve) => { started = resolve; });
  const operation = askJev({
    config: parseConfig({}).config,
    decisions: () => { calls++; started(); return new Promise((_resolve, reject) => { fail = reject; }); },
    onError: (message) => errors.push(message),
  }, {
    sessionID: "session-1", signals: { promptText: "implémente le endpoint", contextTokens: 0, lastCachedTokens: 0, recentErrors: 0 },
    turns: [], spendTodayUsd: 0,
  }, controller.signal);
  await ready;
  controller.abort();
  expect(await operation).toBeNull();
  fail(new Error("model not found"));
  await Promise.resolve();
  expect(calls).toBe(1);
  expect(errors).toEqual([]);
});
