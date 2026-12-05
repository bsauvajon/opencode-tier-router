# Design — `opencode-tier-router`

Date: 2026-11-29
Status: proposed (awaiting approval)

## Intent

An OpenCode V2 plugin that chooses, on every request, the **model and variant** to
use from a configurable ladder of tiers, relying on the Jev provided by the
`opencode` provider (no external key) and on the real cost of the session.

Why: `reasoning-router` only varies the effort of a single model and refuses
opencode-go models. Here, we want the opposite — one tier = one `(model, variant)`
pair — without HTTP rewriting, staying 100% OpenCode (Go or Zen).

## Non-goals

- Routing to another provider: impossible with `experimental.model.resolve`
  ("A model from another provider fails as unavailable").
- Tool-level or per-subagent routing.
- Graphical interface (bar under the composer, etc.).
- Real billing: the cost comes from what OpenCode reports, not from an API call.
- Replacing `/model`: the user's explicit choice remains sovereign outside the alias.

## Anti-goals

- Silently modifying a session that does not use the `auto` alias.
- Blocking or failing a request because Jev is slow/unavailable.
- Sending code or tool outputs to the classifier.
- Writing prompts, credentials or raw errors to the logs.

## Constraints

- OpenCode V2 ≥ 2.0.18 (tested here on 2.4.2), Promise plugin (`Plugin.define`).
- Target providers: `opencode-go` and `opencode` (Zen) — both served by
  `@ai-sdk/openai-compatible`, hence the same mechanics, configurable providers.
- Jev: `opencode/jev-1.14` (fallback `jev-1.13`), via `ctx.experimental.generate.decisions`.
  Verified API: `predicate` / `choice` / `score` questions, answers with
  `probability` or `confidence`, and the classifier's `cost`/`tokens`.
- No secrets in the config. No runtime dependency outside `@opencode/plugin`.

## Approaches considered

1. **`auto` alias + `experimental.model.resolve` hook** (chosen).
   We add an `auto` model to the existing provider; on each resolution, if the
   requested model is `auto`, we replace it with the `(model, variant)` of the
   decided tier. Native: no body to rewrite, the provider's authentication and
   connection remain OpenCode's. The session keeps `auto` as the selected model;
   only the assistant message carries the real model.
2. **HTTP rewriting** (like `reasoning-router`).
   `http.request` hook, replacing the `model` field and the effort in the body.
   Works for any provider, but depends on the real protocol (openai-compatible
   vs responses), fragile with every change, and duplicates auth. Rejected.
3. **Transparent interception of all opencode-go models** (Hermes-style).
   No alias to select, but overrides the user's explicit choices and surprises
   in case of a bug. Rejected for v1; can be re-enabled via `scope: "all"` later.

## Design

### 1. Alias

`setup()` registers an `auto` model under each configured provider
(`providers: ["opencode-go"]` by default) via `ctx.model.transform`:

```ts
editor.update(providerID, "auto", (model) => {
  model.name = "Auto (tier router)"
  model.capabilities = { ...source.capabilities, input: ["text"], output: ["text"] }
  model.limit = source.limit
})
```

`auto` is a clone of the capabilities of the weakest model in the ladder, so as
never to promise a capability that the chosen tier does not have.

First step of the plan (verification spike, before everything else): confirm
that a model added to `opencode-go` appears and that a request reaches it
(`ctx.model.list("opencode-go")` + a test session).

### 2. Decision

`experimental.model.resolve` hook, scoped `{ providerID }`, ignored if
`event.model.id !== "auto"` or `event.kind === "title"`.

For `kind === "compaction"`: cheapest tier (summary = mechanical task).

For `kind === "primary"`:

1. Shortcuts, without a Jev call:
   - user text < `minPromptChars` (default 12) → current tier unchanged;
   - slash command, short ack, continuation (`"continue"`, `"go"`, `"ok"`) →
     unchanged;
   - no new user turn since the last routing and tier unchanged by the policy →
     unchanged.
2. Otherwise Jev call (`timeoutMs` budget, default 900 ms) with bounded input:
   current message, up to 3 previous user/assistant turns truncated to 2,000
   characters, name of the active model, context size estimate, and the spend
   snapshot (day/month). Never raw tool output.
3. Questions (same axes as `hermes-jev-routing`):
   - `task_kind` (choice): `plan | implement | debug | refactor | review | explain | chat`
   - `complexity` (score, 5 levels)
   - `deep_reasoning` (predicate)
   - `deserved_tier` (score, 5 levels, labels = configured tiers)
