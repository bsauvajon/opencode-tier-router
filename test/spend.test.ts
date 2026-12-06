import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dayKey, monthKey, openLedger } from "../src/spend";

const dir = () => mkdtempSync(join(tmpdir(), "tier-router-spend-"));

test("déduplique par identifiant de message", async () => {
  const l = await openLedger(join(dir(), "spend.jsonl"));
  l.record({ id: "msg_1", at: Date.now(), costUsd: 0.5 });
  l.record({ id: "msg_1", at: Date.now(), costUsd: 0.5 });
  expect(l.snapshot().todayUsd).toBeCloseTo(0.5);
});

test("relit le journal au démarrage", async () => {
  const path = join(dir(), "spend.jsonl");
  const a = await openLedger(path);
  a.record({ id: "msg_a", at: Date.now(), costUsd: 0.25 });
  const b = await openLedger(path);
  expect(b.snapshot().todayUsd).toBeCloseTo(0.25);
});

test("ignore les entrées d'un autre jour pour le total du jour", async () => {
  const l = await openLedger(join(dir(), "spend.jsonl"));
  l.record({ id: "old", at: Date.now() - 3 * 86_400_000, costUsd: 9 });
  expect(l.snapshot().todayUsd).toBe(0);
});

test("ignore une ligne corrompue sans refuser de démarrer", async () => {
  const path = join(dir(), "spend.jsonl");
  await Bun.write(path, "not json\n" + JSON.stringify({ id: "ok", at: Date.now(), costUsd: 0.1 }) + "\n");
  const l = await openLedger(path);
  expect(l.snapshot().todayUsd).toBeCloseTo(0.1);
});

test("les clés de jour et de mois sont locales", () => {
  const ts = new Date(2026, 0, 5, 12).getTime();
  expect(dayKey(ts)).toBe("2026-01-05");
  expect(monthKey(ts)).toBe("2026-01");
});

test("reprend la dépense écrite par un autre processus", async () => {
  const path = join(dir(), "spend.jsonl");
  const writer = await openLedger(path);
  const reader = await openLedger(path);
  writer.record({ id: "other-process", at: Date.now(), costUsd: 0.3 });
  expect(reader.snapshot().todayUsd).toBeCloseTo(0.3);
});

test("agrège la dépense par jour sur une fenêtre", async () => {
  const path = join(dir(), "spend.jsonl");
  const l = await openLedger(path);
  const now = Date.now();
  l.record({ id: "a", at: now, costUsd: 0.2 });
  l.record({ id: "b", at: now - 86_400_000, costUsd: 0.5 });
  l.record({ id: "c", at: now - 10 * 86_400_000, costUsd: 9 });
  const daily = l.daily(7, now);
  expect(daily).toHaveLength(7);
  const spent = daily.filter((day) => day.usd > 0);
  expect(spent).toHaveLength(2);
  expect(spent.reduce((total, day) => total + day.usd, 0)).toBeCloseTo(0.7);
});

test("deux instances n'écrivent pas deux fois le même identifiant", async () => {
  const path = join(dir(), "spend.jsonl");
  const a = await openLedger(path);
  const b = await openLedger(path);
  a.record({ id: "shared", at: Date.now(), costUsd: 0.4 });
  b.record({ id: "shared", at: Date.now(), costUsd: 0.4 });
  const lines = (await Bun.file(path).text()).trim().split("\n");
  expect(lines).toHaveLength(1);
  expect(b.snapshot().todayUsd).toBeCloseTo(0.4);
});

test("un verrou abandonné ne fait pas perdre une écriture", async () => {
  const path = join(dir(), "spend.jsonl");
  await Bun.write(path + ".lock", "1");
  const { utimesSync } = await import("node:fs");
  utimesSync(path + ".lock", new Date(Date.now() - 10_000), new Date(Date.now() - 10_000));
  const l = await openLedger(path);
  l.record({ id: "after-crash", at: Date.now(), costUsd: 0.2 });
  expect(l.snapshot().todayUsd).toBeCloseTo(0.2);
});

test("un journal tronqué ne double pas la dépense", async () => {
  const path = join(dir(), "spend.jsonl");
  const l = await openLedger(path);
  l.record({ id: "keep", at: Date.now(), costUsd: 0.3 });
  await Bun.write(path, "");
  l.record({ id: "next", at: Date.now(), costUsd: 0.1 });
  expect(l.snapshot().todayUsd).toBeCloseTo(0.4);
});
