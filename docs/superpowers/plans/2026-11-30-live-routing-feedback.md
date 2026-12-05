# Live Routing Feedback — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Inform Desktop and terminal users live about routing decisions, with optional confirmation; the web only receives native forms in confirmation mode.

**Architecture:** The router keeps, per session, the identity it selected in its hook (without claiming that it will be executed or kept by later plugins) and only changes selection after agreement when required. RPC events feed session-specific toasts in Desktop and the TUI; native OpenCode forms provide confirmation in compatible clients. No summary message is injected into the conversation.

**Tech Stack:** TypeScript, Bun, OpenCode 2.4.2, `@opencode/plugin`, `@opencode/client`, Effect 4.1.0, Solid, Vite, `bun test`.

**Spec:** `docs/superpowers/specs/2026-11-30-live-routing-feedback-design.md`

## Global Constraints

- `feedback` is `information` by default or `confirmation`, independently of `mode`.
- Any tier, model or variant change is confirmed before selection in confirmation mode; refusal, closure or error keeps the current selection; expiry 60 seconds after confirmed creation counts as acceptance.
- Stop invalidates the proposal; no late deadline or reply can select a change. Forms are independent of auto-approval; targeted cleanup is best effort.
- In confirmation, `compaction`, `title` and `generate` use the current tier without changing it. In information, keep the existing policy.
- Identity persisted per session: tier, model and variant selected by the router in its hook. This proves neither actual execution nor final result after other plugins; no prompt, tool output or secret in the log, events or this state.
- `shadow` reports the simulation without confirmation; `off` does not route. No automatic retry, extra panel or OpenCode modification.
- No web toast or conversational summary message. In confirmation mode only, keep displaying the native form in compatible OpenCode clients, web included.
- Verify the discovered host before any mutation; in standard `--standalone` or an SDK without explicit integration, confirmation is unavailable and the current tier is kept.
- Bilingual documentation; tracked GUI bundle to rebuild; interactive verification in Desktop, web (form in confirmation, no informational feedback) and terminal on OpenCode 2.4.2, or limitations explicitly reported.

## Review Focus

- Incorrect discovered service, wrong PID/location or reconnection: create no form outside the host and keep the tier.
- Stop, reply and deadline arrive together: at most one terminal decision; no mutation after interruption.
- Tier reordering or modification: keep the identity selected by the router, without silent substitution or claim of execution.
- Capacity/budget refusal, first choice different from the fallback or variant only: keep the current identity until agreement; ignore neither error nor exceeded limit.
- Late RPC event, from another session or after reconnection: no toast in the wrong session and no stale duplicate.

## File structure

- `src/config.ts`, `src/configstore.ts`, `src/types.ts`, `src/gui.tsx`, `src/gui/budget.tsx`: global setting and compatibility.
- `src/session-state.ts`: identity selected by the router, recovery and conservative per-session state.
- `src/confirmation.ts`: native form service and arbiter; no routing application.
- `src/router.ts`, `src/control.ts`, `index.ts`: selection, conditional application and hook wiring.
- `src/rpc.ts`, `src/gui.tsx`, `src/tui.ts`: RPC events and Desktop/TUI toasts.
- `test/`: unit tests with fake dependencies; `package.json`, lockfile, GUI bundle and README: exports, distribution and documentation.

---

### Task 1: Global setting and compatibility

**Files:**
- Modify: `src/types.ts`, `src/config.ts`, `src/configstore.ts`
- Modify: `src/gui.tsx`, `src/gui/budget.tsx`
- Test: `test/config.test.ts`, `test/configstore.test.ts`, `test/rpc.test.ts`

**Interfaces:**
- Produces: `export type FeedbackMode = "information" | "confirmation"` and `RouterConfig.feedback: FeedbackMode` in `src/types.ts`.
- Consumes: `parseConfigObject(options: unknown): RouterConfig`, `defaultsJson()`, `documentOf(config)` and the existing configuration RPC.

