# npm release 0.1.0 — design

Date: 2026-12-06

## Context

`docs/superpowers/specs/2026-12-02-ci-packaging-design.md` chose a GitHub release
archive and explicitly excluded npm. Installing the plugin meant downloading a
tarball and running `bun install` in `~/.config/opencode/plugins/tier-router`.

Goal: publish the plugin on npm so that installation is a single
`opencode plugin add` (or one `plugins` entry), and keep the archive for offline use.

## Decisions

- Package name: `opencode-tier-router` (unscoped, public). The first choice was the
  scoped `@bsauvajon/opencode-tier-router`, but that scope belongs to an npm account
  whose email could not be verified (`npm org ls bsauvajon` → owner `bsauvajon`,
  publisher logged in as `bsauvajon38`), and npm refuses the publish with
  `404 … or you do not have permission`. The unscoped name was free on the registry.
- `private: true` removed; `publishConfig.access: "public"`.
- MIT `LICENSE` added; `license` field set.
- `files`: `index.ts`, `src`, `dist`, `README.md`, `LICENSE`. Tests, docs, workflows,
  `bun.lock`, `tsconfig.json` and `vite.config.ts` stay out of the tarball.
- `@opencode/plugin` moves from `devDependencies` to `dependencies` (pinned `2.4.2`,
  like `@opencode/client`): the parts import runtime values from it
  (`Plugin.define`, `Model.Ref`, `Tool.Error`, `Rpc.define`).
- `solid-js` moves from `devDependencies` to `dependencies` (`^1.9.0`): the GUI bundle is
  not self-contained (`dist/gui-experimental.cjs` requires `solid-js` and
  `solid-js/web`), and the TUI part reaches it through `@opencode/plugin/tui`, which
  declares `solid-js` as an optional peer. `vite` and `vite-plugin-solid` stay
  devDependencies (build only).
- Publication through **npm trusted publishing (OIDC)**: no long-lived token, provenance
  generated automatically (public repo, public package).
- The GitHub release archive is kept and still attached to every tag.
- Version `0.1.0`, tag `v0.1.0`.

## package.json

`repository.url` must match the GitHub repository exactly
(`git+https://github.com/bsauvajon/opencode-tier-router.git`), otherwise trusted
publishing refuses the publish.

The package self-reference in `test/notifications.test.ts`
(`opencode-tier-router/tui`) follows the new name.

## CI — `.github/workflows/ci.yml`

Adds `actions/setup-node@v6` (Node 24, npm 11) because `test/package.test.ts` shells out
to `npm pack --dry-run --json`.

## New test — `test/package.test.ts`

- The package is publishable: name, no `private`, MIT, `publishConfig.access`,
  `repository.url`, runtime dependencies present.
- The tarball contains `package.json`, `README.md`, `LICENSE`, `index.ts`,
  `src/tui.ts`, `src/rpc.ts`, `dist/gui-experimental.cjs` and every file under `src/`.
- The tarball contains no test, doc, workflow or tooling file.

## Release — `.github/workflows/release.yml`

Trigger: push of a `v*` tag. Two jobs, so the job that can publish never installs
dependencies: `bun install` runs dependency lifecycle scripts, and a job holding
`id-token: write` must not run them.

`verify` — permissions `contents: read`:

1. Same checks as CI (typecheck, tests including bundle freshness and package contents).
2. Tag must equal `v<package.json version>`.
3. `bun run build` then `git diff --exit-code -- dist/`.

`publish` — `needs: verify`, permissions `contents: write`, `id-token: write`:

1. npm must be >= 11.5.1 (trusted publishing requirement).
2. `git archive` + archive verification (unchanged).
3. `npm publish` unless `npm view <name>@<version>` already resolves — the step is
   idempotent so a re-run after a partial failure does not fail on an existing version.
4. `gh release create` with the archive, unless the release already exists.

The publish runs before the GitHub release: a failed publish leaves no release behind,
and every later step is skippable, so the workflow can be re-run from any partial state.

## Bootstrap

npm requires the package to exist before a trusted publisher can be attached
(`npm trust`: "Package must exist"). So:

1. Publish `0.1.0` once by hand: `npm publish --access public` (npm login, 2FA).
2. Add the trusted publisher on npmjs.com: GitHub Actions, user `bsauvajon`, repository
   `opencode-tier-router`, workflow filename `release.yml`, allow `npm publish`.
3. Push the tag `v0.1.0`: the workflow skips the publish (version already on npm) and
   creates the GitHub release. The next version is published by the workflow itself.

A new trusted publisher must complete its first successful publish within 2 days,
otherwise it expires. Step 3 does not validate it (no OIDC publish happens), so the next
version has to go through the workflow within those 2 days, or the configuration has to
be created again.

## Documentation

`README.md`: npm installation first (`opencode plugin add`, `plugins` entry, pinning and
`opencode plugin update`), archive install kept as the offline path, symlink for
development, and a `Releasing` section with the bootstrap sequence.

## Out of scope

- Scoped packages (`@bsauvajon/…` needs a verified npm account owning that scope).
- Staged publishing (`npm stage publish`) and dist-tag management.
- Automated version bump: `package.json` is edited by hand before tagging.
- Publishing the GUI bundle as a separate artifact.

## Acceptance criteria

- `bun test` and `bunx tsc --noEmit` pass with the new package test.
- `npm pack` tarball loads the server, TUI and RPC exports (`.`, `./tui`, `./rpc`)
  after `bun add` in a clean directory. `./gui-experimental` cannot be imported outside
  OpenCode Desktop — its bundle `require`s `@opencode/plugin/gui`, which only exposes an
  `import` condition, and it already fails the same way from the repository checkout — so
  it is checked through the tarball contents, not by importing it.
- A tag whose version does not match `package.json` fails.
- After the bootstrap publish and the trusted publisher, a tag publishes to npm and
  creates the GitHub release; re-running the workflow does not fail.