4. Composition: `tier = max(deserved_tier, kindMinimumTier[kind])`, then applies
   the cost policy (§4). If `confidence < confidenceThreshold` (default 0.34)
   on `deserved_tier`, the current tier is kept.
5. Jev failure/timeout → local heuristic (`debug|error|trace|race|
   refactor|architecture|plan` keywords + length + recent tool errors), then
   `fallbackTier` (default: current tier, otherwise 0).

### 3. Tier table

Configured in the plugin options; each entry fixes **model and variant**
(`variant: null` for a model without reasoning control). Shipped default:

```jsonc
"tiers": [
  { "name": "quick",    "model": "glm-5.3-flash",       "variant": "low"  },
  { "name": "light",    "model": "deepseek-v4.1-flash", "variant": "low"  },
  { "name": "standard", "model": "mimo-v2.6-pro",       "variant": null   },
  { "name": "pro",      "model": "qwen4-max",           "variant": "high" },
  { "name": "strong",   "model": "kimi-k3.1-pro",       "variant": "high" },
  { "name": "max",      "model": "gemini-4-argon",      "variant": "high" }
]
```

Justification of the first three rungs:

- `quick` and `light` are at the same price (0.15/M in) but **specialised**: glm
  for multimodal (video) and long outputs (131k) with an expensive cache (0.03);
  deepseek for everyday text with a 10× cheaper cache (0.003) and 384k output.
  They are two uses, not two price steps.
- `standard` (`mimo-v2.6-pro`, 0.435 / 0.87, cache 0.003625, multimodal) breaks
  the 0.15 → 1.50 cliff that existed between deepseek and qwen. Without it, every
  "implement" classified *standard* cost 10× the previous tier.
- `pro` (`qwen4-max`) writes its cache at 1.875/M: switching model to this tier
  in a warm session is expensive, which the cache policy must reflect.

Variants must exist for the model (`reasoning_options` from models.dev);
`variant: null` is allowed only when the model exposes no effort
(`mimo-v2.6-pro`), and refused otherwise.

The table above is the **shipped default**. At load, each entry is validated
against the provider's real catalogue: missing model → entry discarded with a
warning naming the tier; missing variant → same; fewer than 2 remaining valid
tiers → the plugin refuses to activate and explains it in the log (no silent
single-tier routing). An **explicit** configuration error (table provided by the
user) remains loud and blocking.

Prices: read from the provider's `model.cost` (models.dev), with a possible
per-tier override (`usd: { input, output, cacheRead }`) for a provider without
prices.

### 3 bis. Capacity guard

A more expensive tier is not a superset: `gemini-4-argon` caps at 65k output
tokens while `kimi-k3.1-pro` outputs 1M. Before applying a tier, we check that
it covers the turn's need:

- `limit.context` ≥ estimated context (system + messages + tools);
- `limit.output` ≥ expected output (`options.maxTokens`, otherwise the max output
  of the current model).

If the decided tier does not cover, we take the **cheapest** of the covering
tiers; if none covers, we keep the current model. This guard applies both to
upgrades and downgrades.

### 4. Cost policy

- **Machine-wide budget**: optional `budget.dailyUsd` / `budget.monthlyUsd`,
  `softRatio` 0.7, `hardRatio` 0.9. A single cap for the whole machine, not a
  per-project cap. Counter fed by `session.step.ended` (`cost`, `tokens`,
  `assistantMessageID`) from **all** sessions, including those that do not use
  `auto`. Persistence: append-only log shared by all projects
  (`~/.local/share/opencode/tier-router/spend.jsonl`) with deduplication by
  `assistantMessageID`, rather than `ctx.storage` (whose per-location scope is
  not guaranteed and would count the same spend N times when N projects load the
  plugin). Day/month aggregates recomputed at load, reset on local day/month
  change.
- Below `softRatio`: one cannot go above the tier whose estimated cost of a
  typical call (turn input tokens × input price + `maxTokens` × output price)
  exceeds the remaining margin.
- Above `hardRatio`: floor at the cheapest tier, whatever Jev says.
- **Cache**: changing model invalidates the prompt cache. Until measurement
  proves otherwise (see measurement step below), **every** tier change —
  variant included — is treated as a cache change and subject to the same guard.
  If the last step read more than `cache.minTokens` (default 20,000) from cache,
  a change is accepted only if the tier gap ≥ `cache.minTierDelta` (default 1)
  and the estimated saving exceeds `cache.maxPenaltyUsd` (default 0.05);
  otherwise the current pair is kept.
