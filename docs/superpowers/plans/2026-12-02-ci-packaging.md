# CI and packaging Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Verify every change via GitHub Actions and publish an installable archive at every tag.

**Architecture:** Two GitHub Actions workflows: `ci.yml` (tests, typechecking, bundle freshness) and `release.yml` (same checks, tag/version check, `git archive` archive attached to a release). The package stays private and is not published to npm; installation from the archive runs `bun install --frozen-lockfile`.

**Tech Stack:** GitHub Actions, Bun 1.3.x, Vite, `gh` CLI, `git archive`.

**Spec:** `docs/superpowers/specs/2026-12-02-ci-packaging-design.md`

## Global Constraints

- Bun `1.3.x` everywhere in the workflows (`oven-sh/setup-bun@v2`).
- No new npm dependency.
- `private: true` stays in `package.json`; no npm publication.
- `dist/gui-experimental.cjs` stays committed and must match the sources.
- Initial version: `0.1.0`; release tag: `v0.1.0`.

## Review Focus

- Different Bun version in CI and locally: the tests use `Bun.sleep`, `Bun.spawn`, `Bun.write`; a different major Bun can break them. Both workflows pin `1.3.x`.
- Tag not matching `package.json`: the archive would carry a wrong version number. The release workflow fails if `v<version>` ≠ tag.
- Archive without runtime files (`index.ts`, `src/`, `dist/`): the plugin does not load. A "Verify archive" step checks the required entries.
- Stale committed GUI bundle: the Desktop UI loads the old code. `test/dist.test.ts` detects it in CI, and the release redoes `bun run build` + `git diff --exit-code -- dist/`.
- Runtime dependencies missing after extraction (`effect`, `@opencode/client`): the server fails at load. The installation procedure includes `bun install --frozen-lockfile`; this case is not automated (out of scope).

---

### Task 1: CI workflow

**Files:**
- Create: `.github/workflows/ci.yml`

**Interfaces:**
- Consumes: existing scripts `bun test`, `bunx tsc --noEmit`.
- Produces: GitHub Actions check named `CI`, job `test`, used as the PR status.

- [ ] **Step 1: Create `.github/workflows/ci.yml`**

```yaml
name: CI

on:
  pull_request:
  push:
    branches: [main]
  workflow_dispatch:

permissions:
  contents: read

concurrency:
  group: ci-${{ github.ref }}
  cancel-in-progress: true

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: oven-sh/setup-bun@v2
        with:
          bun-version: 1.3.x
      - run: bun install --frozen-lockfile
      - run: bunx tsc --noEmit
      - run: bun test
```

- [ ] **Step 2: Verify the YAML syntax**

Run: `python3 -c "import yaml; yaml.safe_load(open('.github/workflows/ci.yml')); print('ok')"`
Expected: `ok`

- [ ] **Step 3: Commit**

```bash
git add .github/workflows/ci.yml
git commit -m "ci: run typecheck and tests on pull requests"
```

- [ ] **Step 4: Push the branch and verify the run**

Run: `git push -u origin feat/ci-packaging`
Then: `gh run list --workflow ci.yml --limit 1`
Then: `gh run watch <run-id> --exit-status`
Expected: the run finishes successfully (`✓`). If a test fails in CI while it passes locally, fix the cause in the workflow (Bun version, environment variables) before continuing.

---

### Task 2: Version and release workflow

**Files:**
- Modify: `package.json` (add `"version": "0.1.0"` after `"name"`)
- Create: `.github/workflows/release.yml`

**Interfaces:**
- Consumes: `CI` check (same commands), committed `dist/gui-experimental.cjs`, `bun run build`.
- Produces: GitHub release `v<version>` with the asset `opencode-tier-router-v<version>.tar.gz`, archive prefixed `opencode-tier-router/`.

- [ ] **Step 1: Add the version to `package.json`**

After `"name": "opencode-tier-router",`, insert:

```json
  "version": "0.1.0",
```

- [ ] **Step 2: Create `.github/workflows/release.yml`**

