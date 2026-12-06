import { expect, test } from "bun:test";
import { createOutcomeTracker, isCorrection } from "../src/outcome";
import { TEST_TIERS } from "./helpers";
import { toTierInfos } from "../src/policy";

const PRICES: Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number }> = {
  "glm-5.3-flash": { input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite: 0 },
  "qwen4-max": { input: 1.5, output: 4.5, cacheRead: 0.15, cacheWrite: 0 },
};
const tiers = () => toTierInfos(TEST_TIERS, new Map(Object.entries(PRICES).map(([id, p]) => [id, { price: p, context: 1_000_000, output: 100_000 }])));

test("un step terminé produit une entrée outcome avec finish et compteurs", () => {
  const logs: Record<string, unknown>[] = [];
  const t = createOutcomeTracker({ log: (e) => logs.push(e), tiers });
  t.started({ sessionID: "ses_1", assistantMessageID: "msg_1", model: "glm-5.3-flash" });
  t.toolCalled("msg_1");
  t.toolCalled("msg_1");
  t.toolFailed("msg_1");
  t.stepEnded({ sessionID: "ses_1", assistantMessageID: "msg_1", finish: "stop" });
  expect(logs).toHaveLength(1);
  const e = logs[0]!;
  expect(e.source).toBe("outcome");
  expect(e.assistantMessageID).toBe("msg_1");
  expect(e.finish).toBe("stop");
  expect(e.toolCalls).toBe(2);
  expect(e.toolFailures).toBe(1);
  expect(e.escalated).toBe(false);
  expect(e.servedTier).toBe("quick");
  expect(e.routedTier).toBe("quick");
  expect("tier" in e).toBe(false);
});

test("les échecs d'outils sont comptés par message", () => {
  const logs: Record<string, unknown>[] = [];
  const t = createOutcomeTracker({ log: (e) => logs.push(e), tiers });
  t.started({ sessionID: "ses_1", assistantMessageID: "msg_a", model: "glm-5.3-flash" });
  t.started({ sessionID: "ses_1", assistantMessageID: "msg_b", model: "glm-5.3-flash" });
  t.toolFailed("msg_a");
  t.stepEnded({ sessionID: "ses_1", assistantMessageID: "msg_a", finish: "stop" });
  t.stepEnded({ sessionID: "ses_1", assistantMessageID: "msg_b", finish: "stop" });
  expect((logs[0] as any).toolFailures).toBe(1);
  expect((logs[1] as any).toolFailures).toBe(0);
});

test("une escalade crédite le palier fort, pas le brouillon", () => {
  const logs: Record<string, unknown>[] = [];
  const t = createOutcomeTracker({ log: (e) => logs.push(e), tiers });
  t.started({ sessionID: "ses_1", assistantMessageID: "msg_2", model: "glm-5.3-flash" });
  t.escalated({ assistantMessageID: "msg_2", model: "qwen4-max" });
  t.stepEnded({ sessionID: "ses_1", assistantMessageID: "msg_2", finish: "stop" });
  const e = logs[0]!;
  expect(e.servedTier).toBe("pro");
  expect(e.servedModel).toBe("qwen4-max");
  expect(e.routedTier).toBe("quick");
  expect(e.routedModel).toBe("glm-5.3-flash");
  expect(e.escalated).toBe(true);
});

test("un prompt de correction marque le message précédent", () => {
  const logs: Record<string, unknown>[] = [];
  const t = createOutcomeTracker({ log: (e) => logs.push(e), tiers });
  t.started({ sessionID: "ses_1", assistantMessageID: "msg_3", model: "glm-5.3-flash" });
  t.stepEnded({ sessionID: "ses_1", assistantMessageID: "msg_3", finish: "stop" });
  t.prompt({ sessionID: "ses_1", text: "non ça ne marche pas" });
  expect(logs).toHaveLength(2);
  const e = logs[1]!;
  expect(e.source).toBe("outcome");
  expect(e.corrected).toBe(true);
  expect(e.assistantMessageID).toBe("msg_3");
});

test("isCorrection reconnaît les corrections et ignore le reste", () => {
  for (const t of ["non", "faux", "erreur", "corrige", "ça ne marche pas", "wrong", "still fails", "again"]) {
    expect(isCorrection(t)).toBe(true);
  }
  for (const t of ["implémente le endpoint", "merci", "ok"]) {
    expect(isCorrection(t)).toBe(false);
  }
});

test("rate journalise une note pour le dernier message connu", () => {
  const logs: Record<string, unknown>[] = [];
  const t = createOutcomeTracker({ log: (e) => logs.push(e), tiers });
  t.started({ sessionID: "ses_1", assistantMessageID: "msg_4", model: "glm-5.3-flash" });
  t.stepEnded({ sessionID: "ses_1", assistantMessageID: "msg_4", finish: "stop" });
  expect(t.rate({ sessionID: "ses_1", rating: 4 })).toBe(true);
  const e = logs[1]!;
  expect(e.source).toBe("rating");
  expect(e.rating).toBe(4);
  expect(e.assistantMessageID).toBe("msg_4");
  expect("tier" in e).toBe(false);
});

test("rate sans message connu ne journalise rien", () => {
  const logs: Record<string, unknown>[] = [];
  const t = createOutcomeTracker({ log: (e) => logs.push(e), tiers });
  expect(t.rate({ sessionID: "ses_x", rating: 3 })).toBe(false);
  expect(logs).toHaveLength(0);
});

test("les entrées outcome et rating n'ont pas de clé tier", () => {
  const logs: Record<string, unknown>[] = [];
  const t = createOutcomeTracker({ log: (e) => logs.push(e), tiers });
  t.started({ sessionID: "ses_1", assistantMessageID: "msg_5", model: "glm-5.3-flash" });
  t.stepEnded({ sessionID: "ses_1", assistantMessageID: "msg_5", finish: "stop" });
  t.rate({ sessionID: "ses_1", rating: 2 });
  for (const e of logs) expect("tier" in e).toBe(false);
});