# Cost accounting and decision audit — design

Date: 2026-12-06

## Context

An audit of the live journals (`~/.local/share/opencode/tier-router/decisions.jsonl`,
`spend.jsonl`) crossed with the OpenCode database (`session_message`, `session_v2`)
and the models.dev `opencode-go` tariffs showed that routing guards behave as
specified, but that the cost accounting and the audit trail are not usable.

Measured on 2026-11-29 → 2026-12-06 (66 sessions, 1062 routing decisions,
76 cascade evaluations, 14 tier transitions):

1. **The cascade double-counts cached tokens.** `parseChatSse` maps
   `usage.prompt_tokens` (which *includes* cached tokens) to `usage.input`, and
   `estimateStepCost` prices `input` at the full input tariff *and* adds
   `cacheRead` at the cache tariff. Proof: escalation of 2026-12-05 18:43:25
   logged `input=135000 / cacheRead=133072` while the host recorded
   `input=1928 / cacheRead=133072`. Effect: 6.17 USD recorded for 55 escalations
   against 1.12 USD real (×5.5 overall, ×13.5 median per escalation).
2. **The budget guard therefore misfires.** On 2026-12-05 at 18:14 the router
   downgraded `standard → quick` while real spend was 1.47 USD (daily budget
   5 USD, soft ratio 0.7). End of day: 7.02 USD recorded against 1.97 USD real.
3. **The cascade ignores the budget.** `onHttpResponse` never reads the ledger:
   after the downgrade, 32 `quick → pro` escalations ran in the same session.
4. **The audit trail cannot justify a decision.** The logged `kind` is the
   *resolve* kind (`primary`/`title`), never the task kind; since 2026-12-02
   `classifier` and `confidence` are logged only when a tier transition happens;
   the tier proposed by the classifier is never logged. The 215 `jev-held` and
   114 `cache` decisions are therefore unverifiable.
5. **Classifier and gate costs are invisible.** No `classifier:` or
   `cascade-gate:` entry ever reached the ledger, and `interpret`/`askGate`
   silently cap any reported cost at 0.0005 USD.
6. **The ledger contains duplicates.** 4570 of 6214 lines repeat an id (up to
   9 copies): several plugin instances append the same `session.step.ended`
   event. In-memory dedup keeps the budget figures right, but the file totals
   59.91 USD against 20.25 USD deduplicated.
7. **No quality signal exists**, so the cost/quality trade-off cannot be
   evaluated at all.

## Goals

- Make the recorded cost of a step match the host's own token accounting.
- Make the budget guard and the cascade agree on one policy.
- Make every routing decision auditable after the fact from the journal alone.
- Record the cost of classification and gating.
- Make the ledger file deduplicated at write time.
- Provide a quality signal per step, without changing routing.

## Non-goals

- Changing the routing policy itself (thresholds, guards order, ladder).
- Rewriting or pruning historical ledger/journal entries.
- Making the router learn from the quality signal.
- Multi-machine ledger synchronisation.

## Anti-goals

- A fix that makes the ledger *look* cheaper by dropping records.
- Logging prompt or response content (the journal stays metadata-only).
- Any change that can break a request: logging, ledger and cascade paths stay
  fail-open.

## Decisions

### 1. Normalise SSE usage at the cascade boundary

`prompt_tokens` is inclusive of cached tokens on this provider, while the host's
`session.step.ended` reports fresh input only. Normalising inside
`parseChatSse` keeps `estimateStepCost` correct for both callers (the native
path in `index.ts` already receives fresh-only input).

`ParsedSse.usage.input` becomes `max(0, prompt_tokens − cached_tokens)` when both
are present; `promptTokens` and `cachedTokens` are kept as raw fields for the
journal. When only one is present, behaviour is unchanged. The cascade journal
entries log the normalised `input` plus `cacheRead`, consistent with
`session_message`.

Rejected: subtracting inside `estimateStepCost` (would under-count the native
path, which is already correct).

### 2. Budget-aware cascade — the budget wins

Policy chosen by the maintainer: **from the soft ratio onwards, no gate and no
escalation; the draft answer is served even if the gate would reject it.**

- `CascadeDeps` gains `spend: () => Spend`.
- `onHttpResponse` reads the config and the spend *before* gating:
  - `todayUsd >= dailyUsd * softRatio` or `monthUsd >= monthlyUsd * softRatio`
    → return immediately, log `source: "cascade-budget"` with `draftTier`,
    `spendTodayUsd`, `spendMonthUsd`, `skipped: "soft"`.
  - No `decisions` call, no escalation fetch, response untouched.
