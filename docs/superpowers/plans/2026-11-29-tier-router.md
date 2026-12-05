# opencode-tier-router Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An OpenCode V2 plugin that routes each request of an `auto` session to the `(model, variant)` pair of the tier that Jev deems necessary, under budget and cache constraints.

**Architecture:** An `auto` model is added to the `opencode-go` provider; the `experimental.model.resolve` hook replaces it with the real model of the decided tier. The decision = Jev (`opencode/jev-1.14` via `ctx.experimental.generate.decisions`) → composition with `kindMinimumTier` → capacity guard → budget policy → cache policy → stickiness. State lives in memory per session; spend in a machine JSONL ledger.

**Tech Stack:** TypeScript run directly by Bun (no build), `@opencode/plugin@2.4.2`, `bun test`, `node:fs`.

**Spec:** `docs/superpowers/specs/2026-11-29-tier-router-design.md`

## Global Constraints

- OpenCode V2 ≥ 2.0.18; Promise plugin (`Plugin.define`), no V1 API.
- Default target provider: `opencode-go`; `opencode` supported by configuration.
- Jev: `opencode/jev-1.14`, fallback `opencode/jev-1.13` if 1.14 fails.
- No runtime dependency beyond `@opencode/plugin` and Node modules.
- No prompt content, tool output or credential in the logs.
- A Jev failure never blocks the request: heuristic fallback then current tier.
- Default table (6 tiers): `quick`=glm-5.3-flash#low, `light`=deepseek-v4.1-flash#low, `standard`=mimo-v2.6-pro (variant null), `pro`=qwen4-max#high, `strong`=kimi-k3.1-pro#high, `max`=gemini-4-argon#high.
- Prices read from `model.cost[0]` (`input`, `output`, `cache.read`, `cache.write`, in $/M tokens).

## Review Focus

- Context approaching the limit: a descent to a model with a smaller window must be refused (capacity guard), not cause silent truncation.
- Jev answer out of bounds (negative score, unknown level, reconfigured tiers): the hook must never throw, the request must go out on the current tier.
- Several projects loaded in parallel: the same spend must not be counted twice, otherwise the budget floor triggers too early.
- `auto` session in `shadow` without sticky state (first request, after restart): must serve the fallback tier, not throw.
- Variant requested absent from the model (catalog updated): request refused with 400 by the provider if we do not validate at load.

---

### Task 1: Plugin skeleton and `auto` alias

**Files:**
- Create: `package.json`, `tsconfig.json`, `index.ts`
- Create: `src/alias.ts`
- Create: `test/alias.test.ts`
- Modify: `~/.config/opencode/opencode.json` (add the plugin, empty options)

**Interfaces:**
- Produces: `registerAlias(ctx: Pick<Context,"model">, options: { providers: string[]; aliasID: string; sourceModelID: string }): Promise<void>`
- Produces: `export default Plugin.define({ id: "tier-router", setup })` in `index.ts`.

- [ ] **Step 1: Create the skeleton**

`package.json`: `{ "name": "opencode-tier-router", "private": true, "type": "module", "scripts": { "test": "bun test" }, "devDependencies": { "@opencode/plugin": "2.4.2", "typescript": "^5.9.0" } }`.
`tsconfig.json`: `module: "ESNext"`, `moduleResolution: "bundler"`, `target: "ESNext"`, `strict: true`, `noEmit: true`, `types: ["bun-types"]`, `include: ["index.ts", "src/**/*.ts", "test/**/*.ts"]`.
Then `git init` (if the directory is not already a repository) and `bun install` in the plugin directory.

- [ ] **Step 2: Write the alias test**

```ts
// test/alias.test.ts
import { expect, test } from "bun:test";
import { registerAlias } from "../src/alias";

test("ajoute un modèle auto qui hérite des limites du modèle source", async () => {
  const calls: Array<[string, string, (m: any) => void]> = [];
  const ctx = { model: { transform: async (cb: any) => {
    cb({ get: (p: string, m: string) => ({ id: m, providerID: p, limit: { context: 1_000_000, output: 131_072 }, capabilities: { tools: true, input: ["text", "image"], output: ["text"] }, variants: [{ id: "low" }] }),
      update: (p: string, m: string, f: any) => calls.push([p, m, f]) });
  } } };
  await registerAlias(ctx as any, { providers: ["opencode-go"], aliasID: "auto", sourceModelID: "glm-5.3-flash" });
  expect(calls).toHaveLength(1);
  expect(calls[0][0]).toBe("opencode-go");
  expect(calls[0][1]).toBe("auto");
  const model: any = {};
  calls[0][2](model);
  expect(model.name).toBe("Auto (tier router)");
  expect(model.limit).toEqual({ context: 1_000_000, output: 131_072 });
  expect(model.capabilities.input).toEqual(["text"]);
});
```

