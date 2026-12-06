import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfigObject } from "../src/config";
import { defaultsJson, documentOf, loadConfigFile, openConfigStore, writeConfigFile } from "../src/configstore";

const dir = () => mkdtempSync(join(tmpdir(), "tr-store-"));

test("les défauts et la sérialisation incluent feedback", () => {
  expect(defaultsJson().feedback).toBe("information");
  expect(documentOf(parseConfigObject({ feedback: "confirmation" })).feedback).toBe("confirmation");
});

test("le document initial reprend les paliers et les minimums du parseur", () => {
  const doc = defaultsJson();
  const config = parseConfigObject(doc);
  expect(doc.tiers).toEqual(config.tiers);
  expect(doc.kindMinimumTier).toEqual(config.kindMinimumTier);
  expect(doc.fallbackTier).toBe(config.fallbackTier);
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

test("snapshot suit les configurations valides sans changer après un rechargement invalide", async () => {
  const path = join(dir(), "config.json");
  const store = await openConfigStore({ path, options: {} });
  const initial = store.snapshot();
  expect(initial.routingAllowed).toBe(true);
  expect(initial.config.mode).toBe("auto");
  expect(store.current()).toEqual(initial.config);

  writeFileSync(path, '{"mode":"invalid"}');
  store.refresh(true);
  expect(store.snapshot()).toEqual(initial);
  expect(store.errors.length).toBeGreaterThan(0);

  writeFileSync(path, '{"mode":"shadow","feedback":"confirmation"}');
  store.refresh(true);
  const repaired = store.snapshot();
  expect(repaired.config).toMatchObject({ mode: "shadow", feedback: "confirmation" });
  expect(repaired.revision).toBeGreaterThan(initial.revision);
  expect(repaired.routingAllowed).toBe(true);
  expect(store.errors).toEqual([]);

  store.replace(parseConfigObject({ mode: "off" }));
  expect(store.snapshot()).toMatchObject({ config: { mode: "off" }, revision: repaired.revision + 1, routingAllowed: true });
});

test.each(["{", '{"mode":"invalid"}', "null", "[]"])("démarrage invalide %s interdit le routage sans modifier le fichier", async (text) => {
  const path = join(dir(), "config.json");
  writeFileSync(path, text);
  const store = await openConfigStore({ path, options: {} });
  expect(store.snapshot().routingAllowed).toBe(false);
  expect(store.errors.length).toBeGreaterThan(0);
  expect(readFileSync(path, "utf8")).toBe(text);
  writeFileSync(path, '{"mode":"off"}');
  store.refresh(true);
  expect(store.snapshot()).toMatchObject({ config: { mode: "off" }, routingAllowed: true });
  expect(store.snapshot().revision).toBeGreaterThan(0);
});

test("erreur de lecture autre que ENOENT interdit le routage", async () => {
  const path = dir(); // Reading a directory as a file fails without depending on user permissions.
  const store = await openConfigStore({ path, options: {} });
  expect(store.snapshot().routingAllowed).toBe(false);
  expect(store.errors.length).toBeGreaterThan(0);
});

test("snapshot recharge après erreur EISDIR sans changement de mtime", async () => {
  const path = join(dir(), "config.json");
  const timestamp = 1_600_000_000;
  mkdirSync(path);
  utimesSync(path, timestamp, timestamp);
  const mtime = statSync(path).mtimeMs;
  expect(mtime).toBe(timestamp * 1000);

  const store = await openConfigStore({ path, options: {} });
  const initial = store.snapshot();
  expect(initial.routingAllowed).toBe(false);
  expect(store.errors.join(" ")).toContain("EISDIR");
  expect(statSync(path).mtimeMs).toBe(mtime);

  rmdirSync(path);
  writeFileSync(path, '{"mode":"shadow"}');
  utimesSync(path, timestamp, timestamp);
  expect(statSync(path).mtimeMs).toBe(mtime);
  await Bun.sleep(1100);
  const repaired = store.snapshot();
  expect(repaired.routingAllowed).toBe(true);
  expect(repaired.config.mode).toBe("shadow");
  expect(repaired.revision).toBeGreaterThan(initial.revision);
  expect(store.errors).toEqual([]);
  expect(statSync(path).mtimeMs).toBe(mtime);
});

test("migration invalide ne crée pas de fichier et reste désactivée jusqu'à réparation", async () => {
  const path = join(dir(), "config.json");
  const store = await openConfigStore({ path, options: { mode: "invalid" } });
  expect(store.snapshot().routingAllowed).toBe(false);
  expect(store.errors.length).toBeGreaterThan(0);
  expect(existsSync(path)).toBe(false);
  writeFileSync(path, '{"mode":"off"}');
  store.refresh(true);
  expect(store.snapshot()).toMatchObject({ config: { mode: "off" }, routingAllowed: true });
});
