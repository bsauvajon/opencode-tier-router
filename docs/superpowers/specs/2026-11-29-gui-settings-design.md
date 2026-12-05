# Design — GUI settings screen for opencode-tier-router

Date: 2026-11-29
Status: proposed (awaiting approval)

## Intent

Give the plugin a configuration page in the OpenCode Desktop interface
(and in the web app), and make `~/.local/share/opencode/tier-router/config.json`
the **only** source of configuration: no `opencode.json`, no environment
variables, no double read.

The screen must allow setting what is today set by hand (mode,
budget, classifier, cache guard, tier table) without editing JSON, and
show the router state (current tier, daily spend, latest decisions).

## Non-goals

- No TUI screen: the `@opencode/plugin/cli` module is another API, out of
  scope.
- No `opencode.json` editing: the plugin stays declared there, without options.
- No multi-account management or named profiles: one file, one
  configuration per machine.
- No real-time budget: the displayed spend remains the ledger estimate.
- No tier forcing from the screen (the `tier_router` tool and the command
  already exist for that).

## Anti-goals

- A screen that writes a state the router does not read (phantom config).
- Two sources that diverge: no configuration value must remain
  in `opencode.json`.
- An invalid save that breaks the current routing: the save is
  validated before being applied, and a refusal leaves the old config active.
- A screen that blocks plugin loading if the file is missing or
  corrupted: we fall back to the defaults, the screen reports it.

## Constraints

