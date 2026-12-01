# opencode-tier-router

English | [Français](README.fr.md)

An OpenCode V2 plugin that picks the **model + variant** pair of a cost tier for
every request in an `auto` session, on Jev's advice.

- Jev ships with the OpenCode Go plan: `opencode-go/jev-1.14`, answered with
  `billing_source: "go-plus"` and cost 0. No external key.
  Decision models appear neither in `opencode models` nor in the chat picker
  (their type is `decision`), but `https://opencode.ai/inference/go/v1/models`
  does list them. Do not target `opencode/jev-1.14` (the Zen provider): that
  route is billed to OpenCode Models credits and answers `402` without them.
- Routing stays **inside the same provider** (`opencode-go` by default) through
  the native `experimental.model.resolve` hook: no HTTP rewriting, and
  authentication and the connection remain OpenCode's.
- When Jev is slow, unavailable or out of credit, a local heuristic takes over.
  A classifier failure never blocks the request.

## What it does not do

- No cross-provider routing: OpenCode rejects a model outside the request's
  provider.
- No per-tool or per-subagent routing.
- No real-time quota handling: the budget is an estimate derived from the token
  usage OpenCode reports (`session.step.started` / `session.step.ended`), not an
  API lookup.
- No replacement for `/model`: only sessions on `opencode-go/auto` are routed.

## Installation

The code lives in this repository and is linked from the OpenCode config:

```bash
ln -s "$PWD" ~/.config/opencode/plugins/tier-router
```

then in `~/.config/opencode/opencode.json`:

```jsonc
{ "plugins": [{ "package": "./plugins/tier-router" }] }
```

Select `opencode-go/auto` as the model afterwards. Check that the plugin loaded
with `opencode models | grep opencode-go/auto`.

## Configuration

There is exactly one source of settings:
`~/.local/share/opencode/tier-router/config.json`. It is created with the
defaults on first start. Nothing is read from `opencode.json`; if options were
present on that first start, they are copied once into the file and a banner in
the screen then asks you to remove them.