- [ ] **Step 3: Run the test, verify the failure**

Run: `bun test test/alias.test.ts`
Expected: FAIL, `Cannot find module '../src/alias'`.

- [ ] **Step 4: Implement `registerAlias`**

In `src/alias.ts`, a single transform: for each provider, `editor.get(providerID, sourceModelID)`, then `editor.update(providerID, aliasID, (m) => { m.name = "Auto (tier router)"; m.limit = { ...source.limit }; m.capabilities = { tools: true, input: ["text"], output: ["text"] }; m.variants = []; })`. If the source model is absent, throw `Error("tier-router: source model <id> not found in <provider>")`.

- [ ] **Step 5: Verify the test**

Run: `bun test test/alias.test.ts` → PASS.

- [ ] **Step 6: Wire `index.ts` and declare the plugin**

`index.ts`: `Plugin.define({ id: "tier-router", async setup(ctx) { await registerAlias(ctx, { providers: (ctx.options.providers as string[]) ?? ["opencode-go"], aliasID: "auto", sourceModelID: (ctx.options.sourceModelID as string) ?? "glm-5.3-flash" }); } })`.
Add to `~/.config/opencode/opencode.json`: `{ "package": "./plugins/tier-router", "options": { "providers": ["opencode-go"] } }` (directory `~/.config/opencode/plugins/tier-router/`).

- [ ] **Step 7: Verify for real that the model appears**

Run: `opencode models | grep 'opencode-go/auto'`
Expected: a line `opencode-go/auto`. If absent, inspect `~/.local/share/opencode/log/opencode.log` (transform errors are logged there) and fix before continuing — **the whole rest depends on it**.

- [ ] **Step 8: Commit**

```bash
git add -A && git commit -m "feat: register auto alias model on managed provider"
```

---

### Task 2: Configuration and tier validation

**Files:**
- Create: `src/types.ts`, `src/config.ts`
- Create: `test/config.test.ts`

**Interfaces:**
- Produces: `type TaskKind = "plan"|"implement"|"debug"|"refactor"|"review"|"explain"|"chat"`
- Produces: `interface Tier { name: string; model: string; variant: string | null }`
- Produces: `interface RouterConfig { providers: string[]; mode: "auto"|"shadow"|"off"; tiers: Tier[]; classifier: { model: string; timeoutMs: number; minPromptChars: number; confidenceThreshold: number }; kindMinimumTier: Partial<Record<TaskKind,string>>; budget: { dailyUsd?: number; monthlyUsd?: number; softRatio: number; hardRatio: number }; cache: { minTokens: number; minTierDelta: number; maxPenaltyUsd: number }; downgradeDelta: number; fallbackTier: string; decisionsLogPath: string; ledgerPath: string }`
- Produces: `parseConfig(options: unknown): { config: RouterConfig; warnings: string[] }`
- Produces: `validateTiers(tiers: Tier[], catalog: Map<string, { variants: string[] }>, explicit: boolean): { tiers: Tier[]; warnings: string[] }`

- [ ] **Step 1: Write the configuration tests**

```ts
test("applique la table par défaut à 6 paliers", () => {
  const { config } = parseConfig({});
  expect(config.tiers.map((t) => t.name)).toEqual(["quick","light","standard","pro","strong","max"]);
  expect(config.tiers[2]).toEqual({ name: "standard", model: "mimo-v2.6-pro", variant: null });
});
test("écarte un palier dont le modèle ou le variant est inconnu (défaut)", () => {
  const catalog = new Map([["glm-5.3-flash", { variants: ["low","high","max"] }], ["deepseek-v4.1-flash", { variants: ["low","high","max"] }]]);
  const { tiers, warnings } = validateTiers(parseConfig({}).config.tiers, catalog, false);
  expect(tiers.map((t) => t.name)).toEqual(["quick","light"]);
  expect(warnings.some((w) => w.includes("standard"))).toBe(true);
});
test("refuse une table explicite invalide", () => {
  expect(() => validateTiers([{ name: "x", model: "nope", variant: null }], new Map(), true)).toThrow(/nope/);
});
test("refuse variant null si le modèle expose des efforts", () => {
  const catalog = new Map([["qwen4-max", { variants: ["low","high","xhigh"] }]]);
  expect(() => validateTiers([{ name: "x", model: "qwen4-max", variant: null }], catalog, true)).toThrow(/variant/);
});
test("refuse moins de 2 paliers valides", () => {
  expect(() => validateTiers([{ name: "x", model: "glm-5.3-flash", variant: "low" }], new Map([["glm-5.3-flash", { variants: ["low"] }]]), false)).toThrow(/2 paliers/);
});
```

- [ ] **Step 2: Run, see it fail** — `bun test test/config.test.ts` → missing module.

- [ ] **Step 3: Implement `src/types.ts` and `src/config.ts`**

`parseConfig` merges the defaults (table above, `mode: "auto"`, `timeoutMs: 900`, `minPromptChars: 12`, `confidenceThreshold: 0.34`, `softRatio: 0.7`, `hardRatio: 0.9`, `minTokens: 20_000`, `minTierDelta: 1`, `maxPenaltyUsd: 0.05`, `downgradeDelta: 1`, `fallbackTier: "quick"`, paths under `~/.local/share/opencode/tier-router/`) with `options`, without external dependency. Invalid types → `TypeError` naming the key.
`validateTiers(tiers, catalog, explicit)`: `explicit = true` when the user provides `tiers` → any invalid entry throws; otherwise entry discarded + warning. `variant: null` refused if `catalog.get(model).variants.length > 0`.

- [ ] **Step 4: Verify** — `bun test test/config.test.ts` → PASS.

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: tier config with catalog validation"`

---

### Task 3: Heuristic classifier

**Files:**
- Create: `src/heuristic.ts`
- Create: `test/heuristic.test.ts`

**Interfaces:**
- Produces: `interface Signals { promptText: string | null; contextTokens: number; lastCachedTokens: number; recentErrors: number }`
- Produces: `classifyHeuristically(signals: Signals, tierCount: number): { index: number; kind: TaskKind; confidence: number }`

- [ ] **Step 1: Write the tests**

```ts
test("une demande courte de renommage reste au palier 0", () => {
  expect(classifyHeuristically({ promptText: "renomme foo en bar", contextTokens: 8_000, lastCachedTokens: 0, recentErrors: 0 }, 6).index).toBe(0);
});
test("un plantage de test pousse au palier médian", () => {
  const r = classifyHeuristically({ promptText: "le test vitest échoue avec une race condition dans le scheduler", contextTokens: 60_000, lastCachedTokens: 0, recentErrors: 2 }, 6);
  expect(r.index).toBeGreaterThanOrEqual(2);
  expect(r.kind).toBe("debug");
});
test("une demande d'architecture atteint le haut de l'échelle", () => {
  const r = classifyHeuristically({ promptText: "conçois l'architecture du cache distribué et le plan de migration", contextTokens: 120_000, lastCachedTokens: 0, recentErrors: 0 }, 6);
  expect(r.index).toBeGreaterThanOrEqual(4);
  expect(r.kind).toBe("plan");
});
test("le résultat est toujours dans les bornes", () => {
  for (const n of [2, 6, 9]) {
    const r = classifyHeuristically({ promptText: "x".repeat(100_000), contextTokens: 10, lastCachedTokens: 0, recentErrors: 9 }, n);
    expect(r.index).toBeGreaterThanOrEqual(0);
    expect(r.index).toBeLessThan(n);
  }
});
```

- [ ] **Step 2: Run, see it fail** — `bun test test/heuristic.test.ts` → missing module.

- [ ] **Step 3: Implement**

Bounded additive score: keywords (`architecture|plan|conçois|migration` +3; `debug|échoue|error|race|trace|crash` +2; `refactor|nettoie` +1; `explique|explain` 0; otherwise +0), prompt length (>1,200 chars +1), context ratio (>40k +1, >150k +2), recent errors (+1 if ≥1). `kind` = first recognized keyword, `chat` otherwise. `index = clamp(floor(score / max(1, 4) * (tierCount - 1)), 0, tierCount - 1)`, `confidence: 0.3` fixed.

- [ ] **Step 4: Verify** — PASS.

- [ ] **Step 5: Commit** — `git commit -m "feat: local heuristic classifier fallback"`

---

### Task 4: Jev classifier

**Files:**
- Create: `src/jev.ts`
- Create: `test/jev.test.ts`

**Interfaces:**
- Consumes: `RouterConfig.classifier`, `Tier[]`
- Produces: `buildQuestions(tiers: Tier[]): DecisionQuestion[]` (4 questions: `task_kind`, `complexity`, `deep_reasoning`, `deserved_tier`)
- Produces: `buildInput(signals: Signals & { turns: string[]; spendTodayUsd: number }): DecisionPart[]`
- Produces: `interpret(result: { answers: DecisionAnswer[]; cost?: number }, tiers: Tier[]): { index: number; kind: TaskKind; confidence: number; costUsd: number } | null`
- Produces: `askJev(deps: { decisions: (input: any) => Promise<any>; config: RouterConfig }, input: { signals; turns; spendTodayUsd }): Promise<{ index: number; kind: TaskKind; confidence: number; costUsd: number } | null>`

- [ ] **Step 1: Write the tests**

```ts
test("les niveaux de deserved_tier sont les noms de paliers", () => {
  const q = buildQuestions(parseConfig({}).config.tiers).find((x) => x.name === "deserved_tier");
  expect(q?.levels?.map((l: any) => l.label)).toEqual(["quick","light","standard","pro","strong","max"]);
});
test("interprète un score 3.4 comme l'index 3", () => {
  const tiers = parseConfig({}).config.tiers;
  const r = interpret({ answers: [
    { type: "choice", name: "task_kind", choice: "debug", probabilities: [], confidence: 0.9 },
    { type: "score", name: "deserved_tier", score: 3.4, probabilities: [], confidence: 0.8 },
  ], cost: 0.0002 }, tiers);
  expect(r).toEqual({ index: 3, kind: "debug", confidence: 0.8, costUsd: 0.0002 });
});
test("score hors bornes est ramené dans l'échelle", () => {
  const tiers = parseConfig({}).config.tiers;
  expect(interpret({ answers: [{ type: "score", name: "deserved_tier", score: 99, probabilities: [], confidence: 0.5 }] }, tiers)?.index).toBe(5);
});
test("une réponse inexploitable donne null", () => {
  expect(interpret({ answers: [{ type: "error", name: "deserved_tier" }] }, parseConfig({}).config.tiers)).toBeNull();
});
test("une erreur de transport donne null sans lever", async () => {
  const r = await askJev({ decisions: async () => { throw new Error("timeout"); }, config: parseConfig({}).config }, { signals: { promptText: "x".repeat(20), contextTokens: 0, lastCachedTokens: 0, recentErrors: 0 }, turns: [], spendTodayUsd: 0 });
  expect(r).toBeNull();
});
```

- [ ] **Step 2: Run, see it fail** — missing module.

- [ ] **Step 3: Implement**

`buildQuestions`: `task_kind` (choice, 7 values), `complexity` (score, 5 levels `trivial|moderate|substantial|hard|architectural`), `deep_reasoning` (predicate, criteria true/false), `deserved_tier` (score, levels = tier names).
`buildInput`: one `text` per turn bounded to 2,000 chars, a final short-context `text` `model=<id>; contexte≈<n> tokens; dépense jour=<x> USD`. Never tool output.
`askJev`: `Promise.race` between the call and a timeout of `config.classifier.timeoutMs`; first attempt `config.classifier.model`, fallback `opencode/jev-1.13` if the error mentions the model; return `null` on any exception or timeout.

- [ ] **Step 4: Verify** — PASS.

- [ ] **Step 5: Commit** — `git commit -m "feat: jev classifier via opencode decision models"`

---

### Task 5: Decision policy

**Files:**
- Create: `src/policy.ts`
- Create: `test/policy.test.ts`

**Interfaces:**
- Consumes: `Tier[]`, `RouterConfig`, `Signals`, `classifyHeuristically`, `askJev` result
- Produces: `interface TierInfo { index: number; tier: Tier; price: Price; context: number; output: number }`
- Produces: `interface SessionState { index: number; model: string; variant: string | null; turn: number; forcedTier?: string }`
- Produces: `interface Spend { todayUsd: number; monthUsd: number }`
- Produces: `decide(input: { config: RouterConfig; tiers: TierInfo[]; decision: { index: number; kind: TaskKind; confidence: number } | null; state: SessionState; spend: Spend; signals: Signals; isNewTurn: boolean; outputTokens: number }): { index: number; reason: string; source: "jev"|"heuristic"|"sticky"|"forced"|"fallback"|"budget"|"cache"|"capacity"|"tiny" }`

- [ ] **Step 1: Write the tests**

```ts
const tiers = () => [
  { index: 0, tier: { name: "quick", model: "glm-5.3-flash", variant: "low" }, price: { input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite: 0 }, context: 1e6, output: 131_072 },
  { index: 1, tier: { name: "pro", model: "qwen4-max", variant: "high" }, price: { input: 1.5, output: 4.5, cacheRead: 0.075, cacheWrite: 1.875 }, context: 1e6, output: 262_144 },
  { index: 2, tier: { name: "max", model: "gemini-4-argon", variant: "high" }, price: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 }, context: 1e6, output: 65_536 },
];
const base = { config: parseConfig({}).config, tiers: tiers(), state: { index: 0, model: "glm-5.3-flash", variant: "low", turn: 0 }, spend: { todayUsd: 0, monthUsd: 0 }, signals: { promptText: "implémente le endpoint", contextTokens: 10_000, lastCachedTokens: 0, recentErrors: 0 }, isNewTurn: true, outputTokens: 4_000 };

test("monte immédiatement vers le palier décidé", () => {
  expect(decide({ ...base, decision: { index: 2, kind: "implement", confidence: 0.8 } })).toEqual({ index: 2, reason: "jev", source: "jev" });
});
test("ne descend pas dans le même tour", () => {
  expect(decide({ ...base, state: { ...base.state, index: 2, model: "gemini-4-argon" }, isNewTurn: false, decision: { index: 0, kind: "chat", confidence: 0.9 } }).index).toBe(2);
});
test("refuse un palier dont la sortie max est insuffisante", () => {
  const d = decide({ ...base, outputTokens: 100_000, decision: { index: 2, kind: "implement", confidence: 0.9 } });
  expect(d.index).toBe(1);
  expect(d.source).toBe("capacity");
});
test("le plancher hardRatio impose le palier le moins cher", () => {
  const cfg = { ...base.config, budget: { dailyUsd: 1, softRatio: 0.7, hardRatio: 0.9 } };
  const d = decide({ ...base, config: cfg, spend: { todayUsd: 0.95, monthUsd: 0 }, decision: { index: 2, kind: "implement", confidence: 0.9 } });
  expect(d.index).toBe(0);
  expect(d.source).toBe("budget");
});
test("sous softRatio, refuse un palier dont l'appel estimé dépasse la marge", () => {
  const cfg = { ...base.config, budget: { dailyUsd: 1, softRatio: 0.7, hardRatio: 0.9 } };
  const d = decide({ ...base, config: cfg, spend: { todayUsd: 0.69, monthUsd: 0 }, decision: { index: 2, kind: "implement", confidence: 0.9 }, signals: { ...base.signals, contextTokens: 200_000 } });
  expect(d.index).toBeLessThan(2);
});
test("un cache chaud bloque un changement pour un seul cran", () => {
  const d = decide({ ...base, state: { ...base.state, index: 1, model: "qwen4-max" }, signals: { ...base.signals, lastCachedTokens: 80_000 }, isNewTurn: true, decision: { index: 2, kind: "debug", confidence: 0.9 } });
  expect(d.index).toBe(1);
  expect(d.source).toBe("cache");
});
test("confiance faible : garde l'état courant", () => {
  const d = decide({ ...base, state: { ...base.state, index: 1, model: "qwen4-max" }, decision: { index: 0, kind: "chat", confidence: 0.2 } });
  expect(d.index).toBe(1);
  expect(d.source).toBe("sticky");
});
test("un forçage prime sur Jev mais pas sur le plancher budget", () => {
  const forced = { ...base.state, forcedTier: "max" };
  expect(decide({ ...base, state: forced, decision: null }).index).toBe(2);
  const cfg = { ...base.config, budget: { dailyUsd: 1, softRatio: 0.7, hardRatio: 0.9 } };
  expect(decide({ ...base, config: cfg, state: forced, decision: null, spend: { todayUsd: 0.95, monthUsd: 0 } }).index).toBe(0);
});
test("decision null retombe sur l'état courant, jamais sur un index hors bornes", () => {
  const d = decide({ ...base, state: { ...base.state, index: 99 }, decision: null });
  expect(d.index).toBeGreaterThanOrEqual(0);
  expect(d.index).toBeLessThan(base.tiers.length);
});
```

- [ ] **Step 2: Run, see it fail** — missing module.

- [ ] **Step 3: Implement `decide`**

Strict order: (1) clamp the state; (2) `forcedTier` override; (3) confidence < threshold → current state (`sticky`); (4) `kindMinimumTier` then upper bound; (5) capacity (`output`/`context`) → cheapest admissible tier (`capacity`); (6) hardRatio → index 0 (`budget`); (7) softRatio → descend to the tier whose `estimateCallUsd` fits within the margin (`budget`); (8) stickiness: immediate upgrade, downgrade only if `isNewTurn` and `state - decision >= downgradeDelta` otherwise `sticky`; (9) cache: if `lastCachedTokens >= minTokens`, accept a change only if `|Δ|>= minTierDelta` and `saving > maxPenaltyUsd` otherwise `cache`. `estimateCallUsd(price, inputTokens, outputTokens) = (inputTokens * price.input + outputTokens * price.output) / 1e6`.
Default `kindMinimumTier`: `{ plan: "pro", review: "pro", debug: "standard", implement: "standard" }`.

- [ ] **Step 4: Verify** — PASS.

- [ ] **Step 5: Commit** — `git commit -m "feat: decision policy with budget, capacity and cache guards"`

---

### Task 6: Machine spend ledger

**Files:**
- Create: `src/spend.ts`
- Create: `test/spend.test.ts`

**Interfaces:**
- Produces: `interface SpendLedger { record(entry: { id: string; at: number; costUsd: number }): void; snapshot(now?: number): Spend; }`
- Produces: `openLedger(path: string): Promise<SpendLedger>` (reads the existing JSONL, deduplicates by `id`, append)
- Produces: `dayKey(ts: number): string` (local `YYYY-MM-DD`), `monthKey(ts: number): string` (local `YYYY-MM`)

- [ ] **Step 1: Write the tests**

```ts
test("déduplique par identifiant de message", async () => {
  const path = `${tmpdir()}/spend-${Date.now()}.jsonl`;
  const l = await openLedger(path);
  l.record({ id: "msg_1", at: Date.now(), costUsd: 0.5 });
  l.record({ id: "msg_1", at: Date.now(), costUsd: 0.5 });
  expect(l.snapshot().todayUsd).toBeCloseTo(0.5);
});
test("relit le journal au démarrage", async () => {
  const path = `${tmpdir()}/spend-${Date.now()}-b.jsonl`;
  const a = await openLedger(path);
  a.record({ id: "msg_a", at: Date.now(), costUsd: 0.25 });
  const b = await openLedger(path);
  expect(b.snapshot().todayUsd).toBeCloseTo(0.25);
});
test("ignore les entrées d'un autre jour pour le total du jour", async () => {
  const path = `${tmpdir()}/spend-${Date.now()}-c.jsonl`;
  const l = await openLedger(path);
  l.record({ id: "old", at: Date.now() - 3 * 86_400_000, costUsd: 9 });
  expect(l.snapshot().todayUsd).toBe(0);
  expect(l.snapshot().monthUsd).toBeGreaterThanOrEqual(0);
});
```

- [ ] **Step 2: Run, see it fail** — missing module.

- [ ] **Step 3: Implement**

Immediate `appendFileSync` (one line per step, no buffer), in-memory `Set` of ids, aggregates recomputed on each read over the day/month entries. Create the parent directory if absent. Invalid line → ignored (a corrupted ledger must not prevent startup).

- [ ] **Step 4: Verify** — PASS.

- [ ] **Step 5: Commit** — `git commit -m "feat: machine-wide spend ledger with dedup"`

---

### Task 7: Hook wiring

**Files:**
- Create: `src/router.ts`, `src/log.ts`
- Create: `test/router.test.ts`
- Modify: `index.ts`

**Interfaces:**
- Consumes: everything above.
- Produces: `interface RouterDeps { config: RouterConfig; tiers: TierInfo[]; ledger: SpendLedger; askJev: (input: any) => Promise<any>; readTurns: (sessionID: string) => Promise<string[]>; cachedTokens: (sessionID: string) => number; log: (event: Record<string, unknown>) => void; now?: () => number }`
- Produces: `createRouter(deps: RouterDeps): { onModelResolve(event: { sessionID: string; kind: string; model: Model.Ref }): Promise<void>; onPrompt(event: { sessionID: string }): void; setForced(sessionID: string, tier: string | null): void; status(sessionID: string): { index: number; tier: Tier; wouldTier?: Tier; spend: Spend; mode: string } | undefined }`
- Produces (test helper): `fakeDeps(opts: { jev: { index: number; kind: TaskKind; confidence: number } | null; throws?: boolean; mode?: string; log?: (e: unknown) => void })` in `test/helpers.ts`, exposing `calls` (number of Jev calls), `readTurns` returning `["implémente le endpoint"]`, `cachedTokens` returning 0.

- [ ] **Step 1: Write the router tests**

```ts
test("remplace auto par le palier décidé", async () => {
  const r = createRouter({ ...fakeDeps({ jev: { index: 3, kind: "implement", confidence: 0.9 } }) });
  const event = { sessionID: "ses_1", kind: "primary", model: { providerID: "opencode-go", id: "auto" } };
  await r.onModelResolve(event as any);
  expect(event.model).toEqual({ providerID: "opencode-go", id: "qwen4-max", variant: "high" });
});
test("en shadow, sert le palier de repli et n'applique pas la décision", async () => {
  const r = createRouter({ ...fakeDeps({ jev: { index: 4, kind: "debug", confidence: 0.9 }, mode: "shadow" }) });
  const event = { sessionID: "ses_2", kind: "primary", model: { providerID: "opencode-go", id: "auto" } };
  await r.onModelResolve(event as any);
  expect(event.model.id).toBe("glm-5.3-flash");
  expect(r.status("ses_2")?.wouldTier?.name).toBe("strong");
});
test("ne touche jamais un modèle qui n'est pas auto", async () => {
  const r = createRouter({ ...fakeDeps({ jev: { index: 4, kind: "plan", confidence: 0.9 } }) });
  const event = { sessionID: "ses_3", kind: "primary", model: { providerID: "opencode-go", id: "kimi-k3.1-pro" } };
  await r.onModelResolve(event as any);
  expect(event.model).toEqual({ providerID: "opencode-go", id: "kimi-k3.1-pro" });
});
test("une panne Jev laisse la requête partir sur l'état courant", async () => {
  const r = createRouter({ ...fakeDeps({ jev: null, throws: true }) });
  const event = { sessionID: "ses_4", kind: "primary", model: { providerID: "opencode-go", id: "auto" } };
  await expect(r.onModelResolve(event as any)).resolves.toBeUndefined();
  expect(event.model.id).toBe("glm-5.3-flash");
});
test("compaction et generate vont au palier le moins cher", async () => {
  const r = createRouter({ ...fakeDeps({ jev: { index: 5, kind: "plan", confidence: 0.9 } }) });
  for (const kind of ["compaction", "generate"]) {
    const event = { sessionID: "ses_5", kind, model: { providerID: "opencode-go", id: "auto" } };
    await r.onModelResolve(event as any);
    expect(event.model.id).toBe("glm-5.3-flash");
  }
});
test("prompt très court : pas d'appel Jev", async () => {
  const deps = fakeDeps({ jev: { index: 5, kind: "chat", confidence: 0.9 } });
  const r = createRouter(deps);
  await r.onModelResolve({ sessionID: "ses_6", kind: "primary", model: { providerID: "opencode-go", id: "auto" } } as any);
  expect(deps.calls).toBe(0);
});
test("écrit une décision exploitable dans le journal", async () => {
  const lines: string[] = [];
  const r = createRouter({ ...fakeDeps({ jev: { index: 2, kind: "refactor", confidence: 0.7 }, log: (e) => lines.push(JSON.stringify(e)) }) });
  await r.onModelResolve({ sessionID: "ses_7", kind: "primary", model: { providerID: "opencode-go", id: "auto" } } as any);
  const entry = JSON.parse(lines.at(-1)!);
  expect(entry).toMatchObject({ sessionID: "ses_7", kind: "primary", source: "jev", tier: "standard", model: "mimo-v2.6-pro", variant: null });
  expect(JSON.stringify(entry)).not.toContain("promptText");
});
```

- [ ] **Step 2: Run, see it fail** — missing module.

- [ ] **Step 3: Implement `router.ts`**

`onModelResolve`: if `model.id !== aliasID` → return. `kind === "compaction" || "title" || "generate"` → index 0 directly (without Jev). Otherwise: shortcuts (`minPromptChars`, slash command, ack) → current state; fetch the turns via `deps.readTurns(sessionID)` (injected); `askJev` (or heuristic); `decide`; in `auto`, `event.model = { providerID, id: tier.model, variant: tier.variant ?? undefined }`; in `shadow`, keep the current state as the served model and expose `wouldTier`. Any exception caught: keep the current state and log `source: "error"`. `onPrompt` increments `state.turn` (allows the downgrade). `status` returns the current state.
The classifier cost is added to the ledger with a synthetic id `classifier:<sessionID>:<timestamp>` and a cap of `0.0005` USD per call so that a looping classifier cannot drain the budget.

- [ ] **Step 4: Wire into `index.ts`**

`setup(ctx)`: `parseConfig(ctx.options)` → `validateTiers` with the catalog built from `await ctx.model.list(providerID)` (`variants.map(v => v.id)`, `limit`, `cost[0]`) → `openLedger` → `createRouter` → `ctx.session.hook("experimental.model.resolve", r.onModelResolve, { providerID })` (one hook per provider) → `ctx.session.hook("prompt", ...)` → subscription `ctx.event.subscribe({ types: ["session.step.ended"] })` that feeds the ledger with `data.cost`, `data.assistantMessageID`, and records `lastCachedTokens` per session from `data.tokens`. Return the cleanup function (abort of the subscription).
`readTurns(sessionID)`: `ctx.session.context({ sessionID })`, keep the last 3 `user`/`assistant` messages, extract the `text` parts, truncate each turn to 2,000 characters, never read the `tool` parts. `cachedTokens(sessionID)`: value of the last `session.step.ended` for this session (`tokens.cache?.read ?? 0`).

- [ ] **Step 5: Verify** — `bun test` → all PASS.

- [ ] **Step 6: Commit** — `git commit -m "feat: route auto requests through jev-decided tiers"`

---

### Task 8: Control command and tool

**Files:**
- Create: `src/control.ts`
- Create: `test/control.test.ts`
- Modify: `index.ts`

**Interfaces:**
- Produces: `formatStatus(s: { index: number; tier: Tier; wouldTier?: Tier; spend: Spend; mode: string }): string`
- Produces: `createControl(deps: { router: ReturnType<typeof createRouter>; config: RouterConfig })` → `{ command: { name: "tier-router"; description: string; execute(input: { sessionID: string; prompt: { text: string } }): Promise<void> }; tool: { name: "tier_router"; description: string; input: unknown; execute(input: { tier: string | null }, ctx: { sessionID: string }): Promise<{ content: string }> } }`

- [ ] **Step 1: Write the tests**

