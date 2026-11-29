import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJsonlLogger } from "../src/log";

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
