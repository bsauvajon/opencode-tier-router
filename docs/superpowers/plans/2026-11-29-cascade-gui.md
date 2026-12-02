# Cascade GUI Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Expose the cascade settings and gate results in the OpenCode Desktop settings page, using the existing RPC-only config path.

**Architecture:** The settings page talks only to the plugin's RPC; the file stays server-owned. Add a `cascade` section to `advanced.tsx` using `api.patchNested`, extend `patchNested` to accept `cascade`, and have the server compute `cascadeStats` from the JSONL journal (`source:cascade*`) in `status()`. `StatusBlock` renders the last verdict and virtual escalation rate. Rebuild the committed GUI bundle.

**Tech Stack:** Solid JSX via `@opencode/plugin/gui`, `Rpc.define` schemas, bun:test, vite build.

**Spec:** `docs/superpowers/specs/2026-11-29-cascade-design.md` (phase 2 GUI item).

## Global Constraints

- No direct filesystem access from the GUI; every read/write goes through `TierRouterRpc`.
- `dist/gui-experimental.cjs` is committed and must be newer than `src/gui/**/*.tsx` (`test/dist.test.ts`).
- French and English both defined in `src/gui.tsx` `en`/`fr` dictionaries.
- No new runtime dependency. No AI attribution in commits.

## Review Focus

- `patchNested` key type must include `cascade`, otherwise the new controls silently do nothing.
- `Rpc.define` output schema has `additionalProperties:false`: adding `cascadeStats` to `status` requires updating `src/rpc.ts` too, or the RPC call fails at runtime.
- `status()` currently filters decisions on `typeof entry.tier === "string"` — cascade entries have `draftTier`, not `tier`, so they are invisible; the new stats must read the raw journal.
- A config saved from the GUI with `cascade.mode !== off` and a `targetTier` absent from `tiers` must be refused by `checkTiers` (already implemented; verify it still is).
- Invalid numeric input (`NaN`, negative) must not produce a broken config file; follow the `numberFrom` helper pattern.

---

### Task 1: Server-side cascade stats in `status()`

**Files:**
- Modify: `src/rpc-handlers.ts` (`HandlerDeps`, `status`)
- Modify: `src/rpc.ts` (`TierRouterRpc.status` output schema)
- Modify: `index.ts` (`createHandlers` deps)
- Test: `test/rpc.test.ts`

**Interfaces:**
- Consumes: `readDecisions(path, limit)` from `src/log.ts`; `store.current()` for `config.cascade`.
- Produces: `status()` returns `cascadeStats: { mode, last: {gateProbability, accepted, wouldEscalate, escalated, draftTier, targetTier, gateMs, at} | null, recentCount, wouldEscalateCount, rate }`. `rate` = wouldEscalateCount/recentCount or null when no entries.

- [ ] **Step 1: Write failing tests for `cascadeStats`**

In `test/rpc.test.ts`, add tests:
  - status with no cascade entries → `cascadeStats.last === null`, `rate === null`, `recentCount === 0`, and `mode` mirrors config.
  - status with 4 journal entries (3 with `source:"cascade"`, one `wouldEscalate:true`, one `source:"cascade-gate-error"`) → `recentCount === 4`, `wouldEscalateCount === 1`, `rate === 0.25`, `last` is the newest entry's metadata.
  - entries with `source:"jev"` are ignored by `cascadeStats` but still feed `lastDecisions`.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/rpc.test.ts`
Expected: FAIL — `cascadeStats` is undefined.

- [ ] **Step 3: Implement `cascadeStats`**

Add `cascadeDecisions: () => Record<string, unknown>[]` to `HandlerDeps`. In `status()`, read `deps.cascadeDecisions()` (capped at 30), filter `source` starting with `"cascade"`, map to the metadata fields above, compute `rate`. Add `cascadeStats` to `status` output. In `src/rpc.ts`, add `cascadeStats: { type: "object" }` to `status` output properties and `required`. In `index.ts`, pass `cascadeDecisions: () => readDecisions(store.current().decisionsLogPath, 30)`. Keep the existing `decisions` dep for `lastDecisions` unchanged.

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test test/rpc.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/rpc-handlers.ts src/rpc.ts index.ts test/rpc.test.ts
git commit -m "feat(rpc): expose cascade gate stats in status"
```

---

### Task 2: Cascade settings section in the GUI

