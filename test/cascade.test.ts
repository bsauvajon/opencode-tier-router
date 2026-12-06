import { expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { checkTiers } from "../src/catalog";
import {
  askGate,
  createCascade,
  parseChatSse,
  pickEscalationTier,
  rewriteRequest,
  type CascadeDeps,
  type CascadeHttpEvent,
} from "../src/cascade";
import { parseConfig } from "../src/config";
import { defaultsJson, documentOf } from "../src/configstore";
import { toTierInfos } from "../src/policy";
import type { Price, RouterConfig, TierInfo } from "../src/types";
import { TEST_TIERS } from "./helpers";

const PRICES: Record<string, Price> = {
  "glm-5.3-flash": { input: 0.15, output: 0.5, cacheRead: 0.015, cacheWrite: 0 },
  "deepseek-v4.1-flash": { input: 0.15, output: 0.6, cacheRead: 0.015, cacheWrite: 0 },
  "mimo-v2.6-pro": { input: 0.435, output: 0.87, cacheRead: 0.0435, cacheWrite: 0 },
  "qwen4-max": { input: 1.5, output: 4.5, cacheRead: 0.15, cacheWrite: 0 },
  "kimi-k3.1-pro": { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 0 },
  "gemini-4-argon": { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 0 },
};

const tierInfos = (): TierInfo[] =>
  toTierInfos(
    TEST_TIERS,
    new Map(Object.entries(PRICES).map(([id, price]) => [id, { price, context: 1_000_000, output: 100_000 }])),
  );

const sse = (options: { text?: string; tools?: boolean; finish?: string; usage?: Record<string, unknown>; model?: string } = {}) => {
  const chunks: any[] = [];
  if (options.model) chunks.push({ model: options.model, choices: [] });
  chunks.push({
    choices: [
      {
        delta: {
          content: options.text ?? "une réponse complète",
          ...(options.tools ? { tool_calls: [{ id: "1", type: "function" }] } : {}),
        },
        finish_reason: options.finish ?? "stop",
      },
    ],
  });
  chunks.push({
    choices: [],
    usage: {
      prompt_tokens: 100,
      completion_tokens: 20,
      completion_tokens_details: { reasoning_tokens: 5 },
      prompt_tokens_details: { cached_tokens: 10 },
      ...options.usage,
    },
  });
  return chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
};

interface FakeOptions {
  mode?: "off" | "shadow" | "auto";
  probability?: number | null;
  targetTier?: string;
  gateThreshold?: number;
  fetchImpl?: typeof fetch;
  draftIndex?: number;
  gateDelayMs?: number;
  budget?: { dailyUsd?: number; monthlyUsd?: number; softRatio?: number };
  spend?: { todayUsd: number; monthUsd: number };
}

function fake(options: FakeOptions = {}) {
  const base = parseConfig({
    tiers: TEST_TIERS,
    budget: options.budget,
    cascade: {
      mode: options.mode ?? "auto",
      targetTier: options.targetTier ?? "pro",
      gateThreshold: options.gateThreshold ?? 0.5,
      gateTimeoutMs: 50,
      fetchTimeoutMs: 100,
    },
  }).config;
  const config = () => {
    const current = { ...base, cascade: { ...base.cascade } };
    if (options.budget) current.budget = { ...current.budget, ...options.budget };
    return current as RouterConfig;
  };
  const records: Array<{ id: string; costUsd: number }> = [];
  const logs: Record<string, unknown>[] = [];
  const decisionsInput: any[] = [];
  let gateCalls = 0;
  let fetchCalls = 0;
  const deps: CascadeDeps = {
    config,
    tiers: tierInfos,
    ledger: {
      record: (entry) => records.push({ id: entry.id, costUsd: entry.costUsd }),
      snapshot: () => options.spend ?? { todayUsd: 0, monthUsd: 0 },
      daily: () => [],
    },
    log: (entry) => logs.push(entry),
    spend: () => options.spend ?? { todayUsd: 0, monthUsd: 0 },
    decisions: async (input) => {
      gateCalls += 1;
      decisionsInput.push(input);
      if (options.gateDelayMs) await new Promise((resolve) => setTimeout(resolve, options.gateDelayMs));
      if (options.probability === null) throw new Error("jev down");
      return {
        answers: [{ type: "predicate", name: "sufficient", probability: options.probability ?? 0.9 }],
        cost: 0.0001,
      };
    },
    now: () => 1_700_000_000_000,
    isAutoSession: () => true,
    lastUserPrompt: async () => "implémente le endpoint",
    fetchFn: (async (input: any, init: any) => {
      fetchCalls += 1;
      if (options.fetchImpl) return options.fetchImpl(input, init);
      return new Response(sse({ text: "réponse forte", model: "qwen4-max" }), { status: 200 });
    }) as typeof fetch,
  };
  const event = (body: string, kind = "primary"): CascadeHttpEvent => ({
    sessionID: "session-1",
    agent: "build",
    kind,
    model: {
      providerID: "opencode-go",
      id: (tierInfos()[options.draftIndex ?? 0]?.tier.model ?? "glm-5.3-flash"),
    },
    request: new Request("https://opencode.ai/inference/go/openai/v1/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer secret", "content-length": "999" },
      body: JSON.stringify({ model: "glm-5.3-flash", reasoning_effort: "low", messages: [] }),
    }),
    response: new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
  });
  return { deps, event, records, logs, decisionsInput, get gateCalls() { return gateCalls; }, get fetchCalls() { return fetchCalls; } };
}

