import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openConfigStore, writeConfigFile } from "../src/configstore";
import { createRouter } from "../src/router";
import { fakeDeps } from "./helpers";

const dir = () => mkdtempSync(join(tmpdir(), "tr-conv-"));

const resolve = (sessionID: string) => ({
  sessionID,
  kind: "primary",
  model: { providerID: "opencode-go", id: "auto" } as { providerID: string; id: string; variant?: string },
});

test("le routeur relit la config quand le fichier change", async () => {
  const path = join(dir(), "config.json");
  const store = await openConfigStore({ path, options: {} });
  const deps = { ...fakeDeps({ jev: { index: 2, kind: "implement", confidence: 0.9, costUsd: 0, reportedCostUsd: 0, tokens: null, costCapped: false } }) };
  deps.config = () => store.current();
  const router = createRouter(deps);

  const first = resolve("ses_c1");
  await router.onModelResolve(first as never);
  expect(first.model.id).toBe("mimo-v2.6-pro");

  const doc = JSON.parse(readFileSync(path, "utf8"));
  await writeConfigFile(path, { ...doc, mode: "off" });
  store.refresh(true);
  expect(store.current().mode).toBe("off");

  const second = resolve("ses_c1");
  await router.onModelResolve(second as never);
  expect(second.model.id).toBe("auto");
});

test("une config illisible laisse la dernière config valide", async () => {
  const path = join(dir(), "config.json");
  const store = await openConfigStore({ path, options: {} });
  const before = store.current();
  await Bun.write(path, "{ not json");
  store.refresh(true);
  expect(store.current()).toEqual(before);
  expect(store.errors.length).toBeGreaterThan(0);
});

test("fichier supprimé pendant l'exécution : la config courante reste", async () => {
  const path = join(dir(), "config.json");
  const store = await openConfigStore({ path, options: {} });
  const before = store.current();
  rmSync(path);
  store.refresh(true);
  expect(store.current()).toEqual(before);
});
