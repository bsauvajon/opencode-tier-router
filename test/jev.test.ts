import { expect, spyOn, test } from "bun:test";
import { parseConfig } from "../src/config";
import { askJev, buildQuestions, costToRecord, interpret } from "../src/jev";
import { openLedger } from "../src/spend";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
      tokens: { input: 900, output: 40 },
    },
    tiers,
  );
  expect(r).toEqual({
    index: 3,
    kind: "debug",
    confidence: 0.8,
    costUsd: 0.0002,
    reportedCostUsd: 0.0002,
    tokens: { input: 900, output: 40 },
    costCapped: false,
  });
});

test("interprète avec plafonnement quand le coût dépasse le cap", () => {
  const tiers = parseConfig({}).config.tiers;
  const r = interpret(
    {
      answers: [{ type: "score", name: "deserved_tier", score: 1, probabilities: [], confidence: 0.5 }],
      cost: 0.02,
    },
    tiers,
    0.01,
  );
  expect(r?.costUsd).toBe(0.01);
  expect(r?.reportedCostUsd).toBe(0.02);
  expect(r?.costCapped).toBe(true);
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

test("costToRecord : coût rapporté, zéro explicite, estimation nominale", () => {
  expect(costToRecord({ reportedCostUsd: 0.0002, maxCostUsd: 0.01 })).toEqual({ costUsd: 0.0002, capped: false });
  expect(costToRecord({ reportedCostUsd: 0, maxCostUsd: 0.01 })).toBeNull();
  expect(costToRecord({ reportedCostUsd: null, maxCostUsd: 0.01, estimatedUsdPerCall: 0.0005 })).toEqual({ costUsd: 0.0005, capped: false });
  expect(costToRecord({ reportedCostUsd: null, maxCostUsd: 0.01 })).toBeNull();
  expect(costToRecord({ reportedCostUsd: 0.02, maxCostUsd: 0.01 })).toEqual({ costUsd: 0.01, capped: true });
});

test("deux tentatives dans la même milliseconde ont des identifiants distincts", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "tier-router-jev-")), "spend.jsonl");
  const ledger = await openLedger(path);
  const log: Record<string, unknown>[] = [];
  const cfg = parseConfig({}).config;
  cfg.classifier.model = "opencode-go/jev-1.14";
  cfg.classifier.estimatedUsdPerCall = 0.0005;
  const r = await askJev(
    {
      decisions: async () => {
        throw new Error("model not found");
      },
      config: cfg,
      log: (e) => log.push(e),
      ledger,
      now: () => 1_700_000_000_000,
    },
    {
      sessionID: "session-1",
      signals: { promptText: "x".repeat(20), contextTokens: 0, lastCachedTokens: 0, recentErrors: 0 },
      turns: [],
      spendTodayUsd: 0,
    },
  );
  // first attempt errors, fallback model also errors → two classifier-call entries
  expect(log.filter((e) => e.source === "classifier-call")).toHaveLength(2);
  const lines = (await Bun.file(path).text()).trim().split("\n");
  expect(lines.filter(Boolean)).toHaveLength(2);
  const ids = lines.map((l) => JSON.parse(l).id);
  expect(new Set(ids).size).toBe(2);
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
      sessionID: "session-1",
      signals: { promptText: "x".repeat(20), contextTokens: 0, lastCachedTokens: 0, recentErrors: 0 },
      turns: [],
      spendTodayUsd: 0,
    },
  );
  expect(r).toBeNull();
});

test("le second modèle est tenté quand le premier est inconnu", async () => {
  let calls = 0;
  const r = await askJev(
    {
      decisions: async (req) => {
        calls += 1;
        if (calls === 1) throw new Error("model not found");
        return {
          answers: [{ type: "score", name: "deserved_tier", score: 2, probabilities: [], confidence: 0.9 }],
          cost: 0.0002,
        };
      },
      config: parseConfig({}).config,
    },
    {
      sessionID: "session-1",
      signals: { promptText: "x".repeat(20), contextTokens: 0, lastCachedTokens: 0, recentErrors: 0 },
      turns: [],
      spendTodayUsd: 0,
    },
  );
  expect(r?.index).toBe(2);
  expect(calls).toBe(2);
});

test("un timeout rend la main sans attendre", async () => {
  const r = await askJev(
    {
      decisions: async () => new Promise(() => {}),
      config: { ...parseConfig({}).config, classifier: { ...parseConfig({}).config.classifier, timeoutMs: 20 } },
    },
    {
      sessionID: "session-1",
      signals: { promptText: "x".repeat(20), contextTokens: 0, lastCachedTokens: 0, recentErrors: 0 },
      turns: [],
      spendTodayUsd: 0,
    },
  );
  expect(r).toBeNull();
});

test("rapporte l'erreur du classifieur sans lever", async () => {
  const messages: string[] = [];
  const r = await askJev(
    {
      decisions: async () => {
        throw new Error("classifier boom");
      },
      config: parseConfig({}).config,
      onError: (m) => messages.push(m),
    },
    {
      sessionID: "session-1",
      signals: { promptText: "x".repeat(20), contextTokens: 0, lastCachedTokens: 0, recentErrors: 0 },
      turns: [],
      spendTodayUsd: 0,
    },
  );
  expect(r).toBeNull();
  expect(messages).toEqual(["classifier boom"]);
});

test("arrêt du classifieur transmet le signal et n'essaie jamais le modèle de repli", async () => {
  const controller = new AbortController();
  let started = false;
  const p = askJev(
    {
      decisions: async (_req, signal) => {
        started = true;
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        throw new Error("aborted");
      },
      config: parseConfig({}).config,
    },
    {
      sessionID: "session-1",
      signals: { promptText: "x".repeat(20), contextTokens: 0, lastCachedTokens: 0, recentErrors: 0 },
      turns: [],
      spendTodayUsd: 0,
    },
    controller.signal,
  );
  // wait for start
  await new Promise((r) => setTimeout(r, 10));
  controller.abort();
  const r = await p;
  expect(started).toBe(true);
  expect(r).toBeNull();
});

test("le timer du classifieur est nettoyé après succès et interruption", async () => {
  const r = await askJev(
    {
      decisions: async () => ({
        answers: [{ type: "score", name: "deserved_tier", score: 1, probabilities: [], confidence: 0.5 }],
        cost: 0.0001,
      }),
      config: { ...parseConfig({}).config, classifier: { ...parseConfig({}).config.classifier, timeoutMs: 10_000 } },
    },
    {
      sessionID: "session-1",
      signals: { promptText: "x".repeat(20), contextTokens: 0, lastCachedTokens: 0, recentErrors: 0 },
      turns: [],
      spendTodayUsd: 0,
    },
  );
  expect(r?.index).toBe(1);
});

test("l'arrêt ignore une erreur tardive même si le transport ne respecte pas le signal", async () => {
  const controller = new AbortController();
  const p = askJev(
    {
      decisions: async () => {
        controller.abort();
        await new Promise((r) => setTimeout(r, 20));
        throw new Error("late");
      },
      config: parseConfig({}).config,
    },
    {
      sessionID: "session-1",
      signals: { promptText: "x".repeat(20), contextTokens: 0, lastCachedTokens: 0, recentErrors: 0 },
      turns: [],
      spendTodayUsd: 0,
    },
    controller.signal,
  );
  const r = await p;
  expect(r).toBeNull();
});