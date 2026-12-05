# Design — Cascade with Jev quality gate (`opencode-tier-router`)

Date: 2026-11-29
Status: in progress
Requested by: Brice
Feasibility: `docs/faisabilite-cascade.md` §10 — phase 0 GO (HTTP confirmed, response replacement validated, real escalation 200, Jev judges 97% / 0 false accepts at threshold 0.5, p95 310 ms, cost 0).

## Problem

The v1 router chooses a tier *a priori* (before execution) on Jev's advice. It never
judges the **actual output**: an insufficient draft produced by a low tier is
served as is, without escalation. This is the fundamental gap with the *Cascade*
pattern of GitHub HydraFusion/Copilot Fusion, where a quality gate escalates to a
strong model only if the draft fails — which produces most of the saving (−67% announced).

## Solution

After delivery, for `auto` sessions, the plugin lets the draft tier produce
its response, **judges that response with Jev** (cost 0), and replays the request against a
strong tier only if the judgment is insufficient. Everything is transparent: same
provider, same auth, the session sees only a final response. A `shadow` mode
logs gate decisions without applying them, to measure before enabling.

MVP scope: **final-text steps** (responses without tool calls) — the scope
validated by the calibration. Intermediate steps with tool calls are not gated.

## Scope

- New `src/cascade.ts` module + `http.response` hook (scoped provider, `kind=primary`).
- Jev gate via `ctx.experimental.generate.decisions`: `sufficient` predicate, threshold on
  `probability` (default 0.5). Input: task (last user prompt) + **full draft**.
- Escalation: plugin-side fetch reusing `event.request` (native auth), swap
  `body.model` + `body.reasoning_effort` to `cascade.targetTier` (default `pro`),
  removing `content-length`, replacing `event.response`.
- Capacity guard on the target (context / max output).
- Two-pass accounting: hidden draft tokens recorded in the ledger, step price
  corrected towards the model actually served.
- Modes `cascade.mode : off | shadow | auto` (default `off`).
- Extended `decisions.jsonl` log (metadata only) + validated config keys.
- Unit tests `bun test` + `--standalone` smoke.

## Out of scope

- "Approach" gate (first step of the turn, with tool calls): not calibrated → later
  phase, after additional calibration.
- Gate on intermediate steps with tool calls, gate per tool / per subagent.
- *Critique* pattern (cross-family review + revision): another study.
- Cross-provider routing (still impossible via resolve).
- Live UX progress during buffering (phase 2); cascade GUI page (phase 2).
- Fine cancellation/interruption of the escalation (phase 2); the MVP bounds the risk with a
  fetch timeout.
- Replacement for `/model`: sessions outside the `auto` alias are not gated.

## Anti-goals

- Block/fail a request because of the gate or the escalation → **fail-open**
  (gate timeout/error → draft served; escalation fetch error → draft served).
- Write draft/prompt content to the log (metadata only).
- Gate a session that does not use `auto` (explicit choice is sovereign).
- Escalate when the draft tier is already ≥ target (nothing to gain).

## Constraints

- OpenCode V2 / `@opencode/plugin` 2.4.2, plugin Promise.
- opencode-go primary = HTTP `/inference/go/openai/v1/chat/completions` (SSE,
  `stream_options.include_usage:true`, usage + `opencode` block in the last chunk).
- Encoded variant = top-level `reasoning_effort`; `default`/`null` → field absent.
- `event.request` re-readable at response time (`clone().text()`), `authorization` auth present.
- The `decisions` predicate returns `probability` (NOT `choice`) → threshold it.
- No runtime dependency outside `@opencode/plugin`. No secret in the config.

## Design

### 1. Eligibility

`http.response` hook, scoped `{ providerID }`, active only if:
- `cascade.mode != off`;
- `event.kind === "primary"`;
- session routed `auto` (the router resolved this step);
- draft tier index < `targetTier` index (otherwise nothing to escalate);
- **final text** response: parsing of the buffered SSE → no `tool_calls` in the
  `choices` and `finish_reason == "stop"` (or `finish_reason` absent with non-empty
  textual content). `finish_reason=="length"` is not gated (truncated response).
  If tool calls → no gate, response rendered intact.

The response is cloned then buffered (`clone().text()`); the original is not
disturbed in shadow/off mode.

### 2. Gate

`decisions(model jev, input=[{text: TASK}, {text: DRAFT full}], questions=[predicate sufficient])`.
- `TASK` = last user prompt (text). `DRAFT` = full assistant text of the SSE.
- `p = answers.sufficient.probability`; `accepted = p >= cascade.gateThreshold` (0.5).
- `cascade.gateTimeoutMs` (default 1500); timeout/error/input too large → **fail-open**
  (accepted, log `source: "cascade-gate-error"`).
- Jev's cost (if non-zero) is recorded in the ledger like the existing classifier.

### 3. Escalation (auto mode, rejection)

- Target = `cascade.targetTier` (default `pro`). Capacity guard: if the target does not
  cover context/output, take the cheapest covering tier with index > draft; otherwise
  accept the draft (log `capacity`).
- `const b = JSON.parse(await event.request.clone().text())` ;
  `b.model = target.model` ; `b.reasoning_effort = target.variant` (or delete if null) ;
  `headers = new Headers(event.request.headers)` ; `headers.delete("content-length")`.
- `fetch(event.request.url, { method:"POST", headers, body: JSON.stringify(b), signal })`
  with `AbortController` + timeout (`cascade.fetchTimeoutMs`, default 30000).
- `event.response = new Response(strongText, { status, headers })`.
- Fetch error / non-200 → fail-open: render the buffered draft response, log.

### 4. Accounting

