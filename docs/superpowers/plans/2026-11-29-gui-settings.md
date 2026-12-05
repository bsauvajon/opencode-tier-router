# GUI settings screen — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A `tier-router` configuration page in Settings (Desktop and web), with `~/.local/share/opencode/tier-router/config.json` as the single source, applied live to every instance.

**Architecture:** The server reads the file through a `ConfigStore` (defaults, one-shot migration of options, `mtime` check on every decision). The router consumes an accessor `() => RouterConfig`. The Solid GUI calls an RPC (`getConfig`, `saveConfig`, `status`, `probeClassifier`) that validates, writes atomically and replaces the config.

**Tech Stack:** TypeScript (Bun, no server build), `@opencode/plugin` 2.4.2 (`rpc`, `gui`), Solid + Vite for the GUI bundle, `bun test`.

**Spec:** `docs/superpowers/specs/2026-11-29-gui-settings-design.md`

## Global Constraints

- Single path: `~/.local/share/opencode/tier-router/config.json`. No config option in `opencode.json`; `decisionsLogPath` and `ledgerPath` are fixed.
- `setup` never throws for a config reason: RPC, ledger and hooks are registered even when routing is inactive.
- An invalid save modifies neither the file nor the active config.
- `saveConfig` refuses any change to `providers` (`restart_required`).
- `aliasID = "auto"`, `sourceModelID = "glm-5.3-flash"`: constants, outside the schema.
- The GUI bundle is a single CJS committed in `dist/gui-experimental.cjs`.
- No runtime dependency added on the server side; `vite`, `vite-plugin-solid`, `solid-js` as devDependencies.
- Logs and the RPC never contain prompt content.

## Review Focus

- File deleted while the server is running: the current config stays active, no decision throws.
- Two instances write at the same time: the last save wins, the loser does not corrupt the file (atomic write).
- Save with a tier whose model has disappeared from the catalogue: refused, file intact, message naming the tier.
- Settings window open during a save made elsewhere: `status` and the config refresh through the `changed` event.
- `dist/gui-experimental.cjs` older than the sources: the verification build fails before any publication.

---

### Task 1: ConfigStore — single file, defaults, migration

**Files:**
- Create: `src/configstore.ts`
- Create: `test/configstore.test.ts`
- Modify: `src/config.ts` (export of the reusable validation schema, `parseConfigObject`)

**Interfaces:**
- Produces: `export const CONFIG_PATH: string`
- Produces: `export interface StoredConfig { config: RouterConfig; source: "defaults" | "file" | "migrated"; errors: string[]; optionsIgnored: boolean; mtimeMs: number }`
- Produces: `export async function loadConfigFile(path: string, options: unknown): Promise<StoredConfig>`
- Produces: `export async function writeConfigFile(path: string, config: unknown): Promise<{ ok: true } | { ok: false; errors: string[] }>`
- Produces: `export function defaultsJson(): unknown`

- [ ] **Step 1: Write the tests**

```ts
test("crée le fichier aux défauts quand il est absent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tr-store-"));
  const path = join(dir, "config.json");
  const stored = await loadConfigFile(path, {});
  expect(stored.source).toBe("defaults");
  expect(stored.config.tiers).toHaveLength(6);
  expect(JSON.parse(readFileSync(path, "utf8")).version).toBe(1);
});

test("migre les options une fois puis les ignore", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tr-store-"));
  const path = join(dir, "config.json");
  const first = await loadConfigFile(path, { mode: "shadow", budget: { dailyUsd: 3 } });
  expect(first.source).toBe("migrated");
  expect(first.optionsIgnored).toBe(true);
  expect(first.config.mode).toBe("shadow");
  const second = await loadConfigFile(path, { mode: "off" });
  expect(second.config.mode).toBe("shadow");
  expect(second.optionsIgnored).toBe(false);
});

test("un fichier au schema invalide laisse les défauts actifs et rapporte l'erreur", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tr-store-"));
  const path = join(dir, "config.json");
  await Bun.write(path, JSON.stringify({ version: 1, mode: "sometimes" }));
  const stored = await loadConfigFile(path, {});
  expect(stored.source).toBe("defaults");
  expect(stored.errors.length).toBeGreaterThan(0);
});

test("écrit atomiquement et refuse un document invalide", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tr-store-"));
  const path = join(dir, "config.json");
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
  const dir = mkdtempSync(join(tmpdir(), "tr-store-"));
  const path = join(dir, "config.json");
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
```

- [ ] **Step 2: Run, see it fail** — `bun test test/configstore.test.ts` → missing module.

- [ ] **Step 3: Implement**

