# Feasibility study — Cascade with Jev quality gate

> Status: **phase 0 executed — GO on the 3 experiments + real escalation** (§10).
> Verified SDK: `@opencode/plugin` 2.4.2. Test bench: `/tmp/opencode/cascade-phase0/`
> (private `--standalone` server, isolated from the current session).
> Goal: reproduce GitHub HydraFusion/Copilot Fusion's *Cascade* pattern —
> a cheap draft tier, a quality gate judges the **actual output**, escalation
> to a strong tier only if the draft fails.

## 1. Verdict

**Feasible and empirically validated.** Native HTTP interception allows the full
draft → Jev gate → escalation path, without authentication rewriting or a custom
provider. The three phase 0 conditions are cleared (§10):

1. ✅ opencode-go speaks HTTP (`/inference/go/openai/v1/chat/completions`), not WebSocket.
2. ✅ Replacing `event.response` is accepted end to end (echo **and** real escalation).
3. ✅ Jev judges an output: **97% accuracy, 0 false accepts / 20** at threshold 0.5, p95 310 ms, cost 0.

## 2. API evidence (SDK 2.4.2, `dist/promise/session.d.ts`)

| Fact | Consequence |
| --- | --- |
| `SessionHttpResponse` carries `request: Request` (readonly) **and** `response: Response` (mutable) | At response time, we have the original request (URL, auth headers, body) AND the draft response. Escalation = a plugin-side fetch that replays the request while changing the model. No need to capture the request upstream. |
| `SessionHttpRequest.request` is a standard web `Request`, mutable | Cloneable (`request.clone()`), one-shot body → clone before reading. |
| Async hooks (`Promise<void> \| void`), run before the stream is consumed | We can buffer the draft, call Jev, fetch the strong tier, then serve the final response. |
| `context` (agent loop) has **no** `result` field; only `compaction` and `title` have one | Impossible to short-circuit the agent loop to provide a ready-made response. HTTP interception is the only transparent entry point. |
| `retry`: `model` readonly | Escalation cannot go through the native retry mechanism. |
| `experimental.model.resolve`: intra-provider model swap, before construction | Kept for choosing the draft tier (current router). |
| Separate WS hooks (`experimental.ws.*`), HTTP hooks do not see WS traffic | Protocol risk: to be checked for opencode-go. Favorable clue: the catalogue API is `https://opencode.ai/inference/go/v1/models` (OpenAI-compatible REST). |
| `ctx.experimental.generate.decisions`: input `text/json/file` + free `choice/score/predicate` questions | The Jev gate is expressed natively: predicate "does this draft solve the task?" + score + confidence. Already integrated (`src/jev.ts`), cost 0 on the Go plan (`billing_source: go-plus`). |
| `ctx.experimental.generate.text`: generation without session, without tools | Possible fallback judge, or draft for standalone textual tasks. |

## 3. Compared integration options

| Option | Mechanism | Verdict |
| --- | --- | --- |
| **A. HTTP hooks** (`http.response`) | The draft goes out natively (auth, retry, OpenCode accounting). The plugin buffers the response, gates via Jev, and on failure replays the request to the strong tier and replaces `event.response`. | **Recommended.** Transparent, a single plugin-side fetch (the escalation), reuses native auth. |
| B. Child sessions | `session.create`/`fork` + `prompt` + `wait`, gate, then `synthetic` in the main session. | Rejected for auto mode: the `prompt` hook cannot cancel admission → the main loop runs anyway (double work); no fork merge; the history is polluted. Suited to an explicit `/cascade` command, not to transparent routing. |
| C. `cascade` tool | A registered tool does draft→gate→escalation via `generate.text`, the agent calls it. | Partial: `generate.text` has no tools → only standalone textual tasks (explain, plan, review). Depends on the model's goodwill. Can be a complement, not the core. |
| D. Custom provider (`provider.transform`) | AI-SDK provider with an internal draft→gate→escalation fetch. | Dominated by A: reintroduces the auth/connection complexity that v1 explicitly avoided, more code, same result. |