- The hard ratio needs no separate branch: it is above the soft ratio.
- With an undefined budget, behaviour is unchanged.
- After fix 1 the ledger figure the guard reads is the real one.

Rejected: gating but refusing to escalate (still pays the gate latency and the
classifier cost for nothing); letting quality win up to the hard ratio (makes
the budget guard decorative, which is what happens today).

### 3. Auditable decision journal

Additive fields only, on every routing entry emitted by `onModelResolve`
(`selected`, `simulated`, `proposal`, `decision`, `retained`, `error`):

| field | meaning |
|---|---|
| `turn` | session turn counter |
| `taskKind` | task kind from the classifier, `null` when none ran |
| `classifier` | `"jev"`, `"heuristic"` or `null` |
| `confidence` | classifier confidence, `null` when none ran |
| `proposedTier` | tier the classifier asked for, before guards |
| `proposedIndex` | raw index the classifier asked for |
| `contextTokens` | signal used by the capacity and cache guards |
| `cachedTokens` | signal used by the cache guard |
| `classifierCostUsd`, `classifierTokens` | see item 4 |

`kind` keeps its current meaning (resolve kind). `readDecisions` consumers
filter on `tier`, so additive fields are backward compatible.

`policy.decide` returns `proposed` (the classifier's index before any guard, or
`null` when no decision was consulted) and `taskKind`, so the router does not
have to recompute them.

### 4. Classifier and gate costs in the ledger

On this account the decisions API reports neither `cost` nor `tokens`, so the
recording has to be attempt-level and explicit about what it knows.

- **Every attempt is journaled**, including the fallback-model attempt, timeouts
  and errors, as `source: "classifier-call"` (router) or `source: "gate-call"`
  (cascade) with `model`, `durationMs`, `outcome`
  (`ok` / `timeout` / `error` / `unusable`), `tokens` and `costUsd` when
  reported. This is the auditable part and it works even when no cost is known.
- `interpret` and `askGate` return the reported `cost` and `tokens`
  (`{ input, output }`) instead of discarding them, with the cap taken from
  config: `classifier.maxCostUsd`, default `0.01` (was a hardcoded 0.0005).
  A capped value is journaled with `capped: true`.
- **Ledger recording rule**, per attempt:
  - reported `cost > 0` → record it, capped by `classifier.maxCostUsd`;
  - reported `cost === 0` → record nothing (an explicit zero is a zero);
  - nothing reported → record `classifier.estimatedUsdPerCall` when that key is
    set, otherwise nothing.
  A timed-out or failed attempt is recorded like a successful one: the request
  was sent and may have been billed.
- Ledger ids carry the attempt so two attempts in the same millisecond cannot
  collide: `classifier:<sessionID>:<epochMs>:<attempt>` and
  `cascade-gate:<sessionID>:<epochMs>`.
- Decision models are not in the chat catalogue, so no tariff can be derived
  for them; `classifier.estimatedUsdPerCall` stays unset by default, which keeps
  invented numbers out of the budget guard. Documented in the README.

### 5. Deduplicated ledger writes

`record()` becomes: refresh (re-read bytes appended by other instances) →
re-check `seen` → take an exclusive lock (`<path>.lock`, created with `wx`,
stale after 2 s) → append → release. A synchronous wait uses `Atomics.wait`.
If the lock cannot be taken, the entry is still appended: losing a spend record
is worse than a duplicate line. If the file shrank (rotation or truncation),
`seenSize` resets to 0 and the file is re-ingested; `seen` prevents duplicates.

Historical duplicates stay in the file; the ledger remains append-only.
`snapshot()` and `daily()` stay the canonical deduplicated view.

Rejected: compaction on open (rewrites history); a single writer process
(needs a daemon).

### 6. Quality signal, metadata only

One `source: "outcome"` entry per assistant step of an **auto** session
(`autoSessions` in `index.ts`), emitted from the existing event subscription:

- `assistantMessageID`
- `servedTier`, `servedModel`, `servedVariant`: the tier that **actually served**
  the answer. On an escalated step that is the strong tier, taken from the
  cascade's `onEscalated` notification, not the draft tier the host announces.
