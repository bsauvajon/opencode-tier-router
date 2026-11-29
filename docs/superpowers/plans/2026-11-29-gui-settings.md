# GUI settings screen — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Une page de configuration `tier-router` dans Settings (Desktop et web), avec `~/.local/share/opencode/tier-router/config.json` comme unique source, appliquée à chaud sur toutes les instances.

**Architecture:** Le serveur lit le fichier via un `ConfigStore` (défauts, migration one-shot des options, vérification de `mtime` à chaque décision). Le routeur consomme un accesseur `() => RouterConfig`. Le GUI Solid appelle un RPC (`getConfig`, `saveConfig`, `status`, `probeClassifier`) qui valide, écrit atomiquement et remplace la config.

**Tech Stack:** TypeScript (Bun, pas de build serveur), `@opencode/plugin` 2.4.2 (`rpc`, `gui`), Solid + Vite pour le bundle GUI, `bun test`.

**Spec:** `docs/superpowers/specs/2026-11-29-gui-settings-design.md`

## Global Constraints

- Chemin unique : `~/.local/share/opencode/tier-router/config.json`. Aucune option de config dans `opencode.json` ; `decisionsLogPath` et `ledgerPath` sont fixes.
- `setup` ne lève jamais pour une raison de config : RPC, ledger et hooks sont enregistrés même si le routage est inactif.
- Un enregistrement invalide ne modifie ni le fichier ni la config active.
- `saveConfig` refuse toute modification de `providers` (`restart_required`).
- `aliasID = "auto"`, `sourceModelID = "glm-5.3-flash"` : constantes, hors schema.
- Le bundle GUI est un seul CJS committé dans `dist/gui-experimental.cjs`.
- Aucune dépendance runtime ajoutée côté serveur ; `vite`, `vite-plugin-solid`, `solid-js` en devDependencies.
- Les logs et le RPC ne contiennent jamais de contenu de prompt.

## Review Focus

- Fichier supprimé pendant que le serveur tourne : la config courante reste active, aucune décision ne lève.
- Deux instances écrivent en même temps : la dernière sauvegarde gagne, le perdant ne corrompt pas le fichier (écriture atomique).
- Sauvegarde avec un palier dont le modèle a disparu du catalogue : refus, fichier intact, message nommant le palier.
- Fenêtre Settings ouverte pendant une sauvegarde faite ailleurs : `status` et la config se rafraîchissent via l'événement `changed`.
- `dist/gui-experimental.cjs` plus vieux que les sources : le build de vérification échoue avant toute publication.

---

### Task 1: ConfigStore — fichier unique, défauts, migration

**Files:**
- Create: `src/configstore.ts`
- Create: `test/configstore.test.ts`
- Modify: `src/config.ts` (export du schema de validation réutilisable, `parseConfigObject`)

**Interfaces:**
- Produces: `export const CONFIG_PATH: string`
- Produces: `export interface StoredConfig { config: RouterConfig; source: "defaults" | "file" | "migrated"; errors: string[]; optionsIgnored: boolean; mtimeMs: number }`
- Produces: `export async function loadConfigFile(path: string, options: unknown): Promise<StoredConfig>`
- Produces: `export async function writeConfigFile(path: string, config: unknown): Promise<{ ok: true } | { ok: false; errors: string[] }>`
- Produces: `export function defaultsJson(): unknown`

- [ ] **Step 1: Écrire les tests**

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

- [ ] **Step 2: Lancer, voir échouer** — `bun test test/configstore.test.ts` → module manquant.

- [ ] **Step 3: Implémenter**