## 4. Reference architecture (option A)

```
resolve hook (existant)          → choisit le palier draft (bon marché)
http.response (kind=primary, session routée, étape éligible)
  1. clone + bufferise la réponse draft (SSE brut)
  2. parse : tool calls ? texte final ? usage tokens ?
  3. gate Jev : decisions(task + draft, [predicate "suffisant ?", score, confiance])
     - timeout dur (ex. 900 ms comme le classifieur) ; gate KO → draft accepté (fail-open)
  4. passe → event.response = réponse draft replayée (bytes bruts, protocole fidèle)
     échoue → fetch plugin-side : clone de event.request, body.model = palier fort
              event.response = réponse forte (SSE brut replayé)
  5. journal cascade + ledger : tokens du draft comptés par le plugin si escalade
     (OpenCode ne voit que la réponse finale rendue)
```

**Recommended gate scope (v1): the first primary step of each user turn**
— "approach" gate before any side effect (no tool has run yet). On failure, the
whole turn moves up to the strong tier (existing stickiness). This is Fusion's
economy: one gate per turn, the strong model only pays for failed turns.
Complementary variant: gate on final-text steps (without tool calls), detectable
after buffering. Intermediate steps with tool calls are not gated (latency).
Honest limit: for multi-step implementation, the gate judges the initial
approach, not the final result — the "full-turn result" gate is a later phase.

**Accounting — the main trap.** On escalation, OpenCode accounts for the strong
response but `session.step.started` announced the draft model. The plugin must:
- parse the `usage` of the buffered draft SSE and record it in its ledger (hidden cost);
- correct the price used by `estimateStepCost` for that step (model actually served);
- log `source: "cascade-escalade"` with both models and the tokens of both passes.
The existing soft/hard budget must include the cost of drafts from the next-call estimate onwards.

**Cache.** Draft and strong have distinct caches: escalation pays full-price input
on the strong side. The existing cache guard applies to tier changes; the gate
must not escalate for a marginal gain (reuse `cache.maxPenaltyUsd` as the
minimum-saving threshold, or an asymmetric confidence threshold).

## 5. Risks and mitigations

| Risk | Severity | Mitigation |
| --- | --- | --- |
| opencode-go over WebSocket → blind HTTP hooks | Blocking | Phase 0 exp. 1. If WS: `experimental.ws.receive` hooks (frames, more complex) or custom provider, or upstream request. |
| Jev a bad judge (fine-tuned for routing, not for critique) | High | Phase 0 exp. 3: calibration on ~30-50 cases (good/bad drafts). False accepts cost in quality, false rejects in $ → asymmetric threshold. Fallback: glm-5.3-flash judge (~$0.001/gate). |
| Latency: no more streaming on gated steps (buffering mandatory) | High (UX) | Gate limited to 1 step/turn; progress notifications (RPC/events GUI, or `synthetic` as a last resort); hard gate timeout; fail-open. |
| User interruption during gate/escalation → orphaned fetch | Medium | `SessionHttpResponse` exposes no signal. Per-session AbortController, abort on interruption event (`event.subscribe`), to be wired in phase 2. |
| Double-pass accounting (cf. §4) | Medium | Plugin ledger + correction of the served model; unit tests on SSE usage parsing. |
| Encoding of the variant on the wire unknown (`#high` → which body field?) | Medium | Phase 0 exp. 2: inspect a real cloned request. |
| Experimental hooks (`http.*` stable in the SDK but `experimental.*` moving) | Accepted | Already assumed by v1; log the error and let the request through (fail-open). |
| `decisions` input size limit (long draft) | Low | Truncate the draft to N chars for the gate (the gate judges the substance, not every line); measure in phase 0. |

## 6. Phase 0 — go/no-go experiments (~1 day)

1. **Protocol & echo**: install `http.request`/`http.response` on opencode-go,
   check that they fire on `kind=primary`, clone a request, replace the response
   with itself replayed → the session must behave normally. Confirms HTTP
   + replacement + body replayability.