`src/config.ts` exposes `parseConfigObject(raw: unknown): RouterConfig` (the current body of `parseConfig`, without reading options) and keeps `parseConfig` as a wrapper. `configstore.ts`: `defaultsJson()` builds a complete document (`version: 1`, providers, mode, tiers, classifier, kindMinimumTier, budget, cache, downgradeDelta, fallbackTier); `loadConfigFile` creates it if absent, migrates the options if the file has just been created and `options` carries at least one config key, otherwise parses; `writeConfigFile` validates (schema + `validateTiers` against the catalogue is **not** done here, it is done by the caller that has the catalogue), writes `.tmp` then `rename`.

- [ ] **Step 4: Verify** — `bun test test/configstore.test.ts` PASS.

- [ ] **Step 5: Commit** — `git commit -m "feat: config file as the single source of router settings"`

---

### Task 2: Router on accessor + mtime convergence

**Files:**
- Modify: `src/router.ts`, `src/types.ts`, `test/router.test.ts`, `test/helpers.ts`
- Create: `src/configstore.ts` (add `current()`)
- Create: `test/convergence.test.ts`

**Interfaces:**
- Produces: `export interface ConfigStore { current(): RouterConfig; errors: string[]; optionsIgnored: boolean; replace(config: RouterConfig): void; refresh(force?: boolean): void }`
- Produces: `openConfigStore(deps: { path: string; options: unknown }): Promise<ConfigStore>`
- Modify: `RouterDeps.config: () => RouterConfig`

- [ ] **Step 1: Write the tests**

```ts
test("le routeur relit la config quand le fichier change", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tr-conv-"));
  const path = join(dir, "config.json");
  const store = await openConfigStore({ path, options: {} });
  const deps = { ...fakeDeps(...), config: () => store.current() };
  // première décision en auto
  // réécriture du fichier avec mode "off"
  await writeConfigFile(path, { ...JSON.parse(readFileSync(path, "utf8")), mode: "off" });
  store.refresh(true);
  expect(store.current().mode).toBe("off");
});

test("une config illisible laisse la dernière config valide", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tr-conv-"));
  const path = join(dir, "config.json");
  const store = await openConfigStore({ path, options: {} });
  const before = store.current();
  await Bun.write(path, "{ not json");
  store.refresh(true);
  expect(store.current()).toEqual(before);
  expect(store.errors.length).toBeGreaterThan(0);
});

test("fichier supprimé pendant l'exécution : la config courante reste", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tr-conv-"));
  const path = join(dir, "config.json");
  const store = await openConfigStore({ path, options: {} });
  const before = store.current();
  rmSync(path);
  store.refresh(true);
  expect(store.current()).toEqual(before);
});
```

- [ ] **Step 2: Run, see it fail** — `bun test test/convergence.test.ts`.

- [ ] **Step 3: Implement**

`openConfigStore` keeps a `StoredConfig` in memory and a `lastCheck`; `refresh()` does `statSync` if `Date.now() - lastCheck > 1000` (or `force`), and reloads if `mtimeMs` has changed — a failed parse keeps the old value and pushes the error into `errors`. `RouterDeps.config` becomes a function; in `router.ts`, `stateFor` and `onModelResolve` call `deps.config()` once per request and pass the object to `decide`. Update `test/helpers.ts` (`config: () => parsed`).

- [ ] **Step 4: Verify** — `bun test` (the whole suite).

- [ ] **Step 5: Commit** — `git commit -m "feat: router reads config through a reloading store"`

---

### Task 3: RPC and handlers

**Files:**
- Create: `src/rpc.ts`, `src/rpc-handlers.ts`
- Create: `test/rpc.test.ts`
- Modify: `index.ts`

**Interfaces:**
- Produces: `export const TierRouterRpc = Rpc.define({ id: "tier-router", methods: { getConfig, saveConfig, status, probeClassifier }, events: { changed } })`
- Produces: `createHandlers(deps: { store: ConfigStore; router: Router; ledger: SpendLedger; models: ModelOption[]; probe: () => Promise<{ latencyMs: number; model: string }>; checkTiers: (tiers: Tier[]) => string[] }): Handlers`
- Produces: `interface ModelOption { model: string; variants: string[]; input: number; output: number; cacheRead: number; context: number; output: number }`

- [ ] **Step 1: Write the tests**

