# opencode-tier-router

![opencode-tier-router](docs/banner.jpg)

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
- No override of OpenCode's own title/compaction model: the router only rewrites
  requests already on `auto`. Pick the hidden title agent's model with
  `agents.title.model` in `opencode.json`.
- No real-time quota handling: the budget is an estimate derived from the token
  usage OpenCode reports (`session.step.started` / `session.step.ended`), not an
  API lookup.
- No replacement for `/model`: only sessions on `opencode-go/auto` are routed.

## Quality cascade (experimental)

For `auto` sessions, an optional second pass judges the **actual draft** with
Jev and replays the request against a stronger tier only when the draft fails.
The gate is a `sufficient` predicate thresholded on `probability` (0.5 by
default), costs nothing on the Go plan, and applies only to final-text steps
(no tool calls). Every failure path is fail-open: the draft is served unchanged.
Start with `shadow` to measure without escalating:

```jsonc
"cascade": {
  "mode": "off",            // off | shadow | auto
  "targetTier": "pro",      // must exist in tiers
  "gateThreshold": 0.5,
  "gateTimeoutMs": 1500,
  "fetchTimeoutMs": 30000
}
```

See `docs/faisabilite-cascade.md` and the design spec under
`docs/superpowers/specs/` for the measured accuracy and limits.

## Installation

### From npm (recommended)

```bash
opencode plugin add opencode-tier-router
```

or by hand in `~/.config/opencode/opencode.json`:

```jsonc
{ "plugins": ["opencode-tier-router"] }
```

OpenCode installs the package and its dependencies itself: no clone, no `bun install`.
A bare name stays on the version it installed; run `opencode plugin update` to move to
the latest release, or pin it (`"opencode-tier-router@0.1.0"`, or
`"opencode-tier-router@^0.1.0"` to follow patches).

If you previously used the development symlink, remove it first with
`rm ~/.config/opencode/plugins/tier-router` (this deletes only the link, not the
checkout it points to) and drop the `./plugins/tier-router` entry from `plugins`.

### From a release archive

Download `opencode-tier-router-vX.Y.Z.tar.gz` from the repository releases, then:

```bash
(
  target=~/.config/opencode/plugins/tier-router
  if [ -L "$target" ]; then
    echo "$target is a development symlink; remove only the symlink, then re-run" >&2
    exit 1
  fi
  mkdir -p "$target" &&
  tar -xzf opencode-tier-router-vX.Y.Z.tar.gz -C "$target" --strip-components=1 &&
  cd "$target" && bun install --frozen-lockfile
)
```

If you previously used the development symlink, remove it first (see above).

then in `~/.config/opencode/opencode.json`:

```jsonc
{ "plugins": [{ "package": "./plugins/tier-router" }] }
```

### Development (symlink)

```bash
bun install
ln -s "$PWD" ~/.config/opencode/plugins/tier-router
```

Use the same `plugins` entry as the archive install.

Select `opencode-go/auto` as the model afterwards. Check that the plugin loaded
with `opencode models | grep opencode-go/auto`.

### `Model auto isn't included in OpenCode Go`

`auto` is a plugin-local alias, not a model in the Go plan: OpenCode Go cannot
serve it. This 400 means a request reached the gateway before the
`experimental.model.resolve` hook rewrote it. `opencode models` listing the alias
only proves the model transform ran, not that routing is active. Check that:

- the plugin loaded and its configuration is valid (`mode` is `auto` or `shadow`,
  not `off`);
- the session's saved tier identity still exists in `tiers` (a removed model is
  refused rather than silently substituted);
- the session is not blocked by an ambiguous `applying` transition.

The decision log and `/tier-router` report the last state; reload or restart
OpenCode after fixing the configuration.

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

In Desktop, the screen covers the routing mode, feedback setting, budget, the
whole tier table (model, variant, optional `usd` override), the classifier, the
cache/downgrade knobs and the per-task-kind floors. Saves are validated against
the live catalogue, written atomically, and applied to every running instance
without a restart.

An invalid configuration at startup blocks routing and reports the error. After a
valid configuration has loaded, an invalid reload keeps the last valid one and
reports the error. The settings page reports tiers that fail catalogue validation.

After changing anything under `src/gui/`, rebuild the bundle and reload:

```bash
bun run build && opencode reload
```

`dist/gui-experimental.cjs` is committed because a symlinked local plugin has no
build step of its own; `bun test` compares its content with a fresh in-memory build.