test("parseChatSse extrait texte, usage et finish_reason", () => {
  const parsed = parseChatSse(sse({ text: "bonjour", model: "qwen4-max" }));
  expect(parsed.text).toBe("bonjour");
  expect(parsed.isTextFinal).toBe(true);
  expect(parsed.model).toBe("qwen4-max");
  expect(parsed.usage).toEqual({ input: 90, output: 20, reasoning: 5, cacheRead: 10, cacheWrite: 0 });
});

test("normalise les tokens en cache : input = prompt_tokens - cached_tokens", () => {
  const parsed = parseChatSse(
    sse({ usage: { prompt_tokens: 135_000, prompt_tokens_details: { cached_tokens: 133_072 } } }),
  );
  expect(parsed.usage.input).toBe(1_928);
  expect(parsed.usage.cacheRead).toBe(133_072);
  expect(parsed.promptTokens).toBe(135_000);
  expect(parsed.cachedTokens).toBe(133_072);
});

test("cached_tokens supérieur à prompt_tokens ne donne jamais un input négatif", () => {
  const parsed = parseChatSse(
    sse({ usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 500 } } }),
  );
  expect(parsed.usage.input).toBe(0);
  expect(parsed.usage.cacheRead).toBe(500);
});

test("sans cached_tokens, input reste prompt_tokens", () => {
  const parsed = parseChatSse(sse({ usage: { prompt_tokens: 100, prompt_tokens_details: {} } }));
  expect(parsed.usage.input).toBe(100);
  expect(parsed.cachedTokens).toBe(0);
});

test("parseChatSse marque les tool calls comme non éligibles", () => {
  const parsed = parseChatSse(sse({ tools: true }));
  expect(parsed.hasToolCalls).toBe(true);
  expect(parsed.isTextFinal).toBe(false);
});

test("rewriteRequest swap model et variant, supprime le champ variant null", () => {
  const target = tierInfos()[3].tier;
  const rewritten = JSON.parse(rewriteRequest(JSON.stringify({ model: "old", reasoning_effort: "low", messages: [] }), target));
  expect(rewritten.model).toBe("qwen4-max");
  expect(rewritten.reasoning_effort).toBe("high");
  expect(rewritten.messages).toEqual([]);
  const noVariant = JSON.parse(rewriteRequest(JSON.stringify({ model: "old", reasoning_effort: "low" }), { ...target, variant: null }));
  expect("reasoning_effort" in noVariant).toBe(false);
});