Edit it from **Settings → Tier Router** in OpenCode Desktop. The page is not
available in the standalone web app (`opencode serve` in a browser): the web
client never fetches plugin GUI bundles today, so no plugin settings page can
appear there (upstream request: anomalyco/opencode#60976). The RPC itself works
in the browser, so from the web app use the config file or ask the agent through
the `tier_router` tool.

In Desktop, the
screen covers the routing mode, the budget, the whole tier table (model, variant,
optional `usd` override), the classifier, the cache/downgrade knobs and the
per-task-kind floors. Saves are validated against the live catalogue, written
atomically, and applied to every running instance without a restart.

A file that stops parsing leaves the defaults active and shows the error; a file
whose tiers are no longer in the catalogue stops routing instead of silently
falling back, and says which tier is wrong.

After changing anything under `src/gui/`, rebuild the bundle and reload:

```bash
bun run build && opencode reload
```

`dist/gui-experimental.cjs` is committed because a symlinked local plugin has no
build step of its own; `bun test` fails if it is older than the sources.

## Default tiers

| tier | model | variant | $/M in → out | cache read | ctx / out |
| --- | --- | --- | --- | --- | --- |
| `quick` | glm-5.3-flash | `low` | 0.15 → 0.50 | 0.03 | 1M / 131k |
| `light` | deepseek-v4.1-flash | `low` | 0.15 → 0.60 | 0.003 | 1M / 384k |
| `standard` | mimo-v2.6-pro | — | 0.435 → 0.87 | 0.0036 | 1M / 131k |
| `pro` | qwen4-max | `high` | 1.50 → 4.50 | 0.075 | 1M / 262k |
| `strong` | kimi-k3.1-pro | `high` | 2 → 10 | 0.20 | 1M / 1M |
| `max` | gemini-4-argon | `high` | 4 → 20 | 0.20 | 1M / 65k |

`quick` and `light` cost the same but are specialised: glm for multimodal input
and long outputs, deepseek for everyday text with a 10× cheaper cache.
`standard` (mimo) breaks the 0.15 → 1.50 cliff between deepseek and qwen. `max`
is not a superset: gemini outputs at most 65k tokens, kimi 1M.

The table is validated against the live catalogue at load time: a tier whose
model or variant does not exist is dropped with a warning (default table) or
fails the load (explicit table). Fewer than 2 usable tiers means the plugin stays
inactive.

## Options

| key | default | purpose |
| --- | --- | --- |
| `providers` | `["opencode-go"]` | Providers where the `auto` alias is added and the hooks are installed. Read-only in the screen: changing it needs a restart. |
| `mode` | `"auto"` | `auto`, `shadow` (log without applying), `off`. |
| `tiers` | the table above | `[{ name, model, variant, usd? }]`; `variant: null` only when the model exposes no effort control; `usd` (`input`, `output`, `cacheRead`, `cacheWrite`) replaces a price missing from the catalogue. |
| `classifier.model` | `"opencode-go/jev-1.14"` | Decision model (falls back to `opencode-go/jev-1.13`). |
| `classifier.timeoutMs` | `900` | Total classifier budget. |
| `classifier.minPromptChars` | `12` | Below this, no routing. |
| `classifier.confidenceThreshold` | `0.34` | Below this, the current tier is kept. |
| `kindMinimumTier` | `plan/review → pro`, `debug/implement → standard` | Floor per task kind. |
| `budget.dailyUsd` / `monthlyUsd` | — | Machine-wide caps (every project, every session). |
| `budget.softRatio` / `hardRatio` | `0.7` / `0.9` | Past soft, upgrades stop; past hard, the cheapest tier is forced. |
| `cache.minTokens` | `20000` | Below this, the cache guard is ignored. |
| `cache.minTierDelta` | `1` | Minimum tier gap before a change is accepted with a warm cache. |
| `cache.maxPenaltyUsd` | `0.05` | Minimum saving required to change with a warm cache. |
| `downgradeDelta` | `1` | Minimum accepted drop, and only on the next user turn. |
| `fallbackTier` | `"quick"` | Tier served until a decision has been taken. |
| — | `~/.local/share/opencode/tier-router/decisions.jsonl` | Decision log (metadata only), fixed. |
| — | `~/.local/share/opencode/tier-router/spend.jsonl` | Spend ledger, fixed. |

## Decision

1. Shortcuts without a Jev call: prompt shorter than `minPromptChars`, slash
   command, acknowledgement.
2. Jev grades the request on four axes (task kind, complexity, deep-reasoning
   need, deserved tier) and returns a confidence.
3. Composition: `kindMinimumTier` floor, then the capacity guard (context and
   max output of the model), then budget, then stickiness, then cache.
4. Upgrades apply immediately; downgrades only on the next user turn, and only
   by at least `downgradeDelta` tiers.
5. `compaction`, `title` and `generate` always go to the cheapest tier.

## Log

One JSON line per decision, with no prompt content and no tool output:

```json
{"at":"2026-11-29T13:24:31.703Z","sessionID":"ses_…","kind":"primary","source":"jev","tier":"pro","model":"qwen4-max","variant":"high","spendTodayUsd":0.0123,"confidence":0.41,"classifier":"jev"}
```

`source` is one of `jev`, `jev-held`, `heuristic`, `sticky`, `tiny`, `cheap`,
`capacity`, `budget`, `cache`, `forced`, `fallback`.

## Cache measurement

Three requests in a warm session on `glm-5.3-flash`, through `opencode run`:

| request | model#variant | input | cache read |
| --- | --- | --- | --- |
| 1 | glm-5.3-flash#low | 2011 | 12912 |
| 2 | glm-5.3-flash#low | 326 | 14912 |
| 3 | glm-5.3-flash#max | 14663 | 768 |

Conclusion: **changing the variant invalidates the cache** on opencode-go. The
cache guard therefore applies to every tier change, variants included.

## Cost

OpenCode Go reports `cost: 0` for its models (subscription, no per-request
billing). The plugin therefore estimates the cost of each step:

- the step's model is read from `session.step.started`, so **every** session
  counts, including those that do not use `auto`;
- `input`, `output`, `reasoning`, `cache.read` and `cache.write` tokens are
  multiplied by the models.dev price of the served model, with reasoning billed
  at the output price;
- the cost reported by OpenCode is only used when it is non-zero.

For the next-call estimate behind the budget guard, the already-cached share is
billed at the `cacheRead` rate instead of the input rate: a warm 660k-token
session does not cost $2.64 but a few cents, so the router does not drop a tier
for no reason.

As a result the budget remains an **estimate**, not an invoice.

## Known limitations

- In confirmation mode, a communication error keeps the current tier and reports
  an error. A refusal is not repeated in the same turn for the same configuration
  and target, including after a restart. An interrupted or invalidated change
  after the durable `applying` checkpoint blocks subsequent changes.
- The settings screen uses the experimental GUI plugin API (`./gui-experimental`); a rename there can break the page until the plugin is updated.
- `experimental.model.resolve` and `experimental.generate.decisions` are marked
  experimental: an OpenCode change can break them. The plugin logs the error and
  lets the request go out on the current tier.
- The `auto` alias is re-added on every transform reload; a refresh of the
  managed catalogue can make it disappear for a few seconds.
- One Jev call per step (up to 4 per turn). No per-turn cache yet.
- The spend ledger is append-only and never pruned.

## Development

```bash
bun install
bun test
bunx tsc --noEmit
```