- `routedTier`, `routedModel`: what the router selected for the step. Both are
  logged so an analysis can separate "the router chose cheap" from "the answer
  came from pro anyway".
- `finish` from `session.step.ended` (`error`, `length`, `content-filter` are
  negative outcomes)
- `toolFailures` (count of `session.tool.failed` for that message) and
  `toolCalls` (count of `session.tool.called`)
- `escalated` (cascade escalated this step)
- `corrected`: set on the *next* `prompt` hook when the new prompt matches a
  correction pattern (non, faux, erreur, corrige, ça ne marche pas, wrong,
  still fails, again…) — logged as `source: "outcome"`, `corrected: true`,
  referencing the previous assistant message.

Explicit rating: `/tier-router rate <1-5>` logs `source: "rating"` with the
rating, the last assistant message of the session and the same attribution
(`servedTier` / `routedTier`).

These entries carry no `tier` key, so the GUI decision list — which filters on
`typeof entry.tier === "string"` — keeps showing routing decisions only. The
journal readers gain a scan window (`readRoutingDecisions`,
`readCascadeDecisions` in `src/log.ts`) so a flood of outcome entries cannot
push routing or cascade entries out of the last-N window.

No routing decision reads any of this. It exists so a later analysis can compare
cost and outcome per tier.

## Config additions

| key | default | meaning |
|---|---|---|
| `classifier.maxCostUsd` | `0.01` | sanity cap for a reported classifier/gate cost |
| `classifier.estimatedUsdPerCall` | unset | nominal cost recorded when the API reports none |

Both are optional; existing configuration files keep working.

## Tests

- `test/cascade.test.ts`: SSE sample with `prompt_tokens` inclusive of cache →
  normalised `input`; recorded strong/draft cost matches the host accounting;
  spend at/above the soft ratio → no `decisions` call, no fetch, `cascade-budget`
  entry; spend below → unchanged; gate attempt journaled and its cost recorded
  in the ledger when reported.
- `test/jev.test.ts`: `interpret` returns cost and tokens, honours
  `classifier.maxCostUsd`, flags capping; every attempt (fallback, timeout,
  error) produces a `classifier-call` journal entry; ledger ids stay unique
  across two attempts in the same millisecond.
- `test/policy.test.ts`: `proposed` and `taskKind` for every guard path.
- `test/router*.test.ts`: every routing journal entry carries the new fields, on
  both the "same tier" and the "transition" paths; classifier cost recorded.
- `test/spend.test.ts`: two ledger instances on one file record the same id once;
  stale lock does not lose a record; truncation does not double count.
- `test/outcome.test.ts` (new): outcome aggregation, correction detection, and
  attribution on an escalated step (`tier` = strong, `routedTier` = draft);
  `test/control.test.ts`: `rate` parsing and journal entry.

## Documentation

README gains: the new journal fields, the two config keys, the cascade budget
policy, the note that historical ledger entries are inflated by the old
accounting, and the rating command.

## Out of scope

- Repairing historical `spend.jsonl` / `decisions.jsonl` entries.
- A quality-driven routing policy.
- Ledger compaction or rotation.
- Reporting the classifier tariff in the GUI.

## Acceptance criteria

- A captured 12-05 escalation replayed through the cascade records a cost within
  10 % of the host's own accounting for the same tokens.
- With spend at or above the soft ratio, a cascade pass issues zero
  `decisions` calls and zero escalation fetches.
- Every routing journal entry carries `turn`, `taskKind`, `classifier`,
  `confidence`, `proposedTier`, `contextTokens`, `cachedTokens`.
- Two plugin instances recording the same message id produce one ledger line.
- Every classifier and gate attempt is journaled; a reported cost reaches the
  ledger capped by `classifier.maxCostUsd`, and an explicit `cost: 0` records
  nothing.
- Every assistant step of an auto session produces one `outcome` entry carrying
  both the serving tier and the routed tier, and `/tier-router rate 4` produces
  one `rating` entry with the same attribution. Neither appears in the GUI
  decision list.
- `bun test` and `bunx tsc --noEmit` pass; README documents the changes.

## Left to the builder

- Exact module split for the outcome aggregation (pure function + wiring in
  `index.ts`).
- Journal field ordering and whether `proposedTier` is omitted or `null` when no
  classifier ran (must be consistent and documented).
- Lock retry count and backoff.
- Whether the correction pattern list lives in a new module or next to the
  existing `ACK` pattern in `router.ts`.