- [ ] **Step 1: Write the configuration tests**: check `parseConfigObject({}).feedback === "information"`, accepts `confirmation`, rejects invalid value, `defaultsJson()` is `information`, `documentOf()` serializes the value. Add reading an old file without the key, save/re-read, rejection without writing and reset.
- [ ] **Step 2: Verify the failure**: `bun test test/config.test.ts test/configstore.test.ts test/rpc.test.ts`. Expected: failure on missing or unvalidated `feedback`.
- [ ] **Step 3: Implement the setting**: add `feedback` to the types, parser, `defaultsJson`, `documentOf` and `CONFIG_KEYS`. Add an accessible `information`/`confirmation` selector in `ModeBudget`, EN/FR labels in `src/gui.tsx`. No separate storage.
- [ ] **Step 4: Verify**: `bun test test/config.test.ts test/configstore.test.ts test/rpc.test.ts`. Expected: all cases pass.
- [ ] **Step 5: Commit**: `git add src/types.ts src/config.ts src/configstore.ts src/gui.tsx src/gui/budget.tsx test/config.test.ts test/configstore.test.ts test/rpc.test.ts && git commit -m "feat: add routing feedback setting"`.

### Task 2: Conservative identity and recovery

**Files:**
- Create: `src/session-state.ts`, `test/session-state.test.ts`
- Modify: `src/types.ts`, `src/configstore.ts`, `test/configstore.test.ts`

**Interfaces:**
- Produces in `src/configstore.ts`: `ConfigSnapshot = { config: RouterConfig; revision: number; routingAllowed: boolean }` and `ConfigStore.snapshot(): ConfigSnapshot`. Config, revision and permission come from one coherent read; `revision` increments during the plugin's lifetime after a valid replacement or reload, never after an invalid reload. This revision is not compared across processes: any pending proposal is invalidated on restart, and the applied identity alone is used to resume the tier. `routingAllowed` stays false until a valid configuration has been repaired.
- Produces: `AppliedTier = { name: string; providerID: string; model: string; variant: string | null }`; `RoutingSnapshot = { revision: number; config: RouterConfig; tiers: TierInfo[]; routingAllowed: boolean }`. Here `AppliedTier` means the model the router selected in its hook, not the executed model nor the final result after the other plugins. Identity compares name, provider, model and variant; the index remains derived. The router builds this snapshot from a single `ConfigStore.snapshot()` and computes tiers from `config` of that snapshot.
- Produces: `StoredTransition = { id: string; from: AppliedTier; to: AppliedTier; phase: "pending" | "applying"; formID?: string }` and `StoredSession = { version: 1; applied: AppliedTier; configRevision: number; turn: number; forcedTier?: string; lastRoutedTurn?: number; transition?: StoredTransition }`. The `applied` field keeps the router's last selection, without claiming execution. These structures are JSON-serializable, include the only ID needed for targeted cancellation and include no secret or conversation text.
- Produces: `createSessionStateStore(storage: SessionStorage): SessionStateStore`. `SessionStorage.get(key: string, signal?: AbortSignal): Promise<unknown>` and `set(key: string, value: unknown, signal?: AbortSignal): Promise<void>`. `SessionStateStore.load(sessionID: string, signal?: AbortSignal): Promise<StoredSession | undefined>` and `save(sessionID: string, state: StoredSession, signal?: AbortSignal): Promise<void>`. Hooks pass their signal; calls without a signal (e.g. tool forcing) remain supported. Only `undefined` represents a missing key; a rejected read and an invalid record are errors.
- The adapter to the Effect `ctx.storage` is wired in Task 5 with `Effect.runPromise(ctx.storage.get/set(...), signal ? { signal } : undefined)`. `StoredTransition` avoids any reverse dependency on `Proposal` from Task 3.