**Files:**
- Modify: `src/gui/api.ts` (`patchNested` key union)
- Modify: `src/gui/advanced.tsx` (new section)
- Modify: `src/gui.tsx` (i18n keys, entries anchor)
- Test: `test/gui-config.test.ts` (new; test only the pure patch helper if needed — otherwise rely on `dist.test.ts` + build)

**Interfaces:**
- Consumes: `api.config()?.cascade` typed `CascadeConfig`; `api.patchNested("cascade", {...})`; `tierNames()`.
- Produces: a `Cascade` section rendered inside `Advanced`, with ids `cascade-mode`, `cascade-target`, `cascade-threshold`, `cascade-gate-timeout`, `cascade-fetch-timeout`.

- [ ] **Step 1: Extend the typing of `patchNested`**

In `src/gui/api.ts`, change the key union from `"classifier" | "budget" | "cache"` to include `"cascade"`. No runtime change needed; the generic body already spreads the nested object.

- [ ] **Step 2: Add i18n keys**

In `src/gui.tsx`, add to `en` and `fr`: `section.cascade`, `cascade.detail`, `cascade.mode`, `cascade.target`, `cascade.threshold`, `cascade.gateTimeout`, `cascade.fetchTimeout`, plus `mode.*` are reused. Add an entry `{ id: "cascade-mode", title: t("section.cascade") }` to `SettingsPage.entries`.

- [ ] **Step 3: Add the section in `advanced.tsx`**

Before the `section.advanced` block, render `props.ui.SettingsSection` titled `t("section.cascade")` with footer `t("cascade.detail")` containing five `SettingsRow`s:
  - `cascade-mode`: `ui.Select` value `config()?.cascade?.mode ?? "off"`, options `off/shadow/auto`, `onChange` → `patchNested("cascade", { mode: value })`.
  - `cascade-target`: `ui.Select` value `config()?.cascade?.targetTier ?? "pro"`, options from `tierNames()`, `onChange` → `patchNested("cascade", { targetTier: value })`.
  - `cascade-threshold`: `ui.TextInput` `numberFrom(text) ?? 0.5`.
  - `cascade-gate-timeout`: `ui.TextInput` `numberFrom(text) ?? 1500`.
  - `cascade-fetch-timeout`: `ui.TextInput` `numberFrom(text) ?? 30000`.

- [ ] **Step 4: Build and verify**

Run: `bun run build && bun test test/dist.test.ts`
Expected: build succeeds, bundle newer than sources, dist test passes.

- [ ] **Step 5: Commit**

```bash
git add src/gui/api.ts src/gui/advanced.tsx src/gui.tsx dist/gui-experimental.cjs
git commit -m "feat(gui): cascade settings section"
```

---

### Task 3: Gate results in the State tab

**Files:**
- Modify: `src/gui/status.tsx`
- Modify: `src/gui.tsx` (i18n keys only if needed)
- Test: `bun test` + build

**Interfaces:**
- Consumes: `api.status()?.cascadeStats` shaped per Task 1.
- Produces: one `SettingsRow id="state-cascade"` showing `last` verdict (probability, accepted/wouldEscalate, draftTier→targetTier, gateMs) and the virtual escalation rate over the last N entries.

- [ ] **Step 1: Render the block**

In `StatusBlock`, after `state-spend`, add a `<Show when={status()?.cascadeStats}>` row: when `last` is null show `—`, otherwise show `p=<probability> · <accepted|wouldEscalate> · <draftTier>→<targetTier> · <gateMs>ms` and a second line `virtual escalation <rate%> over <recentCount> steps`. Add i18n keys for the two labels.

- [ ] **Step 2: Verify no crash on missing stats**

Run: `bun test && bun run build && bun test test/dist.test.ts`
Expected: all green, including older status tests with mocked status payloads lacking `cascadeStats`.

- [ ] **Step 3: Commit**

```bash
git add src/gui/status.tsx src/gui.tsx dist/gui-experimental.cjs
git commit -m "feat(gui): show cascade gate verdicts in State"
```

---

### Task 4: End-to-end desktop check

**Files:** none (verification only)

- [ ] **Step 1: Full gates**

Run: `bun test && bunx tsc --noEmit`
Expected: all green.

- [ ] **Step 2: Reload and visual check**

Run `opencode reload`, open Settings → Tier Router, confirm: the Cascade section shows mode/target/threshold/timeouts; changing a field marks "Unsaved changes"; Save persists it into `config.json`; the State tab shows the last gate verdict and virtual rate. Revert to `shadow` after the check.

- [ ] **Step 3: Report**

Report what was observed, any divergence, and the final commit list. Do not merge.