`src/config.ts` expose `parseConfigObject(raw: unknown): RouterConfig` (le corps actuel de `parseConfig`, sans lecture d'options) et garde `parseConfig` comme enveloppe. `configstore.ts` : `defaultsJson()` construit un document complet (`version: 1`, providers, mode, tiers, classifier, kindMinimumTier, budget, cache, downgradeDelta, fallbackTier) ; `loadConfigFile` crée-le si absent, migre les options si le fichier vient d'être créé et que `options` porte au moins une clé de config, sinon parse ; `writeConfigFile` valide (schema + `validateTiers` contre le catalogue n'est **pas** fait ici, il l'est par l'appelant qui a le catalogue), écrit `.tmp` puis `rename`.

- [ ] **Step 4: Vérifier** — `bun test test/configstore.test.ts` PASS.

- [ ] **Step 5: Commit** — `git commit -m "feat: config file as the single source of router settings"`

---

### Task 2: Routeur sur accesseur + convergence mtime

**Files:**
- Modify: `src/router.ts`, `src/types.ts`, `test/router.test.ts`, `test/helpers.ts`
- Create: `src/configstore.ts` (ajout `current()`)
- Create: `test/convergence.test.ts`

**Interfaces:**
- Produces: `export interface ConfigStore { current(): RouterConfig; errors: string[]; optionsIgnored: boolean; replace(config: RouterConfig): void; refresh(force?: boolean): void }`
- Produces: `openConfigStore(deps: { path: string; options: unknown }): Promise<ConfigStore>`
- Modify: `RouterDeps.config: () => RouterConfig`

- [ ] **Step 1: Écrire les tests**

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

- [ ] **Step 2: Lancer, voir échouer** — `bun test test/convergence.test.ts`.

- [ ] **Step 3: Implémenter**

`openConfigStore` garde un `StoredConfig` en mémoire et un `lastCheck` ; `refresh()` fait `statSync` si `Date.now() - lastCheck > 1000` (ou `force`), et recharge si `mtimeMs` a changé — un parse en échec conserve l'ancienne valeur et pousse l'erreur dans `errors`. `RouterDeps.config` devient une fonction ; dans `router.ts`, `stateFor` et `onModelResolve` appellent `deps.config()` une fois par requête et passent l'objet à `decide`. Mettre à jour `test/helpers.ts` (`config: () => parsed`).

- [ ] **Step 4: Vérifier** — `bun test` (toute la suite).

- [ ] **Step 5: Commit** — `git commit -m "feat: router reads config through a reloading store"`

---

### Task 3: RPC et handlers

**Files:**
- Create: `src/rpc.ts`, `src/rpc-handlers.ts`
- Create: `test/rpc.test.ts`
- Modify: `index.ts`

**Interfaces:**
- Produces: `export const TierRouterRpc = Rpc.define({ id: "tier-router", methods: { getConfig, saveConfig, status, probeClassifier }, events: { changed } })`
- Produces: `createHandlers(deps: { store: ConfigStore; router: Router; ledger: SpendLedger; models: ModelOption[]; probe: () => Promise<{ latencyMs: number; model: string }>; checkTiers: (tiers: Tier[]) => string[] }): Handlers`
- Produces: `interface ModelOption { model: string; variants: string[]; input: number; output: number; cacheRead: number; context: number; output: number }`

- [ ] **Step 1: Écrire les tests**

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

- [ ] **Step 2: Lancer, voir échouer**.

- [ ] **Step 3: Implémenter**

`src/rpc.ts` : `Rpc.define` avec les schemas JSON (objets, `additionalProperties: false`). `saveConfig` copie la config de la requête, compare `providers` à la valeur courante (refus `restart_required` avant écriture), appelle `checkTiers`, puis `writeConfigFile`, puis `store.replace`, puis `events.emit("changed", { at })`. `status` lit le journal de décisions (30 dernières lignes) et `ledger.snapshot()`. `routingActive` vaut `true` seulement si les paliers chargés passent `checkTiers` et sont au moins deux : `setup` calcule ce booléen une fois et le RPC le relit à chaque sauvegarde. `probeClassifier` appelle une question `decisions` triviale et chronomètre.

- [ ] **Step 4: Brancher dans `index.ts`**

`setup` : `options` → `openConfigStore` → catalogue → `createRouter({ config: () => store.current(), ... })` → `ctx.rpc.register(TierRouterRpc, handlers)` → hooks. Si moins de 2 paliers utilisables : ne pas lever, journaliser, garder le RPC et le ledger.

- [ ] **Step 5: Vérifier** — `bun test`, puis `bunx tsc --noEmit`.

- [ ] **Step 6: Commit** — `git commit -m "feat: rpc for config, status and classifier probe"`

---

### Task 4: Packaging GUI et build

**Files:**
- Modify: `package.json`, `tsconfig.json`
- Create: `vite.config.ts`, `src/gui.tsx`, `test/dist.test.ts`, `.gitignore` (ajout `dist/*.map`)

**Interfaces:**
- Produces: `exports["./gui-experimental"] = "./dist/gui-experimental.cjs"`

- [ ] **Step 1: Écrire le test de fraîcheur**

```ts
test("le bundle GUI est plus récent que ses sources", () => {
  const bundle = statSync("dist/gui-experimental.cjs");
  const newest = Math.max(...globSync("src/gui/**/*.tsx").map((f) => statSync(f).mtimeMs), statSync("src/gui.tsx").mtimeMs);
  expect(bundle.mtimeMs).toBeGreaterThanOrEqual(newest);
});
```

- [ ] **Step 2: Lancer, voir échouer** — `dist/gui-experimental.cjs` absent.

- [ ] **Step 3: Mettre en place le build**

`package.json` : `exports` (`.`, `./gui-experimental`, `./rpc`), scripts `build: "vite build"`, `check:dist: "bun test test/dist.test.ts"`, devDeps `vite`, `vite-plugin-solid`, `solid-js`, `vite/client` dans `tsconfig.types`, `jsx: "preserve"`, `jsxImportSource: "solid-js"`. `vite.config.ts` avec le preset `gui()` par défaut. `src/gui.tsx` minimal (page témoin, Task 5).

- [ ] **Step 4: Builder** — `bun install && bun run build`, vérifier `dist/gui-experimental.cjs` existe et que `bun test test/dist.test.ts` passe.

- [ ] **Step 5: Commit** — `git commit -m "build: ship the gui bundle with the plugin"`

---

### Task 5: Page témoin chargée dans Desktop et le web

**Files:**
- Modify: `src/gui.tsx`
- Create: `src/gui/definition.ts`

- [ ] **Step 1: Écrire la page témoin**

`Plugin.define({ i18n: { en: { title: "Tier Router" } }, setup(ctx) { ctx.add(SettingsPage, { id: "tier-router", icon: "server", get title() { return ctx.t("title") }, get entries() { return [{ id: "witness", title: ctx.t("title") }] }, render: () => <ui.SettingsLayout title={ctx.t("title")}><ui.SettingsSection><ui.SettingsRow id="witness" title="GUI loaded"><span>ok</span></ui.SettingsRow></ui.SettingsSection></ui.SettingsLayout> }) } })`.

- [ ] **Step 2: Builder et recharger** — `bun run build`, puis vérifier que `opencode models` ne casse pas (le serveur charge toujours `index.ts` via `exports["."]`).

- [ ] **Step 3: Vérifier dans le web (automatisé)**

Lancer `opencode web --port 4599` en arrière-plan, ouvrir la page Settings avec l'outil navigateur (charger d'abord la skill `browser`), vérifier que la section « Tier Router » existe et affiche `ok`.

- [ ] **Step 4: Vérifier dans Desktop (manuel)**

Demander à l'utilisateur d'ouvrir Settings et de confirmer la page. Si les GUI de plugins locaux ne chargent pas en web, consigner la limitation dans le README et poursuivre (l'écran reste valable sur Desktop).

- [ ] **Step 5: Commit** — `git commit -m "feat: witness settings page for the gui"`

---

### Task 6: Écran — état, mode, budget

**Files:**
- Create: `src/gui/api.ts`, `src/gui/i18n.ts`, `src/gui/status.tsx`, `src/gui/budget.tsx`
- Modify: `src/gui.tsx`

**Interfaces:**
- Produces: `useConfig(): { config(); status(); error(); save(patch); reset(); }` dans `api.ts` (signals + `ctx.client.rpc(TierRouterRpc)` + souscription à `changed`).

- [ ] **Step 1: Écrire `api.ts`**

`createResource` initial sur `getConfig` et `status` ; `save` envoie le document complet ; `error()` expose les erreurs du tableau `errors` renvoyé. `api.ts` ne contient aucun JSX et aucune logique de validation.

- [ ] **Step 2: Écrire l'écran**

Bloc état : `dernière décision` (palier, modèle, session, heure), dépense jour/mois, barres des 7 derniers jours calculées depuis `status.lastDecisions` ; bandeau si `fileErrors` ou `optionsIgnored`. Section Mode avec `ui.Select` (3 valeurs). Section Budget avec `ui.TextInput` numériques (vide = pas de plafond) et ratios. Pied : boutons **Enregistrer** (désactivé sans changement), **Réinitialiser aux défauts**.

- [ ] **Step 3: Vérifier manuellement en web** — modifier le mode en `shadow`, enregistrer, recharger : `~/.local/share/opencode/tier-router/config.json` contient `"mode": "shadow"`, et la page le relit.

- [ ] **Step 4: Commit** — `git commit -m "feat: settings screen for state, mode and budget"`

---

### Task 7: Écran — table des paliers

**Files:**
- Create: `src/gui/tiers.tsx`
- Modify: `src/gui.tsx`, `src/gui/api.ts`

- [ ] **Step 1: Écrire l'éditeur**

Liste de lignes : nom (`ui.TextInput`), modèle (`ui.Select` alimenté par `config.models`), variant (`ui.Select` limité aux `variants` du modèle, avec une option « aucun » quand la liste est vide), `usd` replié derrière un bouton « prix ». Boutons monter/descendre/supprimer, bouton ajouter. Avertissement visible sous 2 paliers ou si un nom est dupliqué.

- [ ] **Step 2: Valider côté écran avant envoi**

Chaque ligne produit un `Tier` ; l'écran bloque le bouton Enregistrer si un modèle est vide, si le variant ne fait pas partie des `variants` du modèle, ou si les noms sont dupliqués. Le serveur reste l'autorité (il revalide).

- [ ] **Step 3: Vérifier manuellement** — changer le variant du palier `quick` de `low` à `high`, enregistrer, vérifier le fichier puis une requête `opencode-go/auto` qui sert bien `glm-5.3-flash#high` (journal de décisions).

- [ ] **Step 4: Commit** — `git commit -m "feat: tier table editor in settings"`

---

### Task 8: Écran — classifieur, cache, avancé

**Files:**
- Create: `src/gui/advanced.tsx`
- Modify: `src/gui.tsx`

- [ ] **Step 1: Écrire les sections**

Classifieur : `ui.Select` des trois modèles connus + `ui.TextInput` libre, bouton **Tester** qui appelle `probeClassifier` et affiche latence ou erreur. Cache & descente : `minTokens`, `minTierDelta`, `maxPenaltyUsd`, `downgradeDelta`, `fallbackTier` (select des paliers). Avancé : `kindMinimumTier` (une ligne par nature de tâche) et `providers` en lecture seule avec la mention « redémarrage requis ».

- [ ] **Step 2: Vérifier manuellement** — le bouton Tester rapporte une latence ; modifier `fallbackTier` puis vérifier une session `shadow` sans décision qui sert le nouvel palier.

- [ ] **Step 3: Commit** — `git commit -m "feat: classifier, cache and advanced settings"`

---

### Task 9: Documentation et vérification finale

**Files:**
- Modify: `README.md`, `README.fr.md`, `docs/superpowers/specs/2026-11-29-gui-settings-design.md` (statut)

- [ ] **Step 1: Mettre à jour les deux README**

Section « Configuration » : le fichier est la seule source, capture de l'emplacement (`Settings > Tier Router`), migration des options, `dist` committé, `bun run build` obligatoire après une modification de l'écran, limites (Desktop/web, API GUI expérimentale).

- [ ] **Step 2: Vérifier de bout en bout**

`bun test`, `bunx tsc --noEmit`, `bun run build`, `bun test test/dist.test.ts`, une requête `opencode-go/auto` réelle, et la page web ouverte.

- [ ] **Step 3: Commit** — `git commit -m "docs: single-source configuration and the settings screen"`