- [ ] **Step 1: Write the tests**: two instances with shared in-memory KV find the selected identity, turn, force and `formID` for targeted cancellation; reordering keeps identity; model replacement under the same name changes identity; no prompt or secret in the record. `ConfigStore.snapshot()` returns coherent config/revision/permission. Missing config with valid defaults → `routingAllowed: true`; invalid JSON/schema file, non-`ENOENT` read error or invalid migration on first start → `false` without writing a fake valid document; after a valid config, invalid reload keeps last config, revision and permission; after valid repair, the complete snapshot changes with a new revision. Inject read/write failure, interruption via `AbortSignal` and invalid state. A `pending` on restart is invalidated and its form cancelled best effort via `formID`, without resuming its deadline; an `applying` without a durable final selection checkpoint is ambiguous, without concluding it was selected, refused or executed.
- [ ] **Step 2: Verify the failure**: `bun test test/session-state.test.ts test/configstore.test.ts`. Expected: failure on missing module and behaviors.
- [ ] **Step 3: Implement storage/versioning**: persist before mutation and do not reuse best-effort logs as a checkpoint. For config, distinguish a missing file (`ENOENT`) from a read error; an invalid JSON file, a non-`ENOENT` error or invalid migration options on first start disable routing, expose the error and do not rewrite the invalid source. If the migration options are invalid and no file exists, do not write defaults that would freeze an erroneous migration; a real first install without options creates valid defaults. `ConfigStore.snapshot()` returns `{ config, revision, routingAllowed }` in one call; also expose `current()` for existing callers. `routingAllowed` is `true` for a fresh install with valid defaults or a valid config; `false` for an unreadable/invalid first start or an invalid migration; on an invalid reload after a valid config, keep config, revision and `routingAllowed === true`. After a valid repair/replacement, update config and revision together. Never compute the router's tiers from another revision.
- [ ] **Step 4: Verify**: `bun test test/session-state.test.ts test/configstore.test.ts`. Expected: error, absence and recovery cases pass.
- [ ] **Step 5: Commit**: `git add src/types.ts src/session-state.ts src/configstore.ts test/session-state.test.ts test/configstore.test.ts && git commit -m "feat: persist applied routing identity"`.

### Task 3: Native confirmation and arbiter

**Files:**
- Create: `src/confirmation.ts`, `test/confirmation.test.ts`
- Modify: `src/rpc.ts`, `index.ts`, `package.json`, `bun.lock`
- Test: `test/rpc.test.ts`

**Interfaces:**
- Consumes `AppliedTier` from Task 2.
- Produces `Proposal = { id: string; sessionID: string; from: AppliedTier; to: AppliedTier; reason: string }` and `ConfirmResult = { kind: "accepted"; via: "reply" | "timeout" } | { kind: "rejected" } | { kind: "invalidated" } | { kind: "error"; code: string }`.
- Produces `createConfirmation(deps: ConfirmationDeps): { confirm(proposal: Proposal, context: { signal: AbortSignal; recordFormID(formID: string): Promise<void> }): Promise<ConfirmResult>; cancel(sessionID: string, formID: string): Promise<void>; dispose(): Promise<void> }`. `recordFormID` persists the identifier before POST; `cancel` cancels only the identified form. Inject discovery/client/subscription/clock/host verification/cleanup; tests do not override the 2.4.2 API structures with `any`.
- Produces `hostIdentity({}): { instanceID: string }` read-only RPC. `index.ts` generates a random `instanceID` once at activation and registers the method in the existing RPC registration; `src/rpc.ts` declares the schema. This contract is ready before transport validation; Task 4 keeps it while adding the `routing` event.

- [ ] **Step 1: Write the tests**: accept, refuse, close, custom text not `accept`, exact deadline (wait at 59,999 ms, acceptance at 60,000 ms after successful creation), early event before POST reply, session/form/location filters and first processed decision wins. Assert `recordFormID` is called before the POST and that `cancel(sessionID, formID)` touches no other form. Missing service, standalone, wrong version/PID/nonce → no form creation. Test interruption, late events, SSE failure, failed POST/lost reply, cleanup failure and independent sessions; no error counts as timeout.
- [ ] **Step 2: Verify the failure**: `bun test test/confirmation.test.ts test/rpc.test.ts`. Expected: failure because transport is missing.
- [ ] **Step 3: Add exact dependencies**: `@opencode/client@2.4.2`, `effect@4.1.0` (version locked by `@opencode/plugin@2.4.2`); update lockfile. Do not import OpenCode internal modules.
- [ ] **Step 4: Implement the transport/arbiter**: discover only the shared service, build the client with `OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })`, check `server.info().version === ctx.app.version` and `server.info().pid === process.pid`, then call the public RPC method `client.rpc(TierRouterRpc).hostIdentity({}, { location: ctx.location.directory, signal })` and compare `instanceID` before mutation. This RPC definition is registered in Task 3; calls run after plugin activation. Lazy verification; no port scanning, `Service.ensure`, localhost fallback or secret retrieval. Consume the event subscription before POST, filter location/session/form and generate a predefined `frm_…` ID; persist it in the `pending` proposal before the POST to allow targeted cancellation after recovery. The deadline starts after creation acknowledgement; a separate network timeout produces an error. The first processed decision is terminal; targeted cancellation is bounded and best effort. Missing service, standalone or wrong identity: `error`, no creation.
- [ ] **Step 5: Build the form**: `metadata.kind = "question"`, a required string field `decision`, options `accept`/`reject`, `custom: true`. The text states old/new tier, model, variant, reason and deadline. Any reply other than the exact value `accept` refuses. On OpenCode 2.4.2, handle `form.replied` / `form.cancelled` with `data.id`, `data.sessionID`; the `FormInfo` Promise is returned directly.
- [ ] **Step 6: Verify**: `bun test test/confirmation.test.ts test/rpc.test.ts`, `bunx tsc --noEmit`. Expected: green tests and typed 2.4.2 contracts.
- [ ] **Step 7: Commit**: `git add src/confirmation.ts src/rpc.ts index.ts package.json bun.lock test/confirmation.test.ts test/rpc.test.ts && git commit -m "feat: add native routing confirmation"`.