```yaml
name: Release

on:
  push:
    tags: ["v*"]

permissions:
  contents: write

jobs:
  release:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: oven-sh/setup-bun@v2
        with:
          bun-version: 1.3.x
      - run: bun install --frozen-lockfile
      - run: bunx tsc --noEmit
      - run: bun test
      - name: Check tag matches package version
        run: |
          expected="v$(node -p "require('./package.json').version")"
          if [ "$expected" != "$GITHUB_REF_NAME" ]; then
            echo "tag $GITHUB_REF_NAME does not match package.json version $expected" >&2
            exit 1
          fi
      - run: bun run build
      - run: git diff --exit-code -- dist/
      - name: Archive
        run: |
          git archive --format=tar.gz --prefix=opencode-tier-router/ \
            -o "opencode-tier-router-$GITHUB_REF_NAME.tar.gz" "$GITHUB_REF_NAME"
      - name: Verify archive
        run: |
          for entry in package.json index.ts src/tui.ts src/rpc.ts dist/gui-experimental.cjs bun.lock; do
            tar -tzf "opencode-tier-router-$GITHUB_REF_NAME.tar.gz" \
              | grep -qx "opencode-tier-router/$entry" \
              || { echo "missing $entry in archive" >&2; exit 1; }
          done
      - run: gh release create "$GITHUB_REF_NAME" "opencode-tier-router-$GITHUB_REF_NAME.tar.gz" --generate-notes
        env:
          GH_TOKEN: ${{ github.token }}
```

- [ ] **Step 3: Verify the YAML syntax and the JSON**

Run: `python3 -c "import yaml, json; yaml.safe_load(open('.github/workflows/release.yml')); json.load(open('package.json')); print('ok')"`
Expected: `ok`

- [ ] **Step 4: Verify the archive contents locally**

Run:
```bash
git archive --format=tar.gz --prefix=opencode-tier-router/ -o /tmp/tier-router-check.tar.gz HEAD
tar -tzf /tmp/tier-router-check.tar.gz | grep -E 'opencode-tier-router/(package.json|index.ts|src/tui.ts|src/rpc.ts|dist/gui-experimental.cjs|bun.lock)$'
```
Expected: six lines, one per entry.

- [ ] **Step 5: Commit**

```bash
git add package.json .github/workflows/release.yml
git commit -m "ci: publish tagged releases as tarballs"
```

---

### Task 3: Installation documentation

**Files:**
- Modify: `README.md` (`## Installation` section, lines ~52-68)
- Modify: `README.fr.md` (equivalent section)

**Interfaces:**
- Consumes: asset name defined in Task 2 (`opencode-tier-router-vX.Y.Z.tar.gz`), existing config path `./plugins/tier-router`.
- Produces: release procedure + dev procedure.

- [ ] **Step 1: Replace the Installation section of `README.md`**

````markdown
## Installation

### From a release

Download `opencode-tier-router-vX.Y.Z.tar.gz` from the repository releases, then:

```bash
mkdir -p ~/.config/opencode/plugins/tier-router
tar -xzf opencode-tier-router-vX.Y.Z.tar.gz \
  -C ~/.config/opencode/plugins/tier-router --strip-components=1
(cd ~/.config/opencode/plugins/tier-router && bun install --frozen-lockfile)
```

then in `~/.config/opencode/opencode.json`:

```jsonc
{ "plugins": [{ "package": "./plugins/tier-router" }] }
```

### Development (symlink)

```bash
bun install
ln -s "$PWD" ~/.config/opencode/plugins/tier-router
```

Use the same `plugins` entry as above.
````

- [ ] **Step 2: Replace the Installation section of `README.fr.md`**

````markdown
## Installation

### From a release

Download `opencode-tier-router-vX.Y.Z.tar.gz` from the repository releases, then:

```bash
mkdir -p ~/.config/opencode/plugins/tier-router
tar -xzf opencode-tier-router-vX.Y.Z.tar.gz \
  -C ~/.config/opencode/plugins/tier-router --strip-components=1
(cd ~/.config/opencode/plugins/tier-router && bun install --frozen-lockfile)
```

then in `~/.config/opencode/opencode.json`:

```jsonc
{ "plugins": [{ "package": "./plugins/tier-router" }] }
```

### Development (symlink)

```bash
bun install
ln -s "$PWD" ~/.config/opencode/plugins/tier-router
```

Use the same `plugins` entry as above.
````

- [ ] **Step 3: Verify that both files reference the same asset**

Run: `grep -n "opencode-tier-router-vX.Y.Z.tar.gz" README.md README.fr.md`
Expected: one occurrence per file.

- [ ] **Step 4: Commit**

```bash
git add README.md README.fr.md
git commit -m "docs: document release and development installs"
```

---

## Final validation

- [ ] Push the branch, open the PR, verify that the `CI` check is green.
- [ ] After merging to `main`, create the tag: `git tag v0.1.0 && git push origin v0.1.0`.
- [ ] Verify the release: `gh release view v0.1.0 --json assets`.
- [ ] Install the archive into a temporary `HOME` and verify that the plugin loads (`opencode models | grep opencode-go/auto`).