```ts
test("getConfig renvoie la config, les erreurs et le catalogue", async () => {
  const handlers = createHandlers(fake());
  const out = await handlers.getConfig({});
  expect(out.config.mode).toBe("auto");
  expect(out.models[0]).toHaveProperty("variants");
  expect(out.optionsIgnored).toBe(false);
});
test("saveConfig refuse une modification de providers", async () => {
  const out = await handlers.saveConfig({ config: { ...current, providers: ["opencode"] } });
  expect(out.ok).toBe(false);
  expect(out.errors[0]).toMatch(/restart/i);
});
test("saveConfig refuse un palier inconnu et ne touche pas au fichier", async () => {
  // checkTiers renvoie ["tier pro: model nope not in catalog"]
  expect(await handlers.saveConfig({ config: badTier })).toMatchObject({ ok: false });
  expect(readFileSync(path, "utf8")).toBe(before);
});
test("saveConfig valide remplace la config et émet changed", async () => {
  // espion sur events.emit("changed")
  expect(out.ok).toBe(true);
  expect(store.current().mode).toBe("shadow");
});
test("status expose la dernière décision et la dépense", async () => {
  const out = await handlers.status({});
  expect(out.routingActive).toBe(true);
  expect(out.lastDecision).toMatchObject({ tier: "standard" });
  expect(out.spend).toHaveProperty("todayUsd");
});
test("probeClassifier rapporte une erreur sans lever", async () => {
  // probe qui rejette
  expect(await handlers.probeClassifier({})).toMatchObject({ ok: false });
});
```

- [ ] **Step 2: Run, see it fail**.

- [ ] **Step 3: Implement**

`src/rpc.ts`: `Rpc.define` with the JSON schemas (objects, `additionalProperties: false`). `saveConfig` copies the request config, compares `providers` with the current value (refusal `restart_required` before writing), calls `checkTiers`, then `writeConfigFile`, then `store.replace`, then `events.emit("changed", { at })`. `status` reads the decision log (last 30 lines) and `ledger.snapshot()`. `routingActive` is `true` only if the loaded tiers pass `checkTiers` and there are at least two: `setup` computes this boolean once and the RPC re-reads it on every save. `probeClassifier` calls a trivial `decisions` question and times it.

- [ ] **Step 4: Wire into `index.ts`**

`setup`: `options` → `openConfigStore` → catalogue → `createRouter({ config: () => store.current(), ... })` → `ctx.rpc.register(TierRouterRpc, handlers)` → hooks. If fewer than 2 usable tiers: do not throw, log, keep the RPC and the ledger.

- [ ] **Step 5: Verify** — `bun test`, then `bunx tsc --noEmit`.

- [ ] **Step 6: Commit** — `git commit -m "feat: rpc for config, status and classifier probe"`

---

### Task 4: GUI packaging and build

**Files:**
- Modify: `package.json`, `tsconfig.json`
- Create: `vite.config.ts`, `src/gui.tsx`, `test/dist.test.ts`, `.gitignore` (add `dist/*.map`)

**Interfaces:**
- Produces: `exports["./gui-experimental"] = "./dist/gui-experimental.cjs"`

- [ ] **Step 1: Write the freshness test**

```ts
test("le bundle GUI est plus récent que ses sources", () => {
  const bundle = statSync("dist/gui-experimental.cjs");
  const newest = Math.max(...globSync("src/gui/**/*.tsx").map((f) => statSync(f).mtimeMs), statSync("src/gui.tsx").mtimeMs);
  expect(bundle.mtimeMs).toBeGreaterThanOrEqual(newest);
});
```

- [ ] **Step 2: Run, see it fail** — `dist/gui-experimental.cjs` absent.

- [ ] **Step 3: Set up the build**

`package.json`: `exports` (`.`, `./gui-experimental`, `./rpc`), scripts `build: "vite build"`, `check:dist: "bun test test/dist.test.ts"`, devDeps `vite`, `vite-plugin-solid`, `solid-js`, `vite/client` in `tsconfig.types`, `jsx: "preserve"`, `jsxImportSource: "solid-js"`. `vite.config.ts` with the default `gui()` preset. Minimal `src/gui.tsx` (witness page, Task 5).

- [ ] **Step 4: Build** — `bun install && bun run build`, check that `dist/gui-experimental.cjs` exists and that `bun test test/dist.test.ts` passes.

- [ ] **Step 5: Commit** — `git commit -m "build: ship the gui bundle with the plugin"`

---

### Task 5: Witness page loaded in Desktop and the web

**Files:**
- Modify: `src/gui.tsx`
- Create: `src/gui/definition.ts`

- [ ] **Step 1: Write the witness page**

`Plugin.define({ i18n: { en: { title: "Tier Router" } }, setup(ctx) { ctx.add(SettingsPage, { id: "tier-router", icon: "server", get title() { return ctx.t("title") }, get entries() { return [{ id: "witness", title: ctx.t("title") }] }, render: () => <ui.SettingsLayout title={ctx.t("title")}><ui.SettingsSection><ui.SettingsRow id="witness" title="GUI loaded"><span>ok</span></ui.SettingsRow></ui.SettingsSection></ui.SettingsLayout> }) } })`.