test("pickEscalationTier refuse une cible plus basse ou hors capacité", () => {
  const tiers = tierInfos();
  expect(pickEscalationTier(tiers, 3, "pro", 1_000, 100)).toBeNull();
  expect(pickEscalationTier(tiers, 0, "pro", 2_000_000, 100)).toBeNull();
  expect(pickEscalationTier(tiers, 0, "pro", 1_000, 100)?.tier.name).toBe("pro");
});

test("askGate seuille la probability et captura le coût", async () => {
  const f = fake({ probability: 0.9 });
  const verdict = await askGate(f.deps, { sessionID: "session-1", task: "tâche", draft: "draft" });
  expect(verdict?.probability).toBe(0.9);
  expect(verdict?.costUsd).toBe(0.0001);
  expect(f.decisionsInput[0].questions[0].name).toBe("sufficient");
  expect(f.decisionsInput[0].input.map((part: any) => part.text)).toEqual(["tâche", "draft"]);
});

test("au-dessus du seuil souple, ni gate ni escalade", async () => {
  const f = fake({ budget: { dailyUsd: 5, softRatio: 0.7 }, spend: { todayUsd: 3.5, monthUsd: 3.5 }, probability: 0.1 });
  const event = f.event(sse());
  await createCascade(f.deps).onHttpResponse(event);
  expect(f.gateCalls).toBe(0);
  expect(f.fetchCalls).toBe(0);
  expect(f.logs[0].source).toBe("cascade-budget");
  expect(f.logs[0].skipped).toBe(true);
  expect(f.records).toEqual([]);
});

test("sous le seuil souple, le gate et l'escalade restent actifs", async () => {
  const f = fake({ budget: { dailyUsd: 5, softRatio: 0.7 }, spend: { todayUsd: 3.49, monthUsd: 3.49 }, probability: 0.1 });
  await createCascade(f.deps).onHttpResponse(f.event(sse()));
  expect(f.gateCalls).toBe(1);
  expect(f.fetchCalls).toBe(1);
});

test("un budget mensuel seul arrête aussi la cascade", async () => {
  const f = fake({ budget: { monthlyUsd: 100, softRatio: 0.7 }, spend: { todayUsd: 0, monthUsd: 70 } });
  await createCascade(f.deps).onHttpResponse(f.event(sse()));
  expect(f.gateCalls).toBe(0);
  expect(f.logs[0].source).toBe("cascade-budget");
});

test("sans budget, la cascade n'est jamais arrêtée", async () => {
  const f = fake({ spend: { todayUsd: 999, monthUsd: 999 }, probability: 0.1 });
  await createCascade(f.deps).onHttpResponse(f.event(sse()));
  expect(f.gateCalls).toBe(1);
});

test("mode off : aucun gate, aucune écriture", async () => {
  const f = fake({ mode: "off" });
  const event = f.event(sse());
  await createCascade(f.deps).onHttpResponse(event);
  expect(f.gateCalls).toBe(0);
  expect(f.logs).toHaveLength(0);
  expect(await event.response.text()).toContain("une réponse complète");
});

test("mode shadow : gate journalisée, draft servi intact", async () => {
  const f = fake({ mode: "shadow", probability: 0.1 });
  const cascade = createCascade(f.deps);
  const onEscalated = () => {};
  f.deps.onEscalated = onEscalated;
  const event = f.event(sse());
  await cascade.onHttpResponse(event);
  const shadowLog = f.logs.find((l) => l.source === "cascade")!;
  expect(f.gateCalls).toBe(1);
  expect(f.fetchCalls).toBe(0);
  expect(shadowLog.source).toBe("cascade");
  expect(shadowLog.sessionID).toBe("session-1");
  expect(shadowLog.wouldEscalate).toBe(true);
  expect(shadowLog.accepted).toBe(false);
  expect(await event.response.text()).toContain("une réponse complète");
});

