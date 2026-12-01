import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfigObject } from "../src/config";
import { defaultsJson, documentOf, loadConfigFile, writeConfigFile } from "../src/configstore";

const dir = () => mkdtempSync(join(tmpdir(), "tr-store-"));

test("les défauts et la sérialisation incluent feedback", () => {
  expect(defaultsJson().feedback).toBe("information");
  expect(documentOf(parseConfigObject({ feedback: "confirmation" })).feedback).toBe("confirmation");
});

test("lit un ancien fichier sans feedback sans le modifier", async () => {
  const path = join(dir(), "config.json");
  const original = JSON.stringify({ version: 1, mode: "shadow" });
  writeFileSync(path, original);
  const stored = await loadConfigFile(path, {});
  expect(stored.source).toBe("file");
  expect(stored.config).toMatchObject({ mode: "shadow", feedback: "information" });
  expect(readFileSync(path, "utf8")).toBe(original);
});

test("migre les options contenant uniquement feedback", async () => {
  const path = join(dir(), "config.json");
  const stored = await loadConfigFile(path, { feedback: "confirmation" });
  expect(stored.source).toBe("migrated");
  expect(stored.config.feedback).toBe("confirmation");
  expect(JSON.parse(readFileSync(path, "utf8")).feedback).toBe("confirmation");
});

test("sauvegarde et recharge feedback, puis refuse une valeur invalide sans écriture", async () => {
  const path = join(dir(), "config.json");
  await loadConfigFile(path, {});
  expect((await writeConfigFile(path, { mode: "off", feedback: "confirmation" })).ok).toBe(true);
  expect((await loadConfigFile(path, {})).config).toMatchObject({ mode: "off", feedback: "confirmation" });
  const before = readFileSync(path, "utf8");
  const bad = await writeConfigFile(path, { feedback: "invalid" });
  expect(bad.ok).toBe(false);
  expect(readFileSync(path, "utf8")).toBe(before);
});

test("crée le fichier aux défauts quand il est absent", async () => {
  const path = join(dir(), "config.json");
  const stored = await loadConfigFile(path, {});
  expect(stored.source).toBe("defaults");
  expect(stored.config.tiers).toHaveLength(6);
  expect(JSON.parse(readFileSync(path, "utf8")).version).toBe(1);
});

test("migre les options une fois puis les ignore", async () => {
  const path = join(dir(), "config.json");
  const first = await loadConfigFile(path, { mode: "shadow", budget: { dailyUsd: 3 } });
  expect(first.source).toBe("migrated");
  expect(first.optionsIgnored).toBe(true);
  expect(first.config.mode).toBe("shadow");
  expect(first.config.budget.dailyUsd).toBe(3);
  const second = await loadConfigFile(path, { mode: "off" });
  expect(second.config.mode).toBe("shadow");
  expect(second.optionsIgnored).toBe(false);
});

test("un fichier au schema invalide laisse les défauts actifs et rapporte l'erreur", async () => {
  const path = join(dir(), "config.json");
  await Bun.write(path, JSON.stringify({ version: 1, mode: "sometimes" }));
  const stored = await loadConfigFile(path, {});
  expect(stored.source).toBe("defaults");
  expect(stored.errors.length).toBeGreaterThan(0);
  expect(stored.config.mode).toBe("auto");
  expect(readFileSync(path, "utf8")).toContain("sometimes");
});

test("écrit atomiquement et refuse un document invalide", async () => {
  const path = join(dir(), "config.json");
  await loadConfigFile(path, {});
  const before = readFileSync(path, "utf8");
  const bad = await writeConfigFile(path, { version: 1, tiers: [] });
  expect(bad.ok).toBe(false);
  expect(readFileSync(path, "utf8")).toBe(before);
  const good = await writeConfigFile(path, { ...JSON.parse(before), mode: "off" });
  expect(good.ok).toBe(true);
  expect(JSON.parse(readFileSync(path, "utf8")).mode).toBe("off");
});

test("deux écritures qui se suivent : la dernière gagne, le fichier reste valide", async () => {
  const path = join(dir(), "config.json");
  const base = await loadConfigFile(path, {});
  const doc = JSON.parse(readFileSync(path, "utf8"));
  await Promise.all([
    writeConfigFile(path, { ...doc, mode: "shadow" }),
    writeConfigFile(path, { ...doc, mode: "off" }),
  ]);
  const after = JSON.parse(readFileSync(path, "utf8"));
  expect(["shadow", "off"]).toContain(after.mode);
  expect(after.tiers).toHaveLength(base.config.tiers.length);
});

test("un chemin non inscriptible renvoie une erreur, ne lève pas", async () => {
  const result = await writeConfigFile("/proc/nope/config.json", {});
  expect(result.ok).toBe(false);
});

test("des écritures concurrentes réussissent toutes et le fichier reste valide", async () => {
  const path = join(dir(), "config.json");
  await loadConfigFile(path, {});
  const doc = JSON.parse(readFileSync(path, "utf8"));
  const results = await Promise.all(
    Array.from({ length: 40 }, (_, i) => writeConfigFile(path, { ...doc, fallbackTier: "quick", downgradeDelta: i % 3 })),
  );
  expect(results.every((result) => result.ok)).toBe(true);
  expect(() => JSON.parse(readFileSync(path, "utf8"))).not.toThrow();
});