### Task 4: Router transitions

**Files:**
- Modify: `src/router.ts`, `src/types.ts`, `src/session-state.ts`, `src/policy.ts` if necessary, `src/jev.ts`, `src/control.ts`
- Modify: `index.ts` for Promise-based dependency wiring only; Effect migration stays in Task 5.
- Modify: `test/helpers.ts`
- Test: `test/router.test.ts`, `test/control.test.ts`, `test/convergence.test.ts`, `test/jev.test.ts`, `test/session-state.test.ts`

**Interfaces:**
- Consumes `RoutingSnapshot` (including `routingAllowed`), `AppliedTier`, `SessionStateStore` from Task 2 and `Proposal`/`ConfirmResult` from Task 3.
- `RouterDeps` provides `snapshot(): RoutingSnapshot`, `stateStore: SessionStateStore`, `confirm(proposal: Proposal, context: { signal: AbortSignal; recordFormID(formID: string): Promise<void> }): Promise<ConfirmResult>`, `cancelForm(sessionID: string, formID: string): Promise<void>` and `emit(event: RoutingEvent): void`.
- In the current Promise plugin entry, `index.ts` builds the coherent router snapshot from one `ConfigStore.snapshot()` and derives tiers from that same config; it adapts Promise `ctx.storage` to `SessionStateStore`, `ctx.session.context().messages` to `Turn[]`, and Task 3 confirmation/cleanup. Its `emit` is a no-op until Task 5 adds the RPC event. Do not migrate `Plugin.define` or add `routing` RPC here.
- Produces `RoutingEvent = { sessionID: string; turn: number; status: "selected" | "simulated" | "rejected" | "error"; from?: AppliedTier; to: AppliedTier; reason: string }`. `selected` means Tier Router chose `to` in its resolution hook, without proving execution or final choice after other plugins.
- `StoredSession` may carry `lastRejected?: { turn: number; configRevision: number; from: AppliedTier; to: AppliedTier }`, an optional JSON marker of an explicitly refused proposal; the absence of this field remains valid for existing records. It prevents reproposing the same choice after a restart in the same turn/revision, without claiming that a refusal is a selection.
- `Router.onModelResolve(event, context?: { signal: AbortSignal }): Promise<void>` ; `onPrompt(event, context?: { signal: AbortSignal }): Promise<void>` ; `setForced(sessionID, tier, signal?: AbortSignal): Promise<void>`. Context signals are optional at this intermediate boundary: the Promise `ctx.session.hook` API of `@opencode/plugin@2.4.2` exposes none. Never fabricate an inert signal. The router keeps internal per-session invalidation; Task 5 must always pass the real Effect hook signal. `setForced` records a request, never a selection.
- `RouterDeps.readTurns(sessionID: string, signal?: AbortSignal): Promise<Turn[]>` ; the context Promise client cannot cancel the HTTP call, so check the signal before/after and ignore a result that arrives after interruption. Task 5 passes the real signal.
- The classifier accepts an optional signal at this boundary: `askJev(deps: JevDeps, input: JevInput, signal?: AbortSignal): Promise<JevDecision | null>` and `JevDeps.decisions(input, signal?: AbortSignal): Promise<DecisionResult>`. Task 5 passes it from the hook effect.

