import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJsonlLogger, readCascadeDecisions, readRoutingDecisions } from "../src/log";

test("écrit une ligne JSON par décision et crée le dossier", () => {
  const path = join(mkdtempSync(join(tmpdir(), "tier-router-log-")), "nested", "decisions.jsonl");
  const log = createJsonlLogger(path);
  log({ source: "jev", tier: "standard" });
  log({ source: "sticky" });
  const lines = readFileSync(path, "utf8").trim().split("\n");
  expect(lines).toHaveLength(2);
  expect(JSON.parse(lines[0])).toEqual({ source: "jev", tier: "standard" });
});

test("un chemin non inscriptible ne lève pas", () => {
  const log = createJsonlLogger("/proc/definitely-not-writable/decisions.jsonl");
  expect(() => log({ source: "jev" })).not.toThrow();
});

test("readRoutingDecisions ne garde que les entrées avec un tier", () => {
  const path = join(mkdtempSync(join(tmpdir(), "tier-router-log-")), "decisions.jsonl");
  const log = createJsonlLogger(path);
  log({ source: "jev", tier: "standard" });
  log({ source: "outcome", assistantMessageID: "msg_1" });
  log({ source: "classifier-call", model: "x" });
  log({ source: "jev", tier: "quick" });
  const entries = readRoutingDecisions(path, 10);
  expect(entries).toHaveLength(2);
  expect(entries.map((e) => e.tier)).toEqual(["quick", "standard"]);
});

test("readRoutingDecisions reste correct même noyé sous des entrées outcome", () => {
  const path = join(mkdtempSync(join(tmpdir(), "tier-router-log-")), "decisions.jsonl");
  const log = createJsonlLogger(path);
  log({ source: "jev", tier: "standard" });
  for (let i = 0; i < 5000; i++) log({ source: "outcome", assistantMessageID: `m${i}` });
  const entries = readRoutingDecisions(path, 10, 10000);
  expect(entries).toHaveLength(1);
  expect(entries[0].tier).toBe("standard");
});

test("readCascadeDecisions ne garde que cascade et gate-call", () => {
  const path = join(mkdtempSync(join(tmpdir(), "tier-router-log-")), "decisions.jsonl");
  const log = createJsonlLogger(path);
  log({ source: "cascade", escalated: true });
  log({ source: "gate-call", outcome: "ok" });
  log({ source: "jev", tier: "standard" });
  log({ source: "outcome", assistantMessageID: "msg_1" });
  const entries = readCascadeDecisions(path, 10);
  expect(entries).toHaveLength(2);
  expect(entries.map((e) => e.source)).toEqual(["gate-call", "cascade"]);
});