# Cost accounting and decision audit — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the recorded cost of a step match the host's own accounting, make the budget guard and the cascade agree, make every routing decision auditable from the journal, record classifier and gate costs, deduplicate ledger writes, and log a per-step quality signal.

**Architecture:** Four focused changes in existing modules (`src/cascade.ts`, `src/policy.ts` + `src/router.ts`, `src/jev.ts` + `src/config.ts`, `src/spend.ts`) plus one new module (`src/outcome.ts`) wired in `index.ts`. The journal stays append-only and metadata-only; the ledger stays append-only and gains a write-time lock.

**Tech Stack:** TypeScript (strict), Bun test runner, Effect 4, `@opencode/plugin` 2.4.2 / `@opencode/client` 2.4.2, `node:fs`.

**Spec:** `docs/superpowers/specs/2026-12-06-cost-accounting-and-audit-design.md`

## Global Constraints

- `bun test` and `bunx tsc --noEmit` must pass at the end of every task.
- No new dependencies.
- The journal stays metadata-only: never log prompt text, draft text or response text.
- Logging, ledger and cascade paths stay fail-open: no new code path may throw into a request.
- Journal changes are additive; existing keys keep their meaning (`kind` stays the resolve kind, not the task kind).
- Test names and assertion messages in French, matching the existing suite; code comments and README in English.
- Commits go through the smart-commit skill, conventional messages (`fix(cascade):`, `feat(router):`, `feat(jev):`, `fix(spend):`, `feat(outcome):`, `docs:`).
- Historical `spend.jsonl` and `decisions.jsonl` entries are never rewritten.

## Review Focus

- A provider that omits `cached_tokens`, or reports more cached tokens than prompt tokens, must not produce a negative or zeroed fresh input. Pinned in Task 1.
- A configuration with only a monthly budget must still stop the cascade at the monthly soft ratio, and a configuration with no budget must never stop it. Pinned in Task 2.
- Two classifier attempts landing in the same millisecond must produce two distinct ledger ids, otherwise dedup silently drops one. Pinned in Task 4.
- A crashed instance can leave the ledger lock behind; a later record must still be appended. Pinned in Task 5.
- An escalated step must credit the strong tier in the quality signal, and `outcome`/`rating` entries must never appear in the GUI decision list. Pinned in Task 6.

---

### Task 1: Normalise SSE usage in the cascade

**Files:**
- Modify: `src/cascade.ts` (`ParsedSse`, `parseChatSse`)
- Test: `test/cascade.test.ts`

**Interfaces:**
- Consumes: nothing from earlier tasks.
- Produces: `ParsedSse` gains `promptTokens: number` and `cachedTokens: number` (raw provider values) and its `usage.input` becomes *fresh* input, i.e. `max(0, promptTokens - cachedTokens)` when both are reported, unchanged otherwise. `estimateStepCost` in `src/policy.ts` is untouched; the native path in `index.ts` already receives fresh-only input.

- [ ] **Step 1: Write the failing tests**

In `test/cascade.test.ts`, add:

```ts
test("normalise les tokens en cache : input = prompt_tokens - cached_tokens", () => {
  const parsed = parseChatSse(
    sse({ usage: { prompt_tokens: 135_000, prompt_tokens_details: { cached_tokens: 133_072 } } }),
  );
  expect(parsed.usage.input).toBe(1_928);
  expect(parsed.usage.cacheRead).toBe(133_072);
  expect(parsed.promptTokens).toBe(135_000);
  expect(parsed.cachedTokens).toBe(133_072);
});

test("cached_tokens supérieur à prompt_tokens ne donne jamais un input négatif", () => {
  const parsed = parseChatSse(
    sse({ usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 500 } } }),
  );
  expect(parsed.usage.input).toBe(0);
  expect(parsed.usage.cacheRead).toBe(500);
});

test("sans cached_tokens, input reste prompt_tokens", () => {
  const parsed = parseChatSse(sse({ usage: { prompt_tokens: 100, prompt_tokens_details: {} } }));
  expect(parsed.usage.input).toBe(100);
  expect(parsed.cachedTokens).toBe(0);
});
```

Add one cost assertion on the escalation path, using the 2026-12-05 18:43:25 sample (strong pass `input 135000 / cacheRead 133072 / output 57`, draft pass `input 140777 / cacheRead 140416 / output 66`, draft tier `quick` = `glm-5.3-flash` in `TEST_TIERS`, target `pro` = `qwen4-max`): assert the recorded `cascade-strong` amount equals `(1928 * 1.5 + 133072 * 0.15 + 57 * 4.5) / 1e6` within 1 %, and that the recorded `cascade-draft` amount equals `(361 * 0.15 + 140416 * 0.015 + 66 * 0.5) / 1e6` within 1 %.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `bun test test/cascade.test.ts`
Expected: FAIL — `parsed.promptTokens` is `undefined` and `parsed.usage.input` is `135000`.

- [ ] **Step 3: Implement the normalisation in `src/cascade.ts`**

In `parseChatSse`, read `prompt_tokens` and `cached_tokens` into `promptTokens`/`cachedTokens`, set `usage.cacheRead` from `cached_tokens` (falling back to `opencode.cache_read`), and set `usage.input` to `Math.max(0, promptTokens - cachedTokens)` when both are reported, `promptTokens` when only it is reported, and the existing `opencode.input` fallback otherwise. Expose `promptTokens` and `cachedTokens` on `ParsedSse`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `bun test test/cascade.test.ts`
Expected: PASS. Some existing assertions in this file compute an amount from the default `sse()` usage (`prompt_tokens: 100`, `cached_tokens: 10`): update only those expected amounts for the new `input = 90`. Do not change any assertion about ids, journal entries or control flow.

- [ ] **Step 5: Run the whole suite and typecheck**

Run: `bun test && bunx tsc --noEmit`
Expected: PASS.

- [ ] **Step 6: Commit**

`fix(cascade): price cached prompt tokens once`

---

### Task 2: Budget-aware cascade — the budget wins

**Files:**
- Modify: `src/cascade.ts` (`CascadeDeps`, `onHttpResponse`)
- Modify: `index.ts` (pass `spend` into `createCascade`)
- Test: `test/cascade.test.ts`

**Interfaces:**
- Consumes: Task 1's `ParsedSse` (unchanged shape for this task).
- Produces: `CascadeDeps` gains `spend: () => Spend` (from `src/types.ts`). New journal entry `{ at, source: "cascade-budget", sessionID, draftTier, draftModel, spendTodayUsd, spendMonthUsd, softRatio, skipped: true }`.

- [ ] **Step 1: Write the failing tests**

Extend the `fake()` helper in `test/cascade.test.ts` with `budget?: { dailyUsd?: number; monthlyUsd?: number; softRatio?: number }` and `spend?: { todayUsd: number; monthUsd: number }` options, applied to the parsed config and to the fake ledger's `snapshot`. Then add:

```ts
test("au-dessus du seuil souple, ni gate ni escalade", async () => {
  const f = fake({ budget: { dailyUsd: 5, softRatio: 0.7 }, spend: { todayUsd: 3.5, monthUsd: 3.5 }, probability: 0.1 });
  const event = f.event(sse());
  await f.cascade.onHttpResponse(event);
  expect(f.gateCalls).toBe(0);
  expect(f.fetchCalls).toBe(0);
  expect(f.logs[0].source).toBe("cascade-budget");
  expect(f.logs[0].skipped).toBe(true);
  expect(f.records).toEqual([]);
});

test("sous le seuil souple, le gate et l'escalade restent actifs", async () => {
  const f = fake({ budget: { dailyUsd: 5, softRatio: 0.7 }, spend: { todayUsd: 3.49, monthUsd: 3.49 }, probability: 0.1 });
  await f.cascade.onHttpResponse(f.event(sse()));
  expect(f.gateCalls).toBe(1);
  expect(f.fetchCalls).toBe(1);
});

test("un budget mensuel seul arrête aussi la cascade", async () => {
  const f = fake({ budget: { monthlyUsd: 100, softRatio: 0.7 }, spend: { todayUsd: 0, monthUsd: 70 } });
  await f.cascade.onHttpResponse(f.event(sse()));
  expect(f.gateCalls).toBe(0);
  expect(f.logs[0].source).toBe("cascade-budget");
});

test("sans budget, la cascade n'est jamais arrêtée", async () => {
  const f = fake({ spend: { todayUsd: 999, monthUsd: 999 }, probability: 0.1 });
  await f.cascade.onHttpResponse(f.event(sse()));
  expect(f.gateCalls).toBe(1);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `bun test test/cascade.test.ts`
Expected: FAIL — the first test sees `gateCalls` 1 and no `cascade-budget` entry.

- [ ] **Step 3: Implement the budget check**

In `src/cascade.ts`, add `spend: () => Spend` to `CascadeDeps`. In `onHttpResponse`, right after `draftIndex`/`draft` are resolved and **before** the response is buffered, read `deps.spend()` and skip when `(dailyUsd !== undefined && todayUsd >= dailyUsd * softRatio) || (monthlyUsd !== undefined && monthUsd >= monthlyUsd * softRatio)`: journal the `cascade-budget` entry and return without touching `event.response`. In `index.ts`, pass `spend: () => ledger.snapshot()`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `bun test test/cascade.test.ts`
Expected: PASS.

- [ ] **Step 5: Run the whole suite and typecheck**

Run: `bun test && bunx tsc --noEmit`
Expected: PASS.

- [ ] **Step 6: Commit**

`feat(cascade): stop gating and escalating at the soft budget ratio`

---

### Task 3: Auditable decision journal

**Files:**
- Modify: `src/policy.ts` (`Decision`, `decide`)
- Modify: `src/router.ts` (journal entries in `onModelResolve`)
- Test: `test/policy.test.ts`, `test/router.test.ts`

**Interfaces:**
- Consumes: nothing from earlier tasks.
- Produces: `Decision` gains `proposed: number | null` (the classifier's index before any guard) and `taskKind: TaskKind | null`. Every journal entry emitted by `onModelResolve` for a routing decision (`selected`, `simulated`, `proposal`, `decision`, `retained`, `error`) gains `turn`, `taskKind`, `classifier`, `confidence`, `proposedTier`, `proposedIndex`, `contextTokens`, `cachedTokens`.

- [ ] **Step 1: Write the failing tests**

In `test/policy.test.ts`, add one test per guard path, using the existing test ladder and fixtures of that file:

```ts
test("proposed vaut null quand aucun classifieur n'est consulté", () => {
  // decide({ decision: null, ... }) → proposed null, taskKind null
  // decide({ state.forcedTier: "pro", decision: { index: 0, kind: "chat", confidence: 0.9 }, ... }) → proposed null, taskKind null
});

test("proposed garde l'index du classifieur sous le seuil de confiance", () => {
  // decision { index: 4, kind: "plan", confidence: 0.1 }, threshold 0.34 → source "sticky", proposed 4, taskKind "plan"
});

test("proposed garde l'index du classifieur derrière chaque garde", () => {
  // kind floor: decision { index: 0, kind: "plan", confidence: 0.9 } with floor "pro" → source "jev", index 3, proposed 0, taskKind "plan"
  // budget: decision { index: 5, kind: "implement", confidence: 0.9 }, spend above hard ratio → source "budget", index 0, proposed 5
  // cache: decision { index: 1, kind: "chat", confidence: 0.9 }, lastCachedTokens above cache.minTokens, savings under maxPenaltyUsd → source "cache", proposed 1
  // capacity: decision { index: 0, kind: "chat", confidence: 0.9 }, contextTokens above every tier's context → source "capacity", proposed 0
});
```

In `test/router.test.ts`, add:

```ts
test("chaque décision journalisée porte le contexte d'audit", async () => {
  // resolve with a jev decision that keeps the current tier (unchanged path)
  // expect the journal entry to contain: turn, taskKind, classifier, confidence,
  // proposedTier, proposedIndex, contextTokens, cachedTokens
});

test("une transition journalise le même contexte", async () => { /* proposal + selected entries */ });

test("un prompt minuscule journalise des champs nuls", async () => {
  // prompt "ok" → taskKind null, classifier null, confidence null, proposedTier null
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `bun test test/policy.test.ts test/router.test.ts`
Expected: FAIL — `proposed` is `undefined` on the decision, and the journal entries lack the new keys.

- [ ] **Step 3: Implement `proposed` and `taskKind` in `src/policy.ts`**

In `decide`, derive `const proposed = decision ? decision.index : null` and `const taskKind = decision ? decision.kind : null` once, and have the local `at()` helper attach both to every returned `Decision`. Do not change any guard's order or outcome.

- [ ] **Step 4: Implement the journal fields in `src/router.ts`**

In `onModelResolve`, build one context object per resolve — `turn: state.turn`, `taskKind`, `classifier`, `confidence`, `proposedTier: tiers[result.proposed]?.tier.name ?? null`, `proposedIndex: result.proposed`, `contextTokens`, `cachedTokens` — and spread it into every `deps.log({...})` call of that resolve. `classifier` and `confidence` must be present on the unchanged-tier path too (today they only appear on the transition path). Use `null` (not omission) for a value that does not exist, so every entry has the same keys. The `identity_missing` diagnostic keeps its current shape.

- [ ] **Step 5: Run the tests to verify they pass**

Run: `bun test test/policy.test.ts test/router.test.ts`
Expected: PASS.

- [ ] **Step 6: Run the whole suite and typecheck**

Run: `bun test && bunx tsc --noEmit`
Expected: PASS.

- [ ] **Step 7: Commit**

`feat(router): journal the classifier proposal and guard signals on every decision`

---

### Task 4: Classifier and gate attempts, and their costs

**Files:**
- Modify: `src/types.ts` (`RouterConfig.classifier`)
- Modify: `src/config.ts` (parse the two new keys)
- Modify: `src/jev.ts` (`JevInput`, `JevDeps`, `JevDecision`, `interpret`, `askJev`)
- Modify: `src/router.ts` (pass `sessionID`, drop its own classifier ledger record)
- Modify: `src/cascade.ts` (`askGate` input and verdict, attempt journal, cost recording)
- Modify: `index.ts` (wire `log` and `ledger` into `askJev`)
- Test: `test/jev.test.ts`, `test/cascade.test.ts`, `test/router.test.ts`, `test/config.test.ts`

**Interfaces:**
- Consumes: Task 3's journal context (this task adds two more keys to it: `classifierCostUsd`, `classifierTokens`).
- Produces:
  - `RouterConfig["classifier"]` gains `maxCostUsd: number` (default `0.01`) and `estimatedUsdPerCall?: number` (unset by default).
  - `JevInput` gains `sessionID: string`.
  - `JevDeps` gains `log?: (entry: Record<string, unknown>) => void`, `ledger?: SpendLedger`, `now?: () => number`.
  - `JevDecision` gains `tokens: { input: number; output: number } | null`, `reportedCostUsd: number | null`, `costCapped: boolean`; `costUsd` becomes the amount to record (capped reported cost, or the nominal estimate, or `0`).
  - `interpret(result: DecisionResult, tiers: Tier[], maxCostUsd = 0.01): JevDecision | null`.
  - `export function costToRecord(input: { reportedCostUsd: number | null; maxCostUsd: number; estimatedUsdPerCall?: number }): { costUsd: number; capped: boolean } | null` — `null` when nothing must be recorded.
  - Journal entry per attempt: `{ at, source: "classifier-call", sessionID, model, attempt, durationMs, outcome, tokens?, costUsd?, capped? }` with `outcome` in `ok | timeout | error | unusable`; gate equivalent with `source: "gate-call"`.
  - Ledger ids: `classifier:<sessionID>:<epochMs>:<attempt>` and `cascade-gate:<sessionID>:<epochMs>`.
  - `askGate(deps, input: { sessionID: string; task: string; draft: string })` and `GateVerdict = { probability: number; costUsd: number; reportedCostUsd: number | null; tokens: { input: number; output: number } | null; costCapped: boolean }`.

- [ ] **Step 1: Write the failing tests**

In `test/jev.test.ts`:

```ts
test("interpret expose le coût rapporté, les tokens et le plafonnement", () => {
  // result with cost 0.02, tokens { input: 900, output: 40 }, maxCostUsd 0.01
  // expect costUsd 0.01, reportedCostUsd 0.02, costCapped true, tokens { input: 900, output: 40 }
});

test("costToRecord : coût rapporté, zéro explicite, estimation nominale", () => {
  // reported 0.0002 + max 0.01 → { costUsd: 0.0002, capped: false }
  // reported 0 + max 0.01 + estimated 0.0005 → null
  // reported null + max 0.01 + estimated 0.0005 → { costUsd: 0.0005, capped: false }
  // reported null + no estimate → null
});

test("chaque tentative du classifieur est journalisée", async () => {
  // first model throws "model not found", fallback answers
  // expect two classifier-call entries: attempt 0 outcome "error", attempt 1 outcome "ok"
});

test("un timeout est journalisé et compté comme une tentative", async () => { /* outcome "timeout" */ });

test("deux tentatives dans la même milliseconde ont des identifiants distincts", async () => {
  // now() fixed; both attempts record to the ledger; expect two distinct ids
});
```

Update the existing assertion `expect(r).toEqual({ index: 3, kind: "debug", confidence: 0.8, costUsd: 0.0002 })` for the new fields.

In `test/cascade.test.ts`: assert a `gate-call` journal entry exists with `outcome: "ok"`, that the recorded id stays `cascade-gate:session-1:1700000000000`, that a reported cost above `classifier.maxCostUsd` is capped and flagged, and that an explicit `cost: 0` records nothing.

In `test/router.test.ts`: assert the router no longer records a `classifier:` ledger entry itself (recording moved into `askJev`), and that a decision entry carries `classifierCostUsd` and `classifierTokens`.

In `test/config.test.ts`: `classifier.maxCostUsd` defaults to `0.01`, a negative value is rejected, `classifier.estimatedUsdPerCall` stays undefined when absent.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `bun test test/jev.test.ts test/cascade.test.ts test/router.test.ts test/config.test.ts`
Expected: FAIL — `costToRecord` is not exported, `interpret` returns no `tokens`, no `classifier-call` entries, `maxCostUsd` undefined.

- [ ] **Step 3: Implement the config keys**

In `src/types.ts` and `src/config.ts`, add `maxCostUsd` (default `0.01`, must be a non-negative number) and `estimatedUsdPerCall` (optional non-negative number) to the `classifier` block.

- [ ] **Step 4: Implement `costToRecord`, `interpret` and `askJev` in `src/jev.ts`**

`costToRecord` implements the recording rule: reported `> 0` → capped by `maxCostUsd` with `capped` set when it was reduced; reported `=== 0` → `null`; nothing reported → the nominal estimate when configured, else `null`. `interpret` returns the reported cost, tokens and the capped amount. `askJev` journals one `classifier-call` entry per attempt — including the fallback model, a timeout and an unusable answer — records the ledger entry when `costToRecord` returns a value, uses the id `classifier:<sessionID>:<epochMs>:<attempt>`, and never throws. `JevInput.sessionID` is required; `log`, `ledger` and `now` stay optional so existing callers keep compiling.

- [ ] **Step 5: Update `src/router.ts`**

Pass `sessionID` in the `askJev` input, remove the router's own `deps.ledger.record({ id: \`classifier:...\` })` line, and add `classifierCostUsd` and `classifierTokens` to the per-resolve journal context.

- [ ] **Step 6: Update `src/cascade.ts`**

`askGate` takes `sessionID`, journals one `gate-call` entry per attempt (including a timeout), returns the reported cost and tokens, and the cascade records `cascade-gate:<sessionID>:<epochMs>` through `costToRecord` with the config cap and estimate. Keep the existing fail-open behaviour: a `null` verdict still accepts the draft.

- [ ] **Step 7: Wire `index.ts`**

Pass `log`, `ledger` and `now` into `askJev`'s deps; pass `sessionID` from `onHttpResponse` into `askGate`.

- [ ] **Step 8: Run the tests to verify they pass**

Run: `bun test test/jev.test.ts test/cascade.test.ts test/router.test.ts test/config.test.ts`
Expected: PASS.

- [ ] **Step 9: Run the whole suite and typecheck**

Run: `bun test && bunx tsc --noEmit`
Expected: PASS.

- [ ] **Step 10: Commit**

`feat(jev): journal every classifier and gate attempt and record their cost`

---

### Task 5: Deduplicated ledger writes

**Files:**
- Modify: `src/spend.ts` (`openLedger`, `record`, `refresh`)
- Test: `test/spend.test.ts`

**Interfaces:**
- Consumes: nothing from earlier tasks.
- Produces: `openLedger(path)` keeps its signature. `record()` becomes refresh → re-check → lock → re-check → append. Lock file: `<path>.lock`, created with flag `wx`, considered stale after 2000 ms.

- [ ] **Step 1: Write the failing tests**

In `test/spend.test.ts`:

```ts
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
  const old = new Date(Date.now() - 10_000);
  await Bun.$`touch -d ${old.toISOString()} ${path + ".lock"}`.quiet();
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
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `bun test test/spend.test.ts`
Expected: FAIL — two lines for `shared`; the stale lock test may pass by luck, the truncation test fails on the second record or on the total.

- [ ] **Step 3: Implement the locked write in `src/spend.ts`**

`refresh()` re-reads appended bytes; when the file shrank (`size < seenSize`) reset `seenSize` to `0` and re-ingest the whole file, relying on `seen` to avoid duplicates. `record()` validates the entry, returns early when `seen` has the id, calls `refresh()`, returns early again when another instance already wrote it, adds the entry in memory, then takes the lock: `openSync(lockPath, "wx")`, retry up to 5 times with a 5 ms synchronous wait (`Atomics.wait`), treat a lock older than 2000 ms as stale (`unlinkSync` and retry), and append anyway if the lock cannot be taken. Under the lock, `refresh()` once more and skip the append when the id appeared. Release the lock in a `finally`. Every filesystem error stays swallowed.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `bun test test/spend.test.ts`
Expected: PASS, including the existing tests.

- [ ] **Step 5: Run the whole suite and typecheck**

Run: `bun test && bunx tsc --noEmit`
Expected: PASS.

- [ ] **Step 6: Commit**

`fix(spend): deduplicate ledger writes across plugin instances`

---

### Task 6: Quality signal and rating

**Files:**
- Create: `src/outcome.ts`
- Modify: `src/log.ts` (two filtered readers)
- Modify: `src/control.ts` (`ControlDeps.rate`, `rate` subcommand)
- Modify: `index.ts` (tracker wiring, `onEscalated`, event types, journal readers)
- Test: `test/outcome.test.ts` (new), `test/log.test.ts`, `test/control.test.ts`

**Interfaces:**
- Consumes: Task 4's `onEscalated` hook on `createCascade` (`onEscalated?: (messageID: string, model: string) => void`, already declared in `CascadeDeps` and currently unused).
- Produces:
  - `src/outcome.ts`:
    ```ts
    export function isCorrection(text: string): boolean
    export interface OutcomeTracker {
      started(input: { sessionID: string; assistantMessageID: string; model: string; variant?: string }): void;
      toolCalled(assistantMessageID: string): void;
      toolFailed(assistantMessageID: string): void;
      escalated(input: { assistantMessageID: string; model: string }): void;
      stepEnded(input: { sessionID: string; assistantMessageID: string; finish: string }): void;
      prompt(input: { sessionID: string; text: string }): void;
      rate(input: { sessionID: string; rating: number }): boolean;
    }
    export function createOutcomeTracker(deps: {
      log: (entry: Record<string, unknown>) => void;
      tiers: () => TierInfo[];
      now?: () => number;
    }): OutcomeTracker
    ```
  - `outcome` entry keys: `at`, `source: "outcome"`, `sessionID`, `assistantMessageID`, `servedTier`, `servedModel`, `servedVariant`, `routedTier`, `routedModel`, `finish`, `toolCalls`, `toolFailures`, `escalated`, and `corrected: true` on the correction entry. **No `tier` key.**
  - `rating` entry keys: `at`, `source: "rating"`, `sessionID`, `rating`, `assistantMessageID`, `servedTier`, `servedModel`, `routedTier`, `routedModel`.
  - `src/log.ts`: `readRoutingDecisions(path, limit, scan = 2000)` (entries with a string `tier`, newest first) and `readCascadeDecisions(path, limit, scan = 2000)` (entries whose `source` starts with `cascade` or equals `gate-call`, newest first).
  - `ControlDeps` gains `rate: (sessionID: string, rating: number) => Promise<void>`.

- [ ] **Step 1: Write the failing tests**

Create `test/outcome.test.ts`:

```ts
test("un step terminé produit une entrée outcome avec finish et compteurs", () => {
  // started("msg_1", "glm-5.3-flash"), toolCalled x2, toolFailed x1, stepEnded finish "stop"
  // expect one log entry: source "outcome", assistantMessageID "msg_1", finish "stop",
  // toolCalls 2, toolFailures 1, escalated false, servedTier "quick", routedTier "quick"
});

test("les échecs d'outils sont comptés par message", () => {
  // two messages in the same session, failures on the first only
  // expect toolFailures 1 on the first entry and 0 on the second
});

test("une escalade crédite le palier fort, pas le brouillon", () => {
  // started("msg_2", "glm-5.3-flash"), escalated("msg_2", "qwen4-max"), stepEnded
  // expect servedTier "pro", servedModel "qwen4-max", routedTier "quick", routedModel "glm-5.3-flash", escalated true
});

test("un prompt de correction marque le message précédent", () => {
  // after a stepEnded on "msg_3", prompt("session-1", "non ça ne marche pas")
  // expect a log entry with source "outcome", corrected true, assistantMessageID "msg_3"
});

test("isCorrection reconnaît les corrections et ignore le reste", () => {
  // true for "non", "faux", "erreur", "corrige", "ça ne marche pas", "wrong", "still fails", "again"
  // false for "implémente le endpoint", "merci", "ok"
});

test("rate journalise une note pour le dernier message connu", () => {
  // after a stepEnded, rate({ sessionID, rating: 4 }) → true
  // expect a log entry with source "rating", rating 4, assistantMessageID of that message
});

test("rate sans message connu ne journalise rien", () => {
  // rate on an unknown session → false, no log entry
});

test("les entrées outcome et rating n'ont pas de clé tier", () => {
  // every logged entry has no "tier" key
});
```

In `test/log.test.ts`: `readRoutingDecisions` skips `outcome`/`rating`/`classifier-call` entries and still returns routing entries when the last 2000 lines are flooded with outcome entries; `readCascadeDecisions` returns `cascade*` and `gate-call` entries only.

In `test/control.test.ts`: `/tier-router rate 4` calls `deps.rate` with `4`; `rate 0` and `rate 6` notify a usage message and do not call `deps.rate`; `rate abc` likewise; no argument and `last` keep the current status behaviour.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `bun test test/outcome.test.ts test/log.test.ts test/control.test.ts`
Expected: FAIL — `src/outcome.ts` does not exist, the readers are not exported, `deps.rate` is not called.

- [ ] **Step 3: Implement `src/outcome.ts`**

`isCorrection` matches the patterns from the spec. The tracker keeps bounded maps (512 entries, cleared when exceeded): per message the routed model/variant, the serving override, the tool counters; per session the last finished message id. `started` records the routed model; `escalated` records the serving override; `stepEnded` resolves both against `deps.tiers()` by model id, logs the `outcome` entry and remembers the message for the session; `prompt` logs a `corrected: true` entry when the text is a correction and a previous message exists; `rate` logs the `rating` entry and returns `false` when the session has no known message. Tier resolution returns `null` when the model is not in the ladder.

- [ ] **Step 4: Implement the two readers in `src/log.ts`**

Both scan the last `scan` lines of the file, skip bad lines, filter as described and return the newest `limit` entries. Keep `readDecisions` unchanged for existing callers.

- [ ] **Step 5: Implement the `rate` subcommand in `src/control.ts`**

`command.execute` reads `input.prompt.text`, trims it, and: on `rate <n>` with an integer 1..5 calls `deps.rate(sessionID, n)` then notifies `tier-router: note <n>/5 enregistrée`; on any other `rate …` form notifies the usage line `tier-router: usage /tier-router rate <1-5>`; otherwise keeps the current status behaviour.

- [ ] **Step 6: Wire `index.ts`**

Create the tracker; add `session.tool.called` and `session.tool.failed` to the event subscription and feed `started`, `toolCalled`, `toolFailed`, `stepEnded`; pass `onEscalated` to `createCascade`; call `tracker.prompt({ sessionID, text: event.prompt.text })` in the `prompt` hook next to `router.onPrompt`; pass `rate` to `createControl`; switch `decisions`/`cascadeDecisions` to the new readers. Restrict outcome tracking to sessions in `autoSessions`.

- [ ] **Step 7: Run the tests to verify they pass**

Run: `bun test test/outcome.test.ts test/log.test.ts test/control.test.ts`
Expected: PASS.

- [ ] **Step 8: Run the whole suite and typecheck**

Run: `bun test && bunx tsc --noEmit`
Expected: PASS.

- [ ] **Step 9: Commit**

`feat(outcome): log a per-step quality signal and a rating command`

---

### Task 7: Documentation and final verification

**Files:**
- Modify: `README.md`

**Interfaces:**
- Consumes: the journal fields, config keys and command added by Tasks 1–6.
- Produces: nothing consumed by later tasks.

- [ ] **Step 1: Update the README**

Document: the new routing journal fields (`turn`, `taskKind`, `classifier`, `confidence`, `proposedTier`, `proposedIndex`, `contextTokens`, `cachedTokens`, `classifierCostUsd`, `classifierTokens`); the new journal sources (`classifier-call`, `gate-call`, `cascade-budget`, `outcome`, `rating`) and the keys of `outcome`/`rating`; `classifier.maxCostUsd` and `classifier.estimatedUsdPerCall`; the cascade budget policy (no gate and no escalation from the soft ratio onwards); `/tier-router rate <1-5>`; and a note that ledger and journal entries written before this change overstate cascade cost by roughly 5× and are not rewritten.

- [ ] **Step 2: Verify the documentation against the code**

Run: `grep -n "maxCostUsd\|estimatedUsdPerCall\|servedTier\|cascade-budget\|classifier-call\|gate-call" src/*.ts index.ts`
Expected: every key documented in the README exists in the sources, with the same name.

- [ ] **Step 3: Run the full verification**

Run: `bun test && bunx tsc --noEmit && bun run check:dist`
Expected: PASS.

- [ ] **Step 4: Commit**

`docs: document cost accounting, audit fields and the quality signal`
