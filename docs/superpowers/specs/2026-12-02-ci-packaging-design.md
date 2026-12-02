# CI et packaging — design

Date : 2026-12-02

## Contexte

Le dépôt n'a aucun pipeline : `bun test` (22 fichiers), `bunx tsc --noEmit`
et la fraîcheur de `dist/gui-experimental.cjs` ne sont vérifiés qu'à la main.
L'installation actuelle est un symlink du dépôt dans
`~/.config/opencode/plugins/tier-router`, ce qui suppose un clone et
`bun install`.

Objectif : vérifier chaque changement automatiquement sur GitHub Actions, et
produire un artefact versionné installable sans cloner le dépôt.

## Décisions

- Distribution par **release GitHub** contenant une archive du tag.
- Pas de publication npm ; `private: true` reste.
- Pas de `node_modules` dans l'archive : l'installation lance
  `bun install --frozen-lockfile`.
- L'archive est produite par `git archive` sur le tag, donc elle ne contient
  que des fichiers commités (sources, `dist/` commité, `bun.lock`).

## CI — `.github/workflows/ci.yml`

Déclencheurs : `pull_request`, push sur `main`, `workflow_dispatch`.
Concurrence par workflow + annulation des exécutions obsolètes.
Permissions : `contents: read`.

Étapes :

1. `actions/checkout@v4`
2. `oven-sh/setup-bun@v2` avec `bun-version: 1.3.x`
3. `bun install --frozen-lockfile`
4. `bunx tsc --noEmit`
5. `bun test`

`bun test` inclut `test/dist.test.ts`, qui reconstruit le bundle GUI en
mémoire et le compare au fichier commité : pas d'étape build séparée.

## Release — `.github/workflows/release.yml`

Déclencheur : push d'un tag `v*`. Permissions : `contents: write`.

1. Mêmes étapes que la CI.
2. Vérifier que `v<version de package.json>` est exactement le tag ; sinon
   échec. `package.json` gagne `"version": "0.1.0"`.
3. `bun run build` puis `git diff --exit-code -- dist/` : le bundle publié
   correspond aux sources.
4. `git archive --format=tar.gz --prefix=opencode-tier-router/ \
   -o opencode-tier-router-$TAG.tar.gz $TAG`
5. `gh release create $TAG opencode-tier-router-$TAG.tar.gz --generate-notes`

## Installation depuis une release

```bash
mkdir -p ~/.config/opencode/plugins/tier-router
curl -L <release>/opencode-tier-router-vX.Y.Z.tar.gz \
  | tar -xz -C ~/.config/opencode/plugins/tier-router --strip-components=1
(cd ~/.config/opencode/plugins/tier-router && bun install --frozen-lockfile)
```

Puis la configuration `plugins` existante pointe vers
`./plugins/tier-router`. Le symlink du dépôt reste la voie de développement.

Le `bun install` est nécessaire : `effect` et `@opencode/client` sont des
dépendances runtime du serveur ; `@opencode/plugin` et `solid-js` sont fournis
par l'hôte mais restent installés par la même commande.

## Hors périmètre

- Publication npm ou GitHub Packages.
- Archive autonome sans `bun install` (bundle serveur).
- Matrice multi-OS / multi-Bun.
- Cache de dépendances CI.
- Bump de version automatisé (édition manuelle de `package.json` + tag).

## Critères d'acceptation

- Une PR qui casse un test, le typage ou le bundle GUI échoue en CI.
- Un tag dont la version ne correspond pas à `package.json` échoue.
- Un tag valide publie une release avec une archive extractible, et
  l'installation documentée charge le plugin (`opencode models | grep
  opencode-go/auto`).