## Default tiers

| tier | model | variant | $/M in → out | cache read | ctx / out |
| --- | --- | --- | --- | --- | --- |
| `quick` | beam-contributor | `low` | 0 → 0 | 0 | 1M / 131k |
| `light` | hy4-flash | `none` | 0.07 → 0.281 | 0.003 | 1M / 65k |
| `standard` | deepseek-v4.1-flash | `high` | 0.15 → 0.60 | 0.003 | 1M / 384k |
| `pro` | minimax-m4 | `high` | 0.80 → 3.10 | 0.05 | 1M / 262k |
| `strong` | qwen4-max | `high` | 1.50 → 4.50 | 0.075 | 1M / 262k |
| `max` | kimi-k3.1-pro | `max` | 2 → 10 | 0.20 | 1M / 1M |

`quick` (beam-contributor) bills 0 and keeps a 131k output. `light` (hy4-flash) is
the cheapest paid text tier but caps output at 65k. `standard` raises that cap to
384k for the same cache price. `pro` (minimax-m4) doubles the output cap to 262k
before `strong` flips to the qwen price. `max` (kimi) is not a superset in price
but removes the output cap: 1M tokens.

The settings screen checks tier edits against the live catalogue before saving.
With fewer than 2 usable tiers, multi-tier routing is inactive. If the source
model is available, a fresh session can use it as a fallback; a missing previous
tier is not silently replaced.

## Options

| key | default | purpose |
| --- | --- | --- |
| `providers` | `["opencode-go"]` | Providers where the `auto` alias is added and the hooks are installed. Read-only in the screen: changing it needs a restart. |
| `mode` | `"auto"` | `auto`, `shadow` (log without applying), `off`. |
| `feedback` | `"information"` | `information` or `confirmation`, independently of `mode`. |
| `tiers` | the table above | `[{ name, model, variant, usd? }]`; `variant: null` only when the model exposes no effort control; `usd` (`input`, `output`, `cacheRead`, `cacheWrite`) replaces a price missing from the catalogue. |
| `classifier.model` | `"opencode-go/jev-1.14"` | Decision model (falls back to `opencode-go/jev-1.13`). |
| `classifier.timeoutMs` | `900` | Total classifier budget. |
| `classifier.minPromptChars` | `12` | Below this, no routing. |
| `classifier.confidenceThreshold` | `0.34` | Below this, the current tier is kept. |
| `classifier.maxCostUsd` | `0.01` | Sanity cap for a reported classifier or gate cost. |
| `classifier.estimatedUsdPerCall` | — | Nominal cost recorded when the provider reports none (classifier and gate models are billed outside the chat catalogue). |
| `kindMinimumTier` | `plan/review/refactor → pro`, `debug/implement/explain → standard`, `chat → quick` | Floor per task kind. |
| `budget.dailyUsd` / `monthlyUsd` | — | Machine-wide caps (every project, every session). |
| `budget.softRatio` / `hardRatio` | `0.7` / `0.9` | Budget thresholds influence the proposed tier; confirmation can keep the current tier. |
| `cache.minTokens` | `20000` | Below this, the cache guard is ignored. |
| `cache.minTierDelta` | `1` | Minimum tier gap before a change is accepted with a warm cache. |
| `cache.maxPenaltyUsd` | `0.05` | Minimum saving required to change with a warm cache. |
| `downgradeDelta` | `1` | Minimum accepted drop, and only on the next user turn. |
| `fallbackTier` | `"standard"` | Tier served until a decision has been taken. |
| — | `~/.local/share/opencode/tier-router/decisions.jsonl` | Decision log (metadata only), fixed. |
| — | `~/.local/share/opencode/tier-router/spend.jsonl` | Spend ledger, fixed. |

## Decision

1. Shortcuts without a Jev call: prompt shorter than `minPromptChars`, slash
   command, acknowledgement.
2. Jev grades the request on four axes (task kind, complexity, deep-reasoning
   need, deserved tier) and returns a confidence.
3. Composition: `kindMinimumTier` floor, then the capacity guard (context and
   max output of the model), then budget, then stickiness, then cache.
4. Upgrades are proposed immediately; downgrades only on the next user turn, and
   only by at least `downgradeDelta` tiers. Confirmation, when enabled, precedes
   a change.