- The GUI only loads if the server part itself loads ("A plugin whose
  server part fails to load has no GUI").
- `./gui-experimental` must be **a single prebuilt CommonJS file** (Vite +
  `@opencode/plugin/gui/vite` preset), and the package must declare `name` and
  `exports` so that a local folder is resolved by these exports.
- The app's plugin ids are reserved: `tier-router` is free, but the page
  and the commands are prefixed `tier-router.*`.
- No runtime dependency added on the server side; Solid/Vite remain
  devDependencies.
- The server tests remain in `bun test`; the screen is verified by hand in
  Desktop.

## Approaches considered

1. **Settings page + RPC + single file** (retained). The page lives in Settings,
   reads and writes via a plugin RPC (`getConfig`, `saveConfig`, `status`). The
   server validates, writes the file, applies live and emits an event.
2. **“Router” side panel**. More contextual (current tier, spend,
   forcing), but it is not a configuration screen: the settings
   would remain elsewhere. Rejected as the main screen; candidate later.
3. **Minimalist page, tier table in editable JSON**. Fast, but
   reproduces in a textarea exactly what we want to avoid. Rejected.

## Design

### 1. Single file

Fixed path: `~/.local/share/opencode/tier-router/config.json` (no option
to move it: an option would be a second source). On load:

1. file missing → written with the **built-in defaults** (6-tier table, mode
   `auto`, empty budget, classifier `opencode-go/jev-1.14`), then loaded;
2. file present but invalid → defaults active, the error is returned by
   `status` and displayed at the top of the page (error banner);
3. valid file → it is the config.

`opencode.json` now only carries `{ "package": "./plugins/tier-router" }`.

**Migration.** The plugin never edits `opencode.json`. If the config file
is missing and `ctx.options` contains configuration keys, these values
are written to the new file once, and `status.optionsIgnored` switches to
`true` with the message “opencode.json options ignored: remove them”. Past
this first start, `ctx.options` is never read again, even if the file
already exists. No additional marker: the existence of the file is enough.

**Load cases, distinguished.**

| file state | routing | screen |
| --- | --- | --- |
| missing | defaults | config created, “new file” warning |
| invalid schema | defaults | error banner, original file intact |
| valid schema, tiers unusable against the catalogue | **inactive** | banner naming each faulty tier |
| valid | active | — |

A valid file whose tier disappears from the catalogue **never** falls back
silently to the defaults: routing stops and the screen explains what
to fix. `setup` does not throw in these cases: the RPC, the ledger and the hooks are
registered even if routing is inactive, otherwise the user would have no
screen to repair their file.

Schema (all keys present, no implicit defaults on the router side):

```jsonc
{
  "version": 1,
  "providers": ["opencode-go"],
  "mode": "auto",
  "tiers": [{ "name": "quick", "model": "glm-5.3-flash", "variant": "low" }],
  "classifier": { "model": "opencode-go/jev-1.14", "timeoutMs": 900,
                  "minPromptChars": 12, "confidenceThreshold": 0.34 },
  "kindMinimumTier": { "plan": "pro", "review": "pro",
                       "debug": "standard", "implement": "standard" },
  "budget": { "dailyUsd": 5, "monthlyUsd": 100, "softRatio": 0.7, "hardRatio": 0.9 },
  "cache": { "minTokens": 20000, "minTierDelta": 1, "maxPenaltyUsd": 0.05 },
  "downgradeDelta": 1,
  "fallbackTier": "quick"
}
```

`decisionsLogPath` and `ledgerPath` disappear from the config: they are fixed
(server side), the screen displays them read-only.

### 2. Live application

`createRouter` receives an **accessor** (`config: () => RouterConfig`) instead of
the object, and reads the config on each decision. On `saveConfig`:

1. JSON validation (schema + `validateTiers` against the real catalogue);
2. atomic write (`.tmp` then `rename`);
3. replacement of the current config and of the derived `TierInfo`;
4. `rpc.events.emit("changed", { at })` so that open pages
   refresh.

A refusal (schema or invalid tier) touches neither the file nor the active
config. The hooks remain in place: only the data changes.

**Convergence between processes.** The config is machine-wide but each server
(Desktop, CLI, project) keeps a copy of it. The accessor checks the file's
`mtime` at most once per second and reloads the config if it has changed: a
save from Desktop therefore applies to all running instances, without
restart and without `fs.watch`. A file rewritten identically triggers
nothing (`mtime` compared, not the content).

### 3. RPC

```ts
Rpc.define({
  id: "tier-router",
  methods: {
    getConfig: { input: {}, output: { config, errors: [], models: [] } },
    saveConfig: { input: { config }, output: { ok: true }, errors: { invalid: {...} } },
    status: { input: {}, output: { mode, routingActive, lastDecision, spend,
                                   lastDecisions, fileErrors, optionsIgnored } },
    probeClassifier: { input: {}, output: { ok, latencyMs, model, error? } },
  },
  events: { changed: {} },
})
```

`getConfig` also returns `models`: for each model in the provider catalogue,
its id, its `variants`, its prices and limits — this is what feeds the screen's
selectors without the GUI knowing the catalogue.

`status.lastDecisions`: the last 30 lines of the decision log,
re-parsed, without prompt content (there is none). `status.lastDecision` is the
most recent one: it is the one the screen displays at the top, with its `sessionID` and its
time, under the label “last decision” — the screen is global, not attached to
a session.

`probeClassifier` makes a real `generate.decisions` call (a trivial question)
and reports the latency or the error: it is the classifier field's “Test” button,
and the only place where the plugin touches the network on demand.

### 4. Screen

`SettingsPage` page id `tier-router`, sections:

- **State** (read-only): current tier, mode, day/month spend, spend of the
  last 7 days (bars), last 30 decisions (tier, source, cost).
- **Mode**: `auto` / `shadow` / `off`.
- **Budget**: day/month caps (empty = no cap), soft/hard ratios.
- **Classifier**: Jev model (short list of known models —
  `opencode-go/jev-1.14`, `opencode-go/jev-1.13`, `opencode/jev-1.13-free` — plus
  free `provider/model` entry, because decision models do not appear
  in `ctx.model.list()`), “Test” button (`probeClassifier`), timeout, confidence
  threshold, minimum length.
- **Cache & downgrade**: `minTokens`, `minTierDelta`, `maxPenaltyUsd`,
  `downgradeDelta`, `fallbackTier`.
- **Tiers**: reorderable list; per row, name, model (selector fed
  by `models`), variant (selector limited to the model's variants, or “none”
  if the model exposes none), optional `usd` override. Add/remove,
  warning if fewer than 2 tiers.
- **Advanced**: `kindMinimumTier` (floor per task kind) and `providers`,
  read-only with the “restart required” note: the hooks and the `auto` alias
  are set per provider at startup, so `saveConfig` refuses any
  modification of `providers` (error `restart_required`). `aliasID` and
  `sourceModelID` leave the schema and become constants.

Footer: “Save” (disabled as long as nothing changes), “Reset
to defaults”, and the displayed file path. Validation errors
are displayed on the relevant field.

### 5. Packaging

- `package.json`: `"exports": { ".": "./index.ts", "./gui-experimental":
  "./dist/gui-experimental.cjs", "./rpc": "./src/rpc.ts" }`, devDeps `vite`,
  `vite-plugin-solid`, `solid-js`.
- `vite.config.ts` with the `gui()` preset by default (`src/gui.tsx` →
  `dist/gui-experimental.cjs`).
- `bun run build` = `vite build`. `dist/` is committed so that an installation
  by symlink works without a build (the local loader does not build).
- The RPC is exported under `./rpc` so that other plugins can use it
  later.

### 6. Web

The page must work in the web app (`platform: "web"`). The screen only uses
`ctx.client.rpc` and the settings components: nothing specific to Electron.
First step of the plan: verify that a local folder `./gui-experimental` is
loaded by `opencode web` and by Desktop, with a witness page.

### 7. Tests

- `bun test`: file load/write/migration, validation (schema,
  tiers), defaults merge, live application (the router reads the new
  config), refusal that changes nothing.
- Manual: page in Desktop (edit, save, reject, reload), then web app.

## Risks

- **Exports and local folder**: adding `exports` changes the resolution of the
  server entry point of a symlinked folder. Verification first; fallback
  if needed (keep `index.ts` at the root and declare only
  `./gui-experimental`).
- **`opencode web`** may not load local plugin GUIs. Documented fallback:
  Desktop only, the screen remaining identical.
- **Manual rebuild**: committed `dist/` may diverge from the sources. Mitigation:
  a test that fails if `dist/gui-experimental.cjs` is older than
  `src/gui.tsx`.
- The GUI API is experimental: component names may change.

## Decisions taken by the builder (to be reviewed)

1. The config file is created with the defaults on first start, without ever
   reading `opencode.json` (one-shot migration of the current options).
2. `decisionsLogPath` / `ledgerPath` leave the config and become fixed.
3. Live application via a config accessor; hooks unchanged.
4. `dist/` committed with a freshness test.
5. No tier forcing in the screen (existing tool and command).
6. Inter-process convergence by `mtime` check (1 s), no `fs.watch`.
7. Migration: `opencode.json` is never rewritten; the options are migrated once
   then ignored, and the screen reports it.
8. Invalid config: never a silent return to the defaults when the tiers
   are unusable — routing inactive and explicit error. `setup` never
   throws, RPC always registered.
9. Classifier selector: short list + free entry + on-demand probe
   (no network on load).
10. `providers` read-only, save refused if modified; `aliasID` and
    `sourceModelID` frozen.

## Open questions

None blocking.