```ts
test("le statut affiche palier, mode et dépense du jour", () => {
  const s = formatStatus({ index: 2, tier: { name: "standard", model: "mimo-v2.6-pro", variant: null }, spend: { todayUsd: 0.42, monthUsd: 3.1 }, mode: "auto" });
  expect(s).toContain("standard");
  expect(s).toContain("mimo-v2.6-pro");
  expect(s).toContain("0.42");
  expect(s).toContain("auto");
});
test("en shadow, le statut montre aussi la décision non appliquée", () => {
  const s = formatStatus({ index: 0, tier: { name: "quick", model: "glm-5.3-flash", variant: "low" }, wouldTier: { name: "strong", model: "kimi-k3.1-pro", variant: "high" }, spend: { todayUsd: 0, monthUsd: 0 }, mode: "shadow" });
  expect(s).toContain("would: strong");
});
test("forcer un palier inconnu renvoie une erreur lisible", async () => {
  const c = createControl({ router: fakeRouter(), config: parseConfig({}).config });
  await expect(c.tool.execute({ tier: "nope" }, { sessionID: "ses_1" })).rejects.toThrow(/unknown tier/);
});
test("forcer null libère le forçage", async () => {
  const router = fakeRouter();
  const c = createControl({ router, config: parseConfig({}).config });
  expect(await c.tool.execute({ tier: null }, { sessionID: "ses_1" })).toEqual({ content: expect.stringContaining("released") });
});
```

- [ ] **Step 2: Run, see it fail** — missing module.

- [ ] **Step 3: Implement and wire**

`ctx.command.transform((editor) => editor.add({ name: "tier-router", description: "Show tier routing status", execute: async ({ sessionID, prompt }) => { /* `last` sub-command read from the log, otherwise status */ } }))` and `ctx.tool.transform((editor) => editor.add({ name: "tier_router", description: "Force or release a routing tier for this session", input: { type: "object", properties: { tier: { type: ["string","null"] } }, required: ["tier"], additionalProperties: false }, execute: async ({ tier }, context) => ... }))`.

- [ ] **Step 4: Verify** — PASS.

- [ ] **Step 5: Commit** — `git commit -m "feat: status command and tier override tool"`

---

### Task 9: End-to-end verification

**Files:**
- Modify: none (verification); `README.md` (measurement results)

- [ ] **Step 1: Shadow mode**

Set `"mode": "shadow"` in the plugin options, then:
`opencode run -m opencode-go/auto --format json "explique en une phrase ce que fait le fichier index.ts"`
Expected: a response produced by `glm-5.3-flash` (fallback tier), and a line in `~/.local/share/opencode/tier-router/decisions.jsonl` with `wouldRouteTo` non-null.

- [ ] **Step 2: Per-variant cache measurement**

Two identical requests on `opencode-go/glm-5.3-flash#low` in the same session (the second must report `cacheRead` tokens > 0), then a third on `#max`. Record `tokens.cacheRead` of each step via the spend ledger or the messages. Note in `README.md`: "the cache survives/does not survive the variant change". If yes, relax the guard for variant changes only (`src/policy.ts`, + a dedicated test).

- [ ] **Step 3: Auto mode**

Switch back to `"mode": "auto"`, rerun a real implementation request. Expected: the assistant message carries the decided tier's model (`opencode run -m opencode-go/auto --format json "..."` then check `model.id` in the output), and the log shows `source: "jev"`.

- [ ] **Step 4: Budget**

Simulate an overrun: write an entry of 0.95 USD for the day into the ledger with `"dailyUsd": 1`, rerun a demanding request. Expected: model served = `glm-5.3-flash`, log `source: "budget"`. Then delete the entry.

- [ ] **Step 5: Non-regression**

`opencode run -m opencode-go/kimi-k3.1-pro "dis bonjour"` → no routing (the log must receive nothing for this session), model unchanged.

- [ ] **Step 6: Commit** — `git commit -m "docs: end-to-end verification notes"`

---

### Task 10: README and installation

**Files:**
- Create: `README.md`
- Modify: `~/.config/opencode/opencode.json` (final options)

- [ ] **Step 1: Write the README**

Sections: what the plugin does and does not do (no cross-provider routing); installation (directory + `plugins` entry); table of the 6 tiers with real prices and justification; all options with default values; the 3 modes; how to read `decisions.jsonl`; cache measurement results; limitations (experimental, cache invalidated on model change, mandatory `auto` alias).

- [ ] **Step 2: Final config**

Retained options: `mode: "auto"`, `providers: ["opencode-go"]`, `budget: { dailyUsd: 5, monthlyUsd: 100 }`, `classifier: { timeoutMs: 900 }`. Check that `opencode.json` remains valid (`opencode models` runs without error) and that the plugin loads (log without `tier-router` in error).

- [ ] **Step 3: Commit** — `git commit -m "docs: readme and final configuration"`