- **Pass (draft accepted)**: OpenCode accounts for the draft natively; nothing to correct.
- **Escalation**: OpenCode accounts for the strong response rendered, but `session.step.started`
  announced the draft model. The cascade is the **sole owner** of
  accounting on this path: it records the draft cost (hidden pass) and
  the strong pass cost at the target price, then marks the message `consumed`
  so that the `session.step.ended` handler in `index.ts` skips its own
  `ledger.record` (it keeps updating `lastStep`). `servedOverride`
  is therefore not used.
- Cascade log: `draftTier/draftModel`, `gateProbability`, `gateThreshold`,
  `accepted`, `escalated`, `targetTier/targetModel`, `draftTokens`, `strongTokens`,
  `gateMs`, `fetchMs`, `source`. No content.

### 5. Modes

- `off`: hook inactive (early return), no gate call.
- `shadow`: gate executed, log `wouldEscalate` + probability, **draft response
  rendered** (no escalation fetch). Measures the real P(failure) with no quality risk.
- `auto`: gate + escalation applied.

### 6. Config

New `cascade` block in `config.json` (validated like the rest):
```jsonc
"cascade": {
  "mode": "off",            // off | shadow | auto
  "targetTier": "pro",      // must exist in tiers
  "gateThreshold": 0.5,     // 0..1
  "gateTimeoutMs": 1500,
  "fetchTimeoutMs": 30000
}
```
`targetTier` missing from the catalogue → cascade inactive + log warning (like
tier validation). `status` RPC extended with the cascade state; GUI in phase 2.

## Acceptance criteria

- [x] `mode=off` → no gate call, intact response, no cascade entry in the log.
- [x] `mode=shadow`, eligible final-text step → gate executed, log `wouldEscalate`
      + probability, served model = draft (no escalation fetch).
- [x] `mode=auto`, `p >= threshold` → draft served, log `accepted=true`, no escalation.
- [x] `mode=auto`, `p < threshold` → escalation fetch to `targetTier`, `event.response`
      replaced, stream model = target, log `escalated=true` + tokens of both passes.
- [x] Draft response with tool calls → not gated, rendered intact, no Jev call.
- [x] Gate timeout/error → fail-open: draft served, log `cascade-gate-error`.
- [x] Escalation fetch error / non-200 → fail-open: draft served, log.
- [x] `targetTier` outside the catalogue → cascade inactive, clear log warning.
- [x] Escalation → ledger records the draft tokens; step price corrected towards target.
- [x] Capacity guard: target does not cover → no escalation to it (covering tier or draft).
- [x] Log without draft/prompt content (metadata only).
- [x] Draft tier already ≥ target → no gate.
- [x] `bun test` green (new cascade tests); `bunx tsc --noEmit` clean.

## Phases

### Phase 1 — MVP cascade (shadow + auto)
- Work: `src/cascade.ts` (SSE parsing, eligibility, gate, escalation, accounting),
  `http.response` hook in `index.ts`, `cascade` config block + validation, extended
  log, correlation by messageID, unit tests, standalone smoke.
- **Data model impact**: none (no DB; config schema + extended JSONL logs).
- **DoD**: `bun test` green including cascade tests (SSE tool-calls/usage parsing,
  gate threshold, escalation request rewriting model/variant/content-length, fail-open,
  modes, capacity guard, accounting); `bunx tsc --noEmit` clean; `--standalone` smoke:
  shadow logs without changing the served model; auto escalates a rejected draft
  (served model = target verified in the stream + log) and serves the draft if accepted.

### Phase 2 — Hardening & UX
- Work: cancellation/abort on user interruption (AbortController per session +
  event.subscribe), cascade GUI page (mode, target, threshold, timeouts) + bundle rebuild,
  threshold adjustable per `kind`, additional calibration on steps with tool calls
  (for a possible extension of the scope), quality eval harness routed vs fixed strong.
- **Data model impact**: none (config + GUI; logs unchanged).
- **DoD**: the GUI page displays/saves the cascade settings (bundle rebuild,
  `bun test` guards dist); an interruption during escalation aborts the fetch (test);
  approach calibration report produced; `bun test` + `tsc` green.

## Data model impact (summary)

None. No database. The `config.json` schema gains a `cascade` block;
`decisions.jsonl` gains `source:"cascade*"` entries; `spend.jsonl` gains the
hidden draft passes. No migration.

## Open questions

None blocking. (The 3 forks — scope, data policy, target — are settled.)

## Decisions (to re-read, reversible)

1. **MVP scope = final text** (calibration validated); approach/tool calls deferred.
2. **Full draft sent to Jev** (user choice); log metadata only;
   input-too-large error → fail-open. Data stays with opencode-go (cost 0).
3. **Target = `cascade.targetTier`, default `pro`**, capacity guard; no +1 and no
   reuse of the a priori classifier.
4. **Gate threshold 0.5** (0 false accepts measured); `gateTimeoutMs` 1500, `fetchTimeoutMs`
   30000 (bound the orphan risk in the MVP; fine cancellation in phase 2).
5. **`cascade.mode` default `off`**; `shadow` = recommended measurement bench before `auto`.
6. **Cascade only on `auto` sessions** and draft < target; explicit choice is sovereign.
7. **Fail-open everywhere**: gate/escalation never block the request.
8. **Accounting**: plugin ledger for the hidden draft pass + the `step.ended` handler skips
   its own `ledger.record` for messages `consumed` by the cascade (the strong
   pass price is already corrected at render time); a priori budget guard unchanged
   (draft selection), the actual two-pass spend is counted after the fact.
9. **Extension of the existing tier-router plugin** (same repository, shared
   config/ledger/log), not a separate plugin.