- **Prior measurement** (plan step, before finalising this policy): warm session
  of 2 identical requests, then same model with a different variant, comparison
  of the `cacheRead`/`cacheWrite` tokens reported by `session.step.ended`.
  Result recorded in the README. If the cache survives a variant change, the
  guard is relaxed for variant changes only; it is never relaxed for a model
  change.
- The Jev classifier cost (`cost` of the decisions answer) is added to the
  counter, so as not to make it invisible.

### 5. Stickiness

Per session: `{ tier, model, variant, lastTurnID }`. Immediate upgrade. Downgrade
only on the first following user turn (marked by the `prompt` hook) and if the
decision is lower by at least `downgradeDelta` (default 1). Goal: not to oscillate
between two neighbouring tiers from one turn to the next.

### 6. Modes and observability

- `mode: "auto" | "shadow" | "off"` (default `auto`).
  - `auto`: the decision is applied.
  - `shadow`: `auto` is **still resolved** to the session's sticky tier
    (initialised to the cheapest tier, or to `fallbackTier`) so that the request
    succeeds; the computed decision is logged as `wouldRouteTo`, never applied.
    This is the verification mode: we compare what Jev wanted to what was
    served, without risking a bad routing.
  - `off`: hook not registered.
- JSONL log (`decisionsLogPath`, default
  `~/.local/share/opencode/tier-router/decisions.jsonl`): timestamp, session,
  kind, decided tier, served model/variant, source (`jev|heuristic|sticky`),
  confidence, classifier cost, reason for any refusal. No prompt content, no
  tool output.
- `/tier-router` command: shows the current tier, the day's spend, and `last`
  (last decision). Minimal `tier_router` tool to force a tier on the current
  session (`sessionID` + `tier`), useful for testing.

### 7. Delivery

- Code in `~/.config/opencode/plugins/tier-router/` (local folder, no build),
  declared in `opencode.json`: `{ "package": "./plugins/tier-router", "options": { ... } }`.
- Git repository `opencode-tier-router` with `README.md` (installation, options,
  tier table, limits), `src/`, `test/`, and this design.
- Tests: `bun test` (unit: tier composition, cost policy, cache, stickiness,
  config parsing/validation, heuristic fallback).
- Final verification: real session in `shadow` (log), then `auto` (served model
  verified in the assistant message), then simulated soft/hard budget.

## Risks

- A model added to a managed provider (`opencode-go`) could be overwritten by a
  catalogue refresh. Mitigation: transform reapplied on each reload;
  non-regression test at startup.
- `experimental.*` may change: the hook and `generate.decisions` are marked
  experimental. Mitigation: detection at load + clear message, no silent crash.
- Jev may be slow: short budget, heuristic fallback, and never blocking the
  request.

## Decisions made by the builder (to be reviewed)

1. **`shadow` resolves `auto`** to the sticky tier (default: the cheapest) and
   only logs the computed decision. Otherwise, every `auto` request would fail in
   shadow.
2. **Budget = machine cap**, shared spend log with deduplication by
   `assistantMessageID`, independent of `ctx.storage`'s scope.
3. **Tier table = shipped default with 6 rungs** (`quick, light, standard, pro,
   strong, max`), `mimo-v2.6-pro` inserted to break the 0.15 → 1.50 cliff,
   validated against the real catalogue: unknown entries discarded with a
   warning, activation refused below 2 valid tiers.
4. **Cache: conservative first.** Every tier change is guarded as a cache change
   until the `cacheRead` measurement planned in the plan.
5. **`kind === "generate"`** (titles, transient calls) → cheapest tier, like
   `compaction`.
6. An explicit `tier_router` (tool) takes precedence over Jev's decision but
   **not** over the `hardRatio` budget floor.
7. **Capacity guard** before any routing: a more expensive tier is not a
   superset (`gemini-4-argon` outputs 65k tokens max, `kimi-k3.1-pro` 1M). If the
   tier does not cover context/output, take the cheapest that covers.
8. **`variant: null`** allowed only for a model without effort control
   (`mimo-v2.6-pro`); refused if the model exposes `reasoning_options`.

## Open questions

None blocking.