- [ ] **Step 2: Build and reload** — `bun run build`, then check that `opencode models` does not break (the server always loads `index.ts` via `exports["."]`).

- [ ] **Step 3: Verify in the web (automated)**

Start `opencode web --port 4599` in the background, open the Settings page with the browser tool (load the `browser` skill first), check that the "Tier Router" section exists and displays `ok`.

- [ ] **Step 4: Verify in Desktop (manual)**

Ask the user to open Settings and confirm the page. If local plugin GUIs do not load in the web, record the limitation in the README and continue (the screen remains valid on Desktop).

- [ ] **Step 5: Commit** — `git commit -m "feat: witness settings page for the gui"`

---

### Task 6: Screen — state, mode, budget

**Files:**
- Create: `src/gui/api.ts`, `src/gui/i18n.ts`, `src/gui/status.tsx`, `src/gui/budget.tsx`
- Modify: `src/gui.tsx`

**Interfaces:**
- Produces: `useConfig(): { config(); status(); error(); save(patch); reset(); }` in `api.ts` (signals + `ctx.client.rpc(TierRouterRpc)` + subscription to `changed`).

- [ ] **Step 1: Write `api.ts`**

`createResource` initial on `getConfig` and `status`; `save` sends the complete document; `error()` exposes the errors from the returned `errors` array. `api.ts` contains no JSX and no validation logic.

- [ ] **Step 2: Write the screen**

State block: `last decision` (tier, model, session, time), day/month spend, bars for the last 7 days computed from `status.lastDecisions`; banner if `fileErrors` or `optionsIgnored`. Mode section with `ui.Select` (3 values). Budget section with numeric `ui.TextInput`s (empty = no cap) and ratios. Footer: **Save** (disabled without changes), **Reset to defaults** buttons.

- [ ] **Step 3: Verify manually in the web** — change the mode to `shadow`, save, reload: `~/.local/share/opencode/tier-router/config.json` contains `"mode": "shadow"`, and the page re-reads it.

- [ ] **Step 4: Commit** — `git commit -m "feat: settings screen for state, mode and budget"`

---

### Task 7: Screen — tier table

**Files:**
- Create: `src/gui/tiers.tsx`
- Modify: `src/gui.tsx`, `src/gui/api.ts`

- [ ] **Step 1: Write the editor**

List of rows: name (`ui.TextInput`), model (`ui.Select` fed by `config.models`), variant (`ui.Select` limited to the model's `variants`, with a "none" option when the list is empty), `usd` collapsed behind a "price" button. Move up/down/delete buttons, add button. Warning visible under 2 tiers or if a name is duplicated.

- [ ] **Step 2: Validate on the screen before sending**

Each row produces a `Tier`; the screen blocks the Save button if a model is empty, if the variant is not part of the model's `variants`, or if the names are duplicated. The server remains the authority (it revalidates).

- [ ] **Step 3: Verify manually** — change the variant of the `quick` tier from `low` to `high`, save, check the file then an `opencode-go/auto` request that serves `glm-5.3-flash#high` (decision log).

- [ ] **Step 4: Commit** — `git commit -m "feat: tier table editor in settings"`

---

### Task 8: Screen — classifier, cache, advanced

**Files:**
- Create: `src/gui/advanced.tsx`
- Modify: `src/gui.tsx`

- [ ] **Step 1: Write the sections**

Classifier: `ui.Select` of the three known models + free `ui.TextInput`, **Test** button that calls `probeClassifier` and displays latency or error. Cache & downgrade: `minTokens`, `minTierDelta`, `maxPenaltyUsd`, `downgradeDelta`, `fallbackTier` (select of tiers). Advanced: `kindMinimumTier` (one row per task kind) and `providers` read-only with the mention "restart required".

- [ ] **Step 2: Verify manually** — the Test button reports a latency; change `fallbackTier` then verify a `shadow` session without a decision that serves the new tier.

- [ ] **Step 3: Commit** — `git commit -m "feat: classifier, cache and advanced settings"`

---

### Task 9: Documentation and final verification

**Files:**
- Modify: `README.md`, `README.fr.md`, `docs/superpowers/specs/2026-11-29-gui-settings-design.md` (status)

- [ ] **Step 1: Update both READMEs**

"Configuration" section: the file is the only source, screenshot of the location (`Settings > Tier Router`), option migration, committed `dist`, `bun run build` mandatory after a change to the screen, limits (Desktop/web, experimental GUI API).

- [ ] **Step 2: Verify end to end**

`bun test`, `bunx tsc --noEmit`, `bun run build`, `bun test test/dist.test.ts`, a real `opencode-go/auto` request, and the web page open.

- [ ] **Step 3: Commit** — `git commit -m "docs: single-source configuration and the settings screen"`