2. **Request shape**: dump (metadata only, no prompt content in durable logs) the
   URL, the headers (auth present?), the body: model encoding + variant, SSE
   format. Verifies that the escalation fetch can reuse the request.
3. **Jev-judge calibration**: set of ~30-50 (task, good/bad draft), predicate+score
   questions via `decisions`, measure false accept/reject rates and p50/p95
   latency. Cost 0. Go criterion: accuracy ≥ ~80% and p95 < ~1 s, otherwise fallback judge.

## 7. Cost / latency model

Per gated turn: `E[cost] = C_draft + C_gate(≈0) + P(failure) × C_strong`.
With P(failure) ≈ 0.25 and a strong/cheap price ratio of 10-30×, the saving vs
"always strong" ≈ 60-75% on gated turns — the order of magnitude of the −67%
announced by Fusion (TerminalBench). Latency: pass = T_draft + T_gate (~0.5-1 s);
failure = T_draft + T_gate + T_strong (UX silence to cover, cf. risks).
**Go plan nuance**: billed cost 0 (subscription) — the real gain is pressure on
strong models' quotas/rate limits and the estimated budget, not an invoice.

## 8. Effort and phasing

| Phase | Content | Estimate |
| --- | --- | --- |
| 0 | the 3 experiments above, go/no-go | ~1 d |
| 1 (MVP) | Cascade engine (buffering, gate, escalation fetch, replay), double-pass accounting, `shadow-cascade` mode (logs without applying), config keys, extended log, tests | ~3-5 d |
| 2 | Interruption/abort, internal retry/fallback, cache guard interaction, UX progress, GUI page, quality eval harness (compare routed vs fixed strong) | ~2-3 d |

The existing shadow mode is the natural test bench: we log gate decisions without
applying them, we measure the real P(failure) and the accuracy before enabling.

## 9. Open questions

- Exact encoding of the variant on the opencode-go wire (exp. 2).
- Max `decisions` input size and Jev's context window (exp. 3).
- HTTP hooks: exact position in the auth/retry chain (is auth already in
  `event.request.headers`?) — exp. 1/2.
- "Approach" gate (first step) vs "response" gate (final text): which to calibrate
  first? Recommendation: approach, closer to Fusion's economy.
- Should there be one gate per turn or per step? v1: per turn (latency).

## 10. Phase 0 results (executed — GO)

Bench: `/tmp/opencode/cascade-phase0/`, test plugin installing `http.request`/`http.response`
(scoped to `opencode-go`) + calibration runner, launched via `opencode run --standalone`.
No impact on the current session (private server, different location).

### Validated facts