test("auto + draft accepté : pas d'escalade, coût gate compté", async () => {
  const f = fake({ probability: 0.8 });
  const event = f.event(sse());
  await createCascade(f.deps).onHttpResponse(event);
  expect(f.fetchCalls).toBe(0);
  const acceptedLog = f.logs.find((l) => l.source === "cascade")!;
  expect(acceptedLog.accepted).toBe(true);
  expect(f.records.map((r) => r.id)).toEqual(["cascade-gate:session-1:1700000000000"]);
  expect(await event.response.text()).toContain("une réponse complète");
});

test("auto + draft rejeté : escalade, réponse remplacée, doubles tokens comptés", async () => {
  const f = fake({ probability: 0.1 });
  const cascade = createCascade(f.deps);
  const event = f.event(sse());
  await cascade.onHttpResponse(event);
  expect(f.fetchCalls).toBe(1);
  const served = await event.response.text();
  expect(served).toContain("réponse forte");
  expect(parseChatSse(served).model).toBe("qwen4-max");
  const escalatedLog = f.logs.find((l) => l.source === "cascade")!;
  expect(escalatedLog.escalated).toBe(true);
  expect(escalatedLog.targetModel).toBe("qwen4-max");
  expect((escalatedLog.draftTokens as any).output).toBe(25);
  expect((escalatedLog.strongTokens as any).output).toBe(25);
  expect(f.records.map((r) => r.id).sort()).toEqual(
    [
      "cascade-gate:session-1:1700000000000",
      "cascade-draft:session-1:1700000000000",
      "cascade-strong:session-1:1700000000000",
    ].sort(),
  );
  expect(cascade.takeEscalated("session-1")).toBe(true);
});

test("escalade : le coût enregistré n'inclut pas la part en cache du prompt", async () => {
  const f = fake({
    probability: 0.1,
    fetchImpl: (async (_input: any, _init: any) =>
      new Response(
        sse({
          text: "réponse forte",
          model: "qwen4-max",
          usage: {
            prompt_tokens: 135_000,
            completion_tokens: 57,
            completion_tokens_details: { reasoning_tokens: 0 },
            prompt_tokens_details: { cached_tokens: 133_072 },
          },
        }),
        { status: 200 },
      )) as typeof fetch,
  });
  const event = f.event(
    sse({
      usage: {
        prompt_tokens: 140_777,
        completion_tokens: 66,
        completion_tokens_details: { reasoning_tokens: 0 },
        prompt_tokens_details: { cached_tokens: 140_416 },
      },
    }),
  );
  await createCascade(f.deps).onHttpResponse(event);
  const strong = f.records.find((r) => r.id.startsWith("cascade-strong"));
  const draft = f.records.find((r) => r.id.startsWith("cascade-draft"));
  const expectedStrong = (1_928 * 1.5 + 133_072 * 0.15 + 57 * 4.5) / 1e6;
  const expectedDraft = (361 * 0.15 + 140_416 * 0.015 + 66 * 0.5) / 1e6;
  expect(strong).toBeDefined();
  expect(draft).toBeDefined();
  expect(Math.abs((strong?.costUsd ?? 0) - expectedStrong) / expectedStrong).toBeLessThan(0.01);
  expect(Math.abs((draft?.costUsd ?? 0) - expectedDraft) / expectedDraft).toBeLessThan(0.01);
});

test("escalade : model/variant réécrits et header content-length supprimé", async () => {
  let sentBody = "";
  let sentHeaders: Headers | undefined;
  const f = fake({
    probability: 0.1,
    fetchImpl: (async (_input: any, init: any) => {
      sentBody = init.body;
      sentHeaders = new Headers(init.headers);
      return new Response(sse({ text: "forte", model: "qwen4-max" }), { status: 200 });
    }) as typeof fetch,
  });
  await createCascade(f.deps).onHttpResponse(f.event(sse()));
  const body = JSON.parse(sentBody);
  expect(body.model).toBe("qwen4-max");
  expect(body.reasoning_effort).toBe("high");
  expect(sentHeaders?.get("authorization")).toBe("Bearer secret");
  expect(sentHeaders?.has("content-length")).toBe(false);
});

