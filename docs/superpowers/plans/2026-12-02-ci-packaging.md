# CI et packaging Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Vérifier chaque changement via GitHub Actions et publier une archive installable à chaque tag.

**Architecture:** Deux workflows GitHub Actions : `ci.yml` (tests, typage, fraîcheur du bundle) et `release.yml` (mêmes checks, contrôle tag/version, archive `git archive` attachée à une release). Le paquet reste privé et non publié sur npm ; l'installation depuis l'archive lance `bun install --frozen-lockfile`.

**Tech Stack:** GitHub Actions, Bun 1.3.x, Vite, `gh` CLI, `git archive`.

**Spec:** `docs/superpowers/specs/2026-12-02-ci-packaging-design.md`

## Global Constraints

- Bun `1.3.x` partout dans les workflows (`oven-sh/setup-bun@v2`).
- Aucune nouvelle dépendance npm.
- `private: true` reste dans `package.json` ; pas de publication npm.
- `dist/gui-experimental.cjs` reste commité et doit correspondre aux sources.
- Version initiale : `0.1.0` ; tag de release : `v0.1.0`.

## Review Focus

- Version de Bun différente en CI et en local : les tests utilisent `Bun.sleep`, `Bun.spawn`, `Bun.write` ; un Bun majeur différent peut casser. Les deux workflows pinent `1.3.x`.
- Tag ne correspondant pas à `package.json` : l'archive porterait un numéro de version faux. Le workflow de release échoue si `v<version>` ≠ tag.
- Archive sans fichier runtime (`index.ts`, `src/`, `dist/`) : le plugin ne charge pas. Une étape « Verify archive » vérifie les entrées requises.
- Bundle GUI commité obsolète : l'UI Desktop charge l'ancien code. `test/dist.test.ts` le détecte en CI, et la release refait `bun run build` + `git diff --exit-code -- dist/`.
- Dépendances runtime absentes après extraction (`effect`, `@opencode/client`) : le serveur échoue au chargement. La procédure d'installation inclut `bun install --frozen-lockfile` ; ce cas n'est pas automatisé (hors périmètre).

---

### Task 1: Workflow CI

**Files:**
- Create: `.github/workflows/ci.yml`

**Interfaces:**
- Consumes: scripts existants `bun test`, `bunx tsc --noEmit`.
- Produces: check GitHub Actions nommé `CI`, job `test`, utilisé comme statut de PR.

- [ ] **Step 1: Créer `.github/workflows/ci.yml`**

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

- [ ] **Step 2: Vérifier la syntaxe YAML**

Run: `python3 -c "import yaml; yaml.safe_load(open('.github/workflows/ci.yml')); print('ok')"`
Expected: `ok`

- [ ] **Step 3: Commit**

```bash
git add .github/workflows/ci.yml
git commit -m "ci: run typecheck and tests on pull requests"
```

- [ ] **Step 4: Pousser la branche et vérifier l'exécution**

Run: `git push -u origin feat/ci-packaging`
Then: `gh run list --workflow ci.yml --limit 1`
Then: `gh run watch <run-id> --exit-status`
Expected: le run se termine avec succès (`✓`). Si un test échoue en CI alors qu'il passe en local, corriger la cause dans le workflow (version Bun, variables d'environnement) avant de continuer.

---

### Task 2: Version et workflow de release

**Files:**
- Modify: `package.json` (ajouter `"version": "0.1.0"` après `"name"`)
- Create: `.github/workflows/release.yml`

**Interfaces:**
- Consumes: check `CI` (mêmes commandes), `dist/gui-experimental.cjs` commité, `bun run build`.
- Produces: release GitHub `v<version>` avec l'asset `opencode-tier-router-v<version>.tar.gz`, archive préfixée `opencode-tier-router/`.

- [ ] **Step 1: Ajouter la version dans `package.json`**

Après `"name": "opencode-tier-router",`, insérer :

```json
  "version": "0.1.0",
```

- [ ] **Step 2: Créer `.github/workflows/release.yml`**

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

- [ ] **Step 3: Vérifier la syntaxe YAML et le JSON**

Run: `python3 -c "import yaml, json; yaml.safe_load(open('.github/workflows/release.yml')); json.load(open('package.json')); print('ok')"`
Expected: `ok`

- [ ] **Step 4: Vérifier localement le contenu de l'archive**

Run:
```bash
git archive --format=tar.gz --prefix=opencode-tier-router/ -o /tmp/tier-router-check.tar.gz HEAD
tar -tzf /tmp/tier-router-check.tar.gz | grep -E 'opencode-tier-router/(package.json|index.ts|src/tui.ts|src/rpc.ts|dist/gui-experimental.cjs|bun.lock)$'
```
Expected: six lignes, une par entrée.

- [ ] **Step 5: Commit**

```bash
git add package.json .github/workflows/release.yml
git commit -m "ci: publish tagged releases as tarballs"
```

---

### Task 3: Documentation d'installation

**Files:**
- Modify: `README.md` (section `## Installation`, lignes ~52-68)
- Modify: `README.fr.md` (section équivalente)

**Interfaces:**
- Consumes: nom d'asset défini en Task 2 (`opencode-tier-router-vX.Y.Z.tar.gz`), chemin de config existant `./plugins/tier-router`.
- Produces: procédure release + procédure dev.

- [ ] **Step 1: Remplacer la section Installation de `README.md`**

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

- [ ] **Step 2: Remplacer la section Installation de `README.fr.md`**

````markdown
## Installation

### Depuis une release

Télécharger `opencode-tier-router-vX.Y.Z.tar.gz` depuis les releases du dépôt, puis :

```bash
mkdir -p ~/.config/opencode/plugins/tier-router
tar -xzf opencode-tier-router-vX.Y.Z.tar.gz \
  -C ~/.config/opencode/plugins/tier-router --strip-components=1
(cd ~/.config/opencode/plugins/tier-router && bun install --frozen-lockfile)
```

puis dans `~/.config/opencode/opencode.json` :

```jsonc
{ "plugins": [{ "package": "./plugins/tier-router" }] }
```

### Développement (symlink)

```bash
bun install
ln -s "$PWD" ~/.config/opencode/plugins/tier-router
```

Utiliser la même entrée `plugins` que ci-dessus.
````

- [ ] **Step 3: Vérifier que les deux fichiers référencent le même asset**

Run: `grep -n "opencode-tier-router-vX.Y.Z.tar.gz" README.md README.fr.md`
Expected: une occurrence par fichier.

- [ ] **Step 4: Commit**

```bash
git add README.md README.fr.md
git commit -m "docs: document release and development installs"
```

---

## Validation finale

- [ ] Pousser la branche, ouvrir la PR, vérifier que le check `CI` est vert.
- [ ] Après merge sur `main`, créer le tag : `git tag v0.1.0 && git push origin v0.1.0`.
- [ ] Vérifier la release : `gh release view v0.1.0 --json assets`.
- [ ] Installer l'archive dans un `HOME` temporaire et vérifier que le plugin se charge (`opencode models | grep opencode-go/auto`).
