# CI and packaging — design

Date: 2026-12-02

> **Superseded on 2026-12-06** by `2026-12-06-npm-release-design.md`: the package is now
> published on npm as `@bsauvajon/opencode-tier-router` and `private: true` is gone. The
> CI and archive parts below still apply; the "no npm publication" decisions do not.

## Context

The repository has no pipeline: `bun test` (22 files), `bunx tsc --noEmit`
and the freshness of `dist/gui-experimental.cjs` are only checked by hand.
The current installation is a symlink of the repository into
`~/.config/opencode/plugins/tier-router`, which assumes a clone and
`bun install`.

Goal: verify every change automatically on GitHub Actions, and
produce a versioned artifact that can be installed without cloning the repository.

## Decisions

- Distribution through a **GitHub release** containing an archive of the tag.
- No npm publication; `private: true` stays.
- No `node_modules` in the archive: the installation runs
  `bun install --frozen-lockfile`.
- The archive is produced by `git archive` on the tag, so it contains
  only committed files (sources, committed `dist/`, `bun.lock`).

## CI — `.github/workflows/ci.yml`

Triggers: `pull_request`, push to `main`, `workflow_dispatch`.
Concurrency per workflow + cancellation of outdated runs.
Permissions: `contents: read`.

Steps:

1. `actions/checkout@v4`
2. `oven-sh/setup-bun@v2` with `bun-version: 1.3.x`
3. `bun install --frozen-lockfile`
4. `bunx tsc --noEmit`
5. `bun test`

`bun test` includes `test/dist.test.ts`, which rebuilds the GUI bundle in
memory and compares it with the committed file: no separate build step.

## Release — `.github/workflows/release.yml`

Trigger: push of a `v*` tag. Permissions: `contents: write`.

1. Same steps as CI.
2. Verify that `v<version from package.json>` is exactly the tag; otherwise
   fail. `package.json` gains `"version": "0.1.0"`.
3. `bun run build` then `git diff --exit-code -- dist/`: the published bundle
   matches the sources.
4. `git archive --format=tar.gz --prefix=opencode-tier-router/ \
   -o opencode-tier-router-$TAG.tar.gz $TAG`
5. `gh release create $TAG opencode-tier-router-$TAG.tar.gz --generate-notes`

## Installation from a release

```bash
mkdir -p ~/.config/opencode/plugins/tier-router
curl -L <release>/opencode-tier-router-vX.Y.Z.tar.gz \
  | tar -xz -C ~/.config/opencode/plugins/tier-router --strip-components=1
(cd ~/.config/opencode/plugins/tier-router && bun install --frozen-lockfile)
```

Then the existing `plugins` configuration points to
`./plugins/tier-router`. The repository symlink remains the development path.

The `bun install` is required: `effect` and `@opencode/client` are
runtime dependencies of the server; `@opencode/plugin` and `solid-js` are provided
by the host but are still installed by the same command.

## Out of scope

- npm or GitHub Packages publication.
- Standalone archive without `bun install` (server bundle).
- Multi-OS / multi-Bun matrix.
- CI dependency cache.
- Automated version bump (manual edit of `package.json` + tag).

## Acceptance criteria

- A PR that breaks a test, typechecking or the GUI bundle fails in CI.
- A tag whose version does not match `package.json` fails.
- A valid tag publishes a release with an extractable archive, and
  the documented installation loads the plugin (`opencode models | grep
  opencode-go/auto`).