5. In information mode, `compaction`, `title` and `generate` use the cheapest
   tier. In confirmation mode they use the current tier without another question
   or change, which can cost more.

## Routing feedback and confirmation

The global `feedback` setting defaults to `"information"`, including for older
configurations without this key. Set it to `"confirmation"` in the config file
or Desktop settings to ask before changes. It is independent of `mode`:
`auto` applies routing choices, subject to confirmation when enabled; `shadow`
reports simulations without applying or confirming them; and `off` does not
route or ask for confirmation.

Desktop and terminal show session-specific toasts for the first selection and
changes, including tier, model, variant and the available reason. Toasts stay on
screen for 15 seconds so the transition can be read: the headline carries the
tier names, and models, variants and the reason appear under it. They state what
**Tier Router selected** in its resolution hook: this does not prove execution
or the final model after later hooks or plugins. `session.step.started` instead
reports the model observed for step accounting; it does not confirm the router's
selection. An unchanged shadow simulation is not announced repeatedly. The
standalone web app receives no informational toast or automatic
conversational summary. In confirmation mode, the native form remains available
in OpenCode clients that support forms, including web.

In confirmation mode, a proposed tier, model or variant change requires approval,
including the first choice when it differs from the fallback tier and changes
requested with `tier_router`. The tool records a force request; it does not
immediately apply a model. The native form is independent of permission
auto-approval. Accept applies the proposal; reject or close keeps the current
tier. If no answer is processed within 60 seconds after the server confirms form
creation, the proposal is accepted automatically. The first decision **processed**
wins: a refusal clicked before the deadline can arrive too late. Targeted form
cleanup after interruption, timeout or error is best effort, so a form can remain
visible if cleanup fails.

A creation, host-verification or communication error keeps the current tier and
reports an error; it is not a timeout. Stop before application invalidates the
proposal, preventing a late response or deadline from applying it. Refusing a
budget-driven downgrade can exceed the estimated budget, including its hard
limit. Refusing a capacity-driven upgrade keeps the current model, so the request
can fail if that model cannot handle the context.

Confirmation uses the shared OpenCode service after verifying that it is the
plugin's host. In standard `--standalone`, the private server's address and
authentication are not provided to the plugin, so confirmation is unavailable
and the current tier is kept. An embedded SDK host without HTTP also needs an
explicit application integration, which this plugin does not provide.

## Log

Metadata-only JSON lines distinguish proposals, decisions and selections. A
`proposalID` correlates a proposal with its decision, whose `outcome` records
acceptance, refusal or error; an acceptance records `reply`, `timeout` or
`automatic` as its provenance. A selection is logged only after its durable
checkpoint succeeds. Entries contain no prompt, tool output or secret:

```json
{"at":"2026-11-29T13:24:31.703Z","sessionID":"ses_…","kind":"primary","source":"jev","phase":"selected","proposalID":"…","tier":"pro","model":"qwen4-max","variant":"high","spendTodayUsd":0.0123,"confidence":0.41,"classifier":"jev"}
```

`source` is one of `jev`, `jev-held`, `heuristic`, `sticky`, `tiny`, `cheap`,
`capacity`, `budget`, `cache`, `forced`, `fallback`, `cascade`, `cascade-budget`,
`cascade-gate-error`, `cascade-capacity`, `cascade-fetch-error`, `classifier-call`,
`gate-call`, `outcome`, `rating`.

Every routing decision also carries `turn`, `taskKind`, `classifier`,
`confidence`, `proposedTier`, `proposedIndex`, `contextTokens`,
`cachedTokens`, `classifierCostUsd` and `classifierTokens`. `kind` remains the
resolve kind (`primary`/`title`); `taskKind` is the classifier's task kind.

`outcome` entries log the per-step quality signal: `servedTier`, `servedModel`,
`servedVariant`, `routedTier`, `routedModel`, `finish`, `toolCalls`,
`toolFailures`, `escalated`, and `corrected`. `rating` entries log
`/tier-router rate <1-5>` results. Neither carries a `tier` key, so they do not
appear in the GUI decision list. Neither contains prompt or response text.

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

- the model observed at `session.step.started` is used for accounting, so
  **every** session counts, including those that do not use `auto`; this is not
  proof of the router's earlier selection;
- `input`, `output`, `reasoning`, `cache.read` and `cache.write` tokens are
  multiplied by the models.dev price of the served model, with reasoning billed
  at the output price;
- the cost reported by OpenCode is only used when it is non-zero.

For the next-call estimate behind the budget guard, the already-cached share is
billed at the `cacheRead` rate instead of the input rate: a warm 660k-token
session does not cost $2.64 but a few cents, so the router does not drop a tier
for no reason.

As a result the budget remains an **estimate**, not an invoice.

The quality cascade measures its own cost from the SSE stream. The provider's
`prompt_tokens` includes the cached share, so the plugin bills only the fresh
part at the input rate and the cached part at the cache rate; a warm 100k-token
step therefore costs cents, not dollars. Entries written before this change
overstate cascade cost by roughly 5× and are not rewritten.

The cascade stops as soon as spend reaches the soft budget ratio: no gate and
no escalation run, and the draft answer is served. Setting `mode: shadow` keeps
this observable without applying it.

`/tier-router rate <1-5>` records a quality rating for the last assistant step
of the session, correlated with the tier that served it.

## Known limitations

- Refused targets are not proposed again in the same turn for the same
  configuration and origin, even after another target is refused or after a
  restart. A new turn or changed configuration clears these refusals.
  Interruption or a crash between the durable
  `applying` checkpoint and the final selection checkpoint can leave an ambiguous
  `applying` state that blocks subsequent transitions. No automatic repair is
  provided. On recovery, a valid durable `selected` state remains authoritative;
  it still does not prove execution. If an ambiguous `applying` state contains a
  form ID, recovery attempts targeted cancellation on a best-effort basis without
  clearing the state or unblocking the transition. While blocked, prompt turns do
  not change that saved state and force requests are rejected.
- An error after the router mutates a model is reported as an ambiguous selection,
  not as proof that the previous tier was retained. A valid durable `selected`
  checkpoint remains authoritative on recovery even if its write reported an
  error and restoring `applying` also failed.
- If a session's selected identity is missing from the current configuration,
  the router does not substitute another tier or erase the saved identity. It
  logs an `identity_missing` metadata diagnostic once while the condition
  persists; after the session is loaded, `/tier-router` reports the unavailable
  identity instead of claiming there was no routed request. Before the session is
  loaded, the command only reports that routing status is unavailable.
- The settings screen uses the experimental GUI plugin API (`./gui-experimental`); a rename there can break the page until the plugin is updated.
- `experimental.model.resolve` and `experimental.generate.decisions` are marked
  experimental: an OpenCode change can break the integration.
- The `auto` alias is re-added on every transform reload; a refresh of the
  managed catalogue can make it disappear for a few seconds.
- One Jev call per step (up to 4 per turn). No per-turn cache yet.
- The spend ledger is append-only and never pruned. It may contain historical
duplicate lines (one per plugin instance on the machine); `snapshot()` and
`daily()` deduplicate by message id, so budget figures stay correct.
- Interactive acceptance on OpenCode 2.4.2 has not been performed for Desktop,
  terminal, web or standalone. The locally available OpenCode 2.4.5 is not a
  substitute for that validation.

## Development

```bash
bun install
bun test
bunx tsc --noEmit
```

`bun test` also packs the npm tarball (`npm pack --dry-run`) and checks that every
plugin part is inside and that tests, docs and tooling stay out, so a broken `files`
list fails before a tag is pushed. npm must be on the `PATH` for that check; CI pins
Node 24.

### Releasing

1. Bump `version` in `package.json` and merge to `main`.
2. `git tag v<version> && git push origin v<version>`.

The `Release` workflow then checks the tag against `package.json`, re-runs typecheck,
tests and the bundle freshness check in a job without publish rights, then publishes to
npm through trusted publishing (OIDC: no token in the repository) and creates the GitHub
release with the source archive. A version already on npm and an existing GitHub release
are skipped, so the workflow can be re-run.

The very first publish of a new package cannot use trusted publishing: npm requires the
package to exist before a trusted publisher can be attached. Publish `0.1.0` once by
hand (`npm publish --access public`, npm login with 2FA), then add the trusted
publisher on npmjs.com — GitHub Actions, user `bsauvajon`, repository
`opencode-tier-router`, workflow filename `release.yml`, with `npm publish` allowed.
A new trusted publisher must complete its first successful publish within 2 days: the
`v0.1.0` tag does not count (that version is already on npm, so the workflow skips it),
so publish the next version through the workflow within 2 days or the configuration
expires and has to be created again.