| # | Fact | Evidence |
| --- | --- | --- |
| 1 | opencode-go = **HTTP**, not WS | primary → `https://opencode.ai/inference/go/openai/v1/chat/completions`; HTTP hooks fired. |
| 2 | **Heterogeneous protocol depending on kind** | primary = chat/completions; `title` = `/v1/responses` (`gpt-6-luna` model). Cascade only targets `primary`. |
| 3 | Reusable auth | `authorization` header present in `event.request`; plugin-side fetch → **200**, no 402. |
| 4 | **Body re-readable at response time** | `event.request.clone().text()` succeeds in `http.response` → escalation reuses `event.request` directly, no upstream capture needed. |
| 5 | Variant encoding = top-level **`reasoning_effort`** | `glm-5.3-flash#max` → body `reasoning_effort:"max"`, model id unchanged. `default` variant → field absent. Escalation = swap `body.model` + `body.reasoning_effort`, remove `content-length`. |
| 6 | **Response replacement accepted** | echo mode (identical bytes) → session OK; escalation mode (another model's SSE) → session OK, tokens counted, exit 0. |
| 7 | Usage in the **last SSE chunk** | `stream_options.include_usage:true`; `opencode` block: `billing_source`, `list_cost`, `allowance`, `tokens` (input/output/reasoning/cache_read/cache_write). Parsable for hidden draft accounting. |
| 8 | **Real end-to-end escalation** | deepseek draft → qwen4-max#high fetch → 200 in 2877 ms, stream model `qwen4-max`, `cache_read` 1920→256 (cross-model cache miss confirmed). |
| 9 | **Jev judges** (40 short drafts, 20 good / 20 bad) | `sufficient` predicate: good median 0.85, bad median 0.06. **Threshold 0.5 → accuracy 0.97, false accepts 0/20, false rejects 1/20.** Latency p50 208 / p95 310 / max 343 ms, 0 exceeded beyond 900 ms. Cost 0. ~48k chars input accepted without error. |

### Gate recipe (important correction)

The `decisions` predicate returns **`probability`**, NOT `choice`. The gate must threshold:

```
réponse = decisions(model jev, input=[TASK, DRAFT], questions=[predicate "sufficient", score "quality"])
p = answers.find(name=="sufficient").probability
accepté = p >= 0.5      // 0.5 = qualité-safe (0 faux acceptés) ; plus bas = moins d'escalades mais plus de faux acceptés
```

Measured thresholds (predicate): 0.3 → acc 0.95 / FA 2; **0.5 → acc 0.97 / FA 0 / FR 1**; 0.7 → acc 0.90 / FA 0 / FR 4; 0.9 → acc 0.57.
The `quality` score (0-3 scale) is less discriminating (acc 0.93 at best); the predicate is enough.
Recommendation: **threshold-0.5 predicate**, adjustable by `kind` (`plan` are judged more harshly: plan-good-1 at 0.33 → false reject).

### Architecture corrections brought by phase 0

- **No capture Map**: `event.request` is re-readable at response time (fact 4). The bench's sessionID correlator collided title/primary; in production, use `event.request` directly.
- **Gate = threshold on `probability`**, not reading `choice` (bench parsing bug fixed in the analysis).
- **Accounting**: the data is available (draft usage in the buffered SSE, strong usage in the escalation SSE). On escalation, OpenCode counts the strong one but `step.started` announces the draft → the plugin corrects the step price and records the draft tokens.
- **Cache**: cross-model escalation loses the cache (fact 8) → the cache guard / minimum-saving threshold remains relevant.

### Remaining risks (refined)

| Risk | Phase 0 status |
| --- | --- |
| WS protocol | **Cleared** (HTTP confirmed). |
| Jev a bad judge | **Cleared on short drafts** (97%, 0 FA). Still to calibrate on agentic steps with tool calls ("approach gate" scope). |
| Latency / streaming | **Confirmed**: buffering mandatory (echo and escalation buffer). Gate ~0.2-0.3 s; escalation ~2.9 s in the example. UX to cover. |
| Interruption during gate/escalation | **Not tested** (phase 2). Real window: escalation fetch 2.9 s → orphaned fetch if interrupt. Per-session AbortController required. |
| Double-pass accounting | Data confirmed available; phase 1 implementation. |
| decisions input size | **Cleared** (~48k chars OK). |

### Honest limits of the calibration

- 40 **short, standalone, textual/code** drafts (explain, plan, review, implement, debug, refactor). Representative of the "response / textual approach gate" scope, **not** of agentic steps rich in tool calls. A complementary calibration on real first steps (with tool calls) is necessary before enabling the "approach" gate in production.
- The long probe (~48k chars) was padding wrongly labelled "good"; Jev judged it "failing" (correct on the substance). It validates **size handling**, not quality on long real drafts.
- Harness artifact: the strong model emitted a `<dcp-message-id>` tag in the test output (injected context) — unrelated to the cascade.

### Go/no-go

**GO for phase 1 (MVP).** The three conditions are cleared and the full path
draft → gate → escalation is proven on a private server. Recommended next step:
MVP in `shadow-cascade` mode (logs gate decisions without applying them), then
progressive activation with the 0.5 threshold and double-pass accounting.