- [ ] **Step 1: Write router tests**: first choice different from the fallback, tier/model/variant changes require confirmation; unchanged identity does not. `routingAllowed === false` blocks routing. Acceptance/timeout select exactly the proposal in the hook and after the final checkpoint; refusal/closure/error keeps the selected identity even with a budget/capacity constraint. Forcing on a short prompt confirms before selection; tool waits for persistence and says request recorded. Test `off`, `shadow`, auxiliary tasks in both settings and refusal not repeated in the same turn.
- [ ] **Step 2: Write concurrency/recovery tests**: apply latest-wins per session: any new resolution, `onPrompt` or `setForced` immediately invalidates the active proposal; a late result from its form can never mutate the model. One active proposal per session, separate sessions independent and no lock held during form wait. Test config/turn/force changes, Stop before mutation, persisted turn/force, and refusal remembered by `{turn, configRevision, from, to}`: the same refused proposal remains suppressed after a restart, but the next turn, a new target or a revision allows a new proposal. Reordering/deletion never silently replaces the model; missing persisted identity blocks. Interruption/crash after `applying` but before the durable final checkpoint leaves the transition ambiguous, without announcing a selection.
- [ ] **Step 3: Verify the failure**: `bun test test/router.test.ts test/control.test.ts test/convergence.test.ts test/jev.test.ts test/session-state.test.ts`. Expected: failure on new behaviors/contracts.
- [ ] **Step 4: Implement in three sequential batches, one single editor of `src/router.ts` at a time**:
  1. **Contracts and recovery**: Batch1 already complete; keep `RouterDeps` and serialized state without `any`, Promise adapter, complete identity, `pending` recovery (cancel the targeted `formID` and clear), ambiguous/blocking `applying` recovery, writes ordered per session, persistent `onPrompt`/`setForced`.
  2. **Choice, confirmation and durable selection — one transaction**: derive the candidate from the coherent snapshot and existing policy; no form if identity unchanged, `off`, `shadow` or auxiliary task in confirmation; in `information`, keep the historical policy. In confirmation, persist `pending` before the form and the `formID` via `recordFormID` before POST; release the lock during the wait. Apply latest-wins: a new resolve/prompt/force invalidates the active proposal, and any stale reply is ignored. Refusal/closure keeps the current identity, clears the transition and persists `lastRejected` for `{turn, configRevision, from, to}`; error is never acceptance nor refusal. For acceptance/timeout, resume coordination and revalidate proposal, snapshot, revision, identity, turn, force and signal; persist `applying` with `formID`, mutate `event.model` and memory state in one synchronous section, then persist the chosen identity and remove `transition`. Emit `selected` only after the final checkpoint succeeds. Crash/interruption/final failure between these checkpoints leaves `applying` ambiguous and blocks; no StepStarted/FIFO/matching model as proof; catch never does a silent fallback. No inter-provider routing.
  3. **Interruption and regressions**: propagate `AbortSignal` to `readTurns`/`askJev`, clean up the classifier timer in `finally`, and guarantee no fallback or late mutation after interruption, including functions that ignore the signal. The Effect adapter/RPC caller will be done in Task5. Keep capacity/provider validations.
- [ ] **Step 5: Verify**: `bun test test/router.test.ts test/control.test.ts test/convergence.test.ts test/jev.test.ts test/session-state.test.ts`. Expected: green tests, information preserved, selection/refusal/stop verified; no test treats `session.step.started` as proof of router selection.
- [ ] **Step 6: Commit**: `git add src/router.ts src/types.ts src/session-state.ts src/policy.ts src/jev.ts src/control.ts index.ts test/helpers.ts test/router.test.ts test/control.test.ts test/convergence.test.ts test/jev.test.ts test/session-state.test.ts && git commit -m "feat: gate routing transitions"`.

### Task 5: Effect and RPC wiring

**Files:**
- Modify: `index.ts`, `src/rpc.ts`, `src/rpc-handlers.ts`
- Create: `test/plugin-feedback.test.ts`

**Interfaces:**
- Consumes `Router`/`RoutingEvent` from Task 4, `SessionStateStore` from Task 2, transport and `hostIdentity` from Task 3.
- `ctx.storage` is adapted to `SessionStorage`; the methods accept an optional `AbortSignal` and call `Effect.runPromise(ctx.storage.get/set(...), signal ? { signal } : undefined)`. Hooks pass their signal; the `tier_router` tool, which exposes none, uses the call without a signal.
- Produces RPC event `routing` of shape `RoutingEvent`, without prompt or secret; the `hostIdentity` method from Task 3 remains registered and unchanged. The `selected` status is the router's selection, not proof of execution or final result after later hooks/plugins.

- [ ] **Step 1: Write integration tests**: run a real Effect fiber, interrupt during confirmation then release reply and clock; assert no late change and targeted cancellation. Verify persistence and classification interruption; aborted reads/writes are not interpreted as absence nor applied later. Test atomic snapshot after an externally modified config file, wrong `routingAllowed`, cleanup on shutdown and RPC events without prompt/secret; the `hostIdentity` method returns this instance's identity.
- [ ] **Step 2: Verify the failure**: `bun test test/plugin-feedback.test.ts test/rpc.test.ts`. Expected: failure on the interruptible fiber, coherent snapshot and RPC schemas.
- [ ] **Step 3: Implement the wiring**: migrate `index.ts` to `Plugin.define` Effect and `Effect.gen`, replacing the provisional Promise adaptation from Task 4. Convert all previously Promise context calls (`model.list`, `session.context`, decision generation, RPC/command/tool/hooks registration) to their typed effects; adapt file I/O and Promise ledger with `Effect.tryPromise`. Hooks return composed effects, never a detached Promise; use the signal provided by the `Effect.tryPromise` interpretation for `Router.onModelResolve`, `onPrompt` and the decision client. Run the `ctx.event.subscribe` flow as a Stream in the plugin scope so deactivation stops the subscription; registrations and resources have finalizers in that scope. Adapt KV `ctx.storage` respecting the JSON schema, errors and optional signal (`Effect.runPromise(effect, signal ? { signal } : undefined)`). Adapt `readTurns(sessionID, signal)` with the public client and the signal. Capture config, revision and `routingAllowed` from a single `ConfigStore.snapshot()` read, compute `TierInfo` from that same config, then produce the snapshot together; avoid a stale `currentTiers` after external modification. Keep the last valid config after an invalid reload. Register `RoutingEvent` events in RPC with sessionID; `routingActive` is `routingAllowed && tiers.length >= 2`. `session.step.started` remains only the source of the observed model for current accounting; it does not finalize and does not prove a router selection. No commitment about plugins executed after the router.
- [ ] **Step 4: Verify**: `bun test test/plugin-feedback.test.ts test/rpc.test.ts test/router.test.ts test/control.test.ts test/convergence.test.ts test/jev.test.ts test/session-state.test.ts`, then `bunx tsc --noEmit`. Expected: green types/tests under OpenCode 2.4.2; Effect not bundled into the GUI.
- [ ] **Step 5: Commit**: `git add index.ts src/rpc.ts src/rpc-handlers.ts test/plugin-feedback.test.ts && git commit -m "feat: connect interruptible routing feedback"`.

### Task 6: Desktop and terminal toasts

**Files:**
- Create: `src/tui.ts`, `test/notifications.test.ts`
- Modify: `src/gui.tsx`, `package.json`, `test/dist.test.ts`
- Build: `dist/gui-experimental.cjs`

**Interfaces:**
- Consumes the `routing` event from Task 5. The GUI targets `ctx.sessions.current()?.id`; the TUI targets the ID returned by `context.ui.router.current()` per the 2.4.2 API. Package export `./tui: ./src/tui.ts`.