test("escalade : corps gzip décompressé et content-encoding retiré", async () => {
  let sentBody = "";
  let sentHeaders: Headers | undefined;
  const f = fake({
    probability: 0.1,
    fetchImpl: (async (_input: any, init: any) => {
      sentBody = init.body;
      sentHeaders = new Headers(init.headers);
      return new Response(sse({ text: "forte", model: "qwen4-max" }), {
        status: 200,
        headers: { "content-type": "text/event-stream", "content-encoding": "gzip" },
      });
    }) as typeof fetch,
  });
  const plain = JSON.stringify({ model: "glm-5.3-flash", reasoning_effort: "low", messages: [] });
  const event = {
    ...f.event(sse()),
    request: new Request("https://opencode.ai/inference/go/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: "Bearer secret",
        "content-type": "application/json",
        "content-encoding": "gzip",
      },
      body: gzipSync(plain),
    }),
  };
  await createCascade(f.deps).onHttpResponse(event);
  expect(f.logs.find((l) => l.source === "cascade")?.escalated).toBe(true);
  expect(JSON.parse(sentBody).model).toBe("qwen4-max");
  expect(sentHeaders?.get("content-encoding")).toBeNull();
  expect(event.response.headers.get("content-encoding")).toBeNull();
  expect(parseChatSse(await event.response.text()).text).toBe("forte");
});

test("draft avec tool calls : non gated, rendu intact", async () => {
  const f = fake();
  const event = f.event(sse({ tools: true }));
  const before = await event.response.clone().text();
  await createCascade(f.deps).onHttpResponse(event);
  expect(f.gateCalls).toBe(0);
  expect(f.fetchCalls).toBe(0);
  expect(await event.response.text()).toBe(before);
});

test("erreur gate : fail-open, draft servi, journal cascade-gate-error", async () => {
  const f = fake({ probability: null });
  const event = f.event(sse());
  await createCascade(f.deps).onHttpResponse(event);
  const cascadeLog = f.logs.find((l) => l.source === "cascade-gate-error");
  expect(cascadeLog?.source).toBe("cascade-gate-error");
  expect(cascadeLog?.accepted).toBe(true);
  expect(f.fetchCalls).toBe(0);
  expect(await event.response.text()).toContain("une réponse complète");
});

test("erreur fetch : fail-open, draft servi", async () => {
  const f = fake({
    probability: 0.1,
    fetchImpl: (async () => { throw new Error("network down"); }) as unknown as typeof fetch,
  });
  const event = f.event(sse());
  await createCascade(f.deps).onHttpResponse(event);
  expect(f.logs.some((entry) => entry.source === "cascade-fetch-error")).toBe(true);
  expect(await event.response.text()).toContain("une réponse complète");
  expect(createCascade(f.deps).takeEscalated("session-1")).toBe(false);
});

test("non-200 : fail-open, draft servi", async () => {
  const f = fake({
    probability: 0.1,
    fetchImpl: (async () => new Response("bad", { status: 503 })) as unknown as typeof fetch,
  });
  const event = f.event(sse());
  await createCascade(f.deps).onHttpResponse(event);
  expect(f.logs.some((entry) => entry.status === 503)).toBe(true);
  expect(await event.response.text()).toContain("une réponse complète");
});

test("cible hors catalogue : cascade inactive avec avertissement", async () => {
  const f = fake({ targetTier: "inexistant" });
  const event = f.event(sse());
  await createCascade(f.deps).onHttpResponse(event);
  expect(f.gateCalls).toBe(0);
  expect(f.logs[0].source).toBe("cascade-disabled");
  expect(String(f.logs[0].reason)).toContain("inexistant");
});

test("draft déjà ≥ cible : pas de gate", async () => {
  const f = fake({ draftIndex: 3 });
  await createCascade(f.deps).onHttpResponse(f.event(sse()));
  expect(f.gateCalls).toBe(0);
  expect(f.logs).toHaveLength(0);
});

test("kind non-primary : pas de gate", async () => {
  const f = fake();
  await createCascade(f.deps).onHttpResponse(f.event(sse(), "title"));
  expect(f.gateCalls).toBe(0);
});

test("session hors alias auto : pas de gate", async () => {
  const f = fake();
  f.deps.isAutoSession = () => false;
  await createCascade(f.deps).onHttpResponse(f.event(sse()));
  expect(f.gateCalls).toBe(0);
});

test("journal sans contenu de draft ni de prompt", async () => {
  const f = fake({ probability: 0.1 });
  await createCascade(f.deps).onHttpResponse(f.event(sse({ text: "SECRET_DRAFT_UNIQUE" })));
  const serialized = JSON.stringify(f.logs);
  expect(serialized).not.toContain("SECRET_DRAFT_UNIQUE");
  expect(serialized).not.toContain("implémente le endpoint");
});

test("probability Jev absente : fail-open, pas d'escalade", async () => {
  const f = fake();
  f.deps.decisions = async () => ({ answers: [{ type: "predicate", name: "sufficient", choice: true }] });
  const event = f.event(sse());
  await createCascade(f.deps).onHttpResponse(event);
  expect(f.logs.some((l) => l.source === "cascade-gate-error")).toBe(true);
  expect(f.fetchCalls).toBe(0);
  expect(await event.response.text()).toContain("une réponse complète");
});

test("réponse forte non-SSE : fail-open, draft servi, pas de consumed", async () => {
  const f = fake({
    probability: 0.1,
    fetchImpl: (async () => new Response('{"error":"oops"}', { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch,
  });
  const cascade = createCascade(f.deps);
  const event = f.event(sse());
  await cascade.onHttpResponse(event);
  expect(f.logs.some((entry) => entry.source === "cascade-fetch-error")).toBe(true);
  expect(f.records.some((record) => record.id.startsWith("cascade-draft"))).toBe(false);
  expect(cascade.takeEscalated("session-1")).toBe(false);
  expect(await event.response.text()).toContain("une réponse complète");
});

test("draft non-200 : non gated, rendu intact", async () => {
  const f = fake();
  const event = f.event(sse());
  event.response = new Response('{"error":"rate limited"}', { status: 429 });
  await createCascade(f.deps).onHttpResponse(event);
  expect(f.gateCalls).toBe(0);
  expect(event.response.status).toBe(429);
});

test("escalade : status et headers de la réponse forte sont rendus", async () => {
  const f = fake({
    probability: 0.1,
    fetchImpl: (async () =>
      new Response(sse({ text: "forte", model: "qwen4-max" }), {
        status: 201,
        headers: { "content-type": "text/event-stream", "content-length": "999" },
      })) as unknown as typeof fetch,
  });
  const event = f.event(sse());
  await createCascade(f.deps).onHttpResponse(event);
  expect(event.response.status).toBe(201);
  expect(event.response.headers.has("content-length")).toBe(false);
});

test("parseChatSse : body vide non éligible", () => {
  expect(parseChatSse("").isTextFinal).toBe(false);
});

test("timeout pendant la lecture du body fort : fail-open", async () => {
  const f = fake({
    probability: 0.1,
    fetchImpl: (async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("data: partial\n\n"));
            // Never closes: stalls after headers.
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      )) as unknown as typeof fetch,
  });
  // Shorten the fetch timeout for this case.
  const original = f.deps.config;
  f.deps.config = () => ({ ...original(), cascade: { ...original().cascade, fetchTimeoutMs: 20 } });
  const started = Date.now();
  const cascade = createCascade(f.deps);
  const event = f.event(sse());
  await cascade.onHttpResponse(event);
  expect(Date.now() - started).toBeLessThan(500);
  expect(f.logs.some((entry) => entry.source === "cascade-fetch-error")).toBe(true);
  expect(cascade.takeEscalated("session-1")).toBe(false);
});

test("session explicite (modèle d'un palier) : pas de gate", async () => {
  const f = fake();
  f.deps.isAutoSession = () => false;
  await createCascade(f.deps).onHttpResponse(f.event(sse()));
  expect(f.gateCalls).toBe(0);
  expect(f.logs).toHaveLength(0);
});

test("modèle draft hors catalogue : pas de gate", async () => {
  const f = fake();
  const event = f.event(sse());
  (event.model as any) = { providerID: "opencode-go", id: "modele-inconnu" };
  await createCascade(f.deps).onHttpResponse(event);
  expect(f.gateCalls).toBe(0);
  expect(f.logs).toHaveLength(0);
});

test("timeout de gate : fail-open", async () => {
  const f = fake({ probability: 0.1, gateDelayMs: 200 });
  const started = Date.now();
  const event = f.event(sse());
  await createCascade(f.deps).onHttpResponse(event);
  expect(Date.now() - started).toBeLessThan(150);
  expect(f.fetchCalls).toBe(0);
  expect(f.logs.some((l) => l.source === "cascade-gate-error")).toBe(true);
  expect(await event.response.text()).toContain("une réponse complète");
});

test("forte sans usage : consumed non marqué, hôte comptable", async () => {
  const body = sse({ text: "forte" }).replace(/data: \{[^\n]*"usage"[^\n]*\}/g, "");
  const f = fake({
    probability: 0.1,
    fetchImpl: (async () =>
      new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch,
  });
  const cascade = createCascade(f.deps);
  await cascade.onHttpResponse(f.event(sse()));
  expect(cascade.takeEscalated("session-1")).toBe(false);
  expect(f.records.some((record) => record.id === "msg-1")).toBe(false);
});

test("deux chunks avec usage : dernier gagne, pas de double comptage", () => {
  const chunks = [
    { choices: [], usage: { prompt_tokens: 100, completion_tokens: 20 } },
    { choices: [], usage: { prompt_tokens: 100, completion_tokens: 20 } },
  ];
  const parsed = parseChatSse(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join(""));
  expect(parsed.usage.input).toBe(100);
  expect(parsed.usage.output).toBe(20);
});

test("réponse forte avec chunk model seul : fail-open, pas de rendu vide", async () => {
  const body = `data: ${JSON.stringify({ model: "qwen4-max", choices: [] })}\n\ndata: [DONE]\n\n`;
  const f = fake({
    probability: 0.1,
    fetchImpl: (async () =>
      new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch,
  });
  const cascade = createCascade(f.deps);
  const event = f.event(sse());
  await cascade.onHttpResponse(event);
  expect(cascade.takeEscalated("session-1")).toBe(false);
  expect(await event.response.text()).toContain("une réponse complète");
});

test("session explicitement requise : pas de gate même après un resolve auto", async () => {
  const f = fake();
  f.deps.isAutoSession = () => false;
  await createCascade(f.deps).onHttpResponse(f.event(sse()));
  expect(f.gateCalls).toBe(0);
});

test("config cascade : défauts off/pro/0.5 et validation du targetTier", () => {
  const config = parseConfig({}).config;
  expect(config.cascade).toEqual({
    mode: "off",
    targetTier: "pro",
    gateThreshold: 0.5,
    gateTimeoutMs: 1_500,
    fetchTimeoutMs: 30_000,
  });
  expect(documentOf(config).cascade).toEqual(config.cascade);
  expect(defaultsJson().cascade).toBeDefined();
  expect(() => parseConfig({ cascade: { mode: "boost" } })).toThrow();
  expect(() => parseConfig({ cascade: { gateThreshold: 1.5 } })).toThrow();
  const catalog = new Map(
    parseConfig({}).config.tiers.map((tier) => [
      tier.model,
      { variants: tier.variant === null ? [] : [tier.variant] },
    ]),
  );
  expect(checkTiers(config, catalog, new Set(catalog.keys()))).toEqual([]);
  const bad = parseConfig({ cascade: { mode: "auto", targetTier: "inexistant" } }).config;
  expect(checkTiers(bad, catalog, new Set(catalog.keys())).join(" ")).toContain("targetTier");
});