- [ ] **Step 1: Write GUI/TUI tests** with fake events/client: active session → toast explicitly indicating that Tier Router selected tier/model/variant; old/new change and reason; other session → no toast; unchanged → no duplicate; shadow clearly marked as simulation. The toast does not say the model was executed. Unsubscribe on close; reconnection takes the current client without re-showing a stale event. Test the two exports separately.
- [ ] **Step 2: Verify the failure**: `bun test test/notifications.test.ts test/dist.test.ts`. Expected: TUI/export/behavioral tests fail before implementation.
- [ ] **Step 3: Implement** with `ctx.toast.show` GUI and `context.ui.toast.show` TUI, RPC subscriptions bound to the location and 2.4.2 plugin types. No panel or publication of a conversational message.
- [ ] **Step 4: Verify**: `bun test test/notifications.test.ts`, `bun run build`, `bun run check:dist`, `bunx tsc --noEmit`. Expected: tests/types pass and GUI bundle newer than sources.
- [ ] **Step 5: Commit**: `git add src/gui.tsx src/tui.ts package.json test/notifications.test.ts test/dist.test.ts dist/gui-experimental.cjs && git commit -m "feat: show session routing toasts"`.

### Task 7: Documentation and acceptance

**Files:**
- Modify: `README.md`, `README.fr.md`
- Verify: GUI bundle and lockfile from previous tasks

**Interfaces:**
- Consumes the interfaces and settings from Tasks 1–6; no new entry point.

- [ ] **Step 1: Document in French and English**: information default, confirmation setting, first choice and forcing, refusal/deadline/error/Stop, budget/capacity, more expensive auxiliary tasks, `shadow`/`off`, no web toast/summary but native web form in confirmation, form independent of auto-approval, shared service, standalone/SDK, deadline race, best-effort cleanup and experimental APIs. Explain that Tier Router announces its selection, not execution or the final result after later plugins; clearly distinguish this selection from the models actually observed by `session.step.started` for accounting. Explain the ambiguous state that can block; do not announce nonexistent repair.
- [ ] **Step 2: Full verification**: `bun test`, `bunx tsc --noEmit`, `bun run build`, `bun run check:dist`, `git diff --check`. Expected: all commands succeed; do not present OpenCode 2.4.3 as interactive verification of 2.4.2.
- [ ] **Step 3: Interactive acceptance** in an isolated OpenCode 2.4.2 environment: Desktop and TUI, first choice/change/form, acceptance/refusal/60 s/stop/targeted session; web, confirmation form and absence of toast/summary in information; standalone, confirmation unavailable. Report impossible tests without presenting them as validated.
- [ ] **Step 4: Commit**: `git add README.md README.fr.md && git commit -m "docs: explain live routing feedback"`.
- [ ] **Step 5: Reviews**: plan/spec conformity review and quality/regression review in two separate `reviewer` sessions; fix confirmed findings and re-run their verifications.

## Plan self-review

- Coverage: each section of the spec has a task: setting (1), state/recovery and config invalidation (2), confirmation (3), router transition (4), Effect/RPC integration (5), toasts and absence of web message (6), docs/verification (7).
- Review Focus: wrong host and failure in Task 3; Stop/deadline races in Tasks 3–5; reordering in Tasks 2 and 4; budget/capacity in Task 4; wrong session/reconnection in Task 6.
- Interface consistency: `AppliedTier`/`RoutingSnapshot`/`StoredTransition` and storage produced by Task 2; proposal/result and `hostIdentity` produced by Task 3; `RoutingEvent` produced by Task 4, transported by Task 5 and consumed by Task 6. The task order is acyclic.
- Invalid state: Task 2 distinguishes invalid configuration at startup (routing blocked) from an invalid reload after a valid configuration (last valid config kept); Task 5 includes this decision in the snapshot and never routes with defaults silently substituted.
- Semantics: `AppliedTier`/`StoredSession.applied` and `RoutingEvent.status: "selected"` describe the model that Tier Router selected in its hook; they do not claim that it was executed or kept after the following plugins. Only `session.step.started` indicates the observed model for accounting, without finalizing the router state.
- No summary, summary-prompt filtering, publication fixture or web safety barrier remains in the plan; these requirements were removed from the approved specification.
- Limitation: no public transaction joins the storage checkpoint and the `event.model` mutation; a stop/crash between them leaves `applying` ambiguous and blocks instead of choosing silently. The router's selection does not guarantee the model actually executed after the other plugins are processed. Interactive acceptance on 2.4.2 must be reported according to the available environment.
