# Design — GUI settings screen for opencode-tier-router

Date: 2026-11-29
Status: proposé (en attente d'approbation)

## Intent

Donner au plugin une page de configuration dans l'interface OpenCode Desktop
(et dans l'app web), et faire de `~/.local/share/opencode/tier-router/config.json`
la **seule** source de configuration : ni `opencode.json`, ni variables
d'environnement, ni double lecture.

L'écran doit permettre de régler ce qui se règle aujourd'hui à la main (mode,
budget, classifieur, garde de cache, table des paliers) sans éditer de JSON, et
montrer l'état du routeur (palier courant, dépense du jour, dernières décisions).

## Non-goals

- Pas d'écran TUI : le module `@opencode/plugin/cli` est une autre API, hors
  périmètre.
- Pas d'édition de `opencode.json` : le plugin y reste déclaré, sans options.
- Pas de gestion multi-comptes ni de profils nommés : un seul fichier, une seule
  config par machine.
- Pas de budget temps réel : la dépense affichée reste l'estimation du ledger.
- Pas de forçage de palier depuis l'écran (l'outil `tier_router` et la commande
  existent déjà pour ça).

## Anti-goals

- Un écran qui écrit un état que le routeur ne lit pas (config fantôme).
- Deux sources qui divergent : aucune valeur de configuration ne doit subsister
  dans `opencode.json`.
- Un enregistrement invalide qui casse le routage en cours : la sauvegarde est
  validée avant d'être appliquée, et un refus laisse l'ancienne config active.
- Un écran qui bloque le chargement du plugin si le fichier est absent ou
  corrompu : on retombe sur les défauts, l'écran le signale.

## Constraints

- Le GUI ne charge que si la partie serveur charge elle-même (« A plugin whose
  server part fails to load has no GUI »).
- `./gui-experimental` doit être **un seul fichier CommonJS prébuilt** (Vite +
  preset `@opencode/plugin/gui/vite`), et le paquet doit déclarer `name` et
  `exports` pour qu'un dossier local soit résolu par ces exports.
- Les ids de plugins de l'app sont réservés : `tier-router` est libre, mais la page
  et les commandes sont préfixées `tier-router.*`.
- Aucune dépendance runtime ajoutée côté serveur ; Solid/Vite restent des
  devDependencies.
- Les tests serveur restent en `bun test` ; l'écran se vérifie à la main dans
  Desktop.

## Approaches considered

1. **Page Settings + RPC + fichier unique** (retenu). La page vit dans Settings,
   lit et écrit via un RPC du plugin (`getConfig`, `saveConfig`, `status`). Le
   serveur valide, écrit le fichier, applique à chaud et émet un événement.
2. **Panneau latéral « Router »**. Plus contextuel (palier courant, dépense,
   forçage), mais ce n'est pas un écran de configuration : les réglages
   resteraient ailleurs. Rejeté comme écran principal ; candidat plus tard.
3. **Page minimaliste, table des paliers en JSON éditable**. Rapide, mais
   reproduit dans une textarea exactement ce qu'on veut éviter. Rejeté.

## Design

### 1. Fichier unique

Chemin fixe : `~/.local/share/opencode/tier-router/config.json` (pas d'option
pour le déplacer : une option serait une deuxième source). Au chargement :

1. fichier absent → écrit avec les **défauts intégrés** (table à 6 paliers, mode
   `auto`, budget vide, classifieur `opencode-go/jev-1.14`), puis chargé ;
2. fichier présent mais invalide → défauts actifs, l'erreur est renvoyée par
   `status` et affichée en tête de page (bandeau d'erreur) ;
3. fichier valide → c'est la config.

`opencode.json` ne porte plus que `{ "package": "./plugins/tier-router" }`.

**Migration.** Le plugin n'édite jamais `opencode.json`. Si le fichier de config
est absent et que `ctx.options` contient des clés de configuration, ces valeurs
sont écrites dans le nouveau fichier une fois, et `status.optionsIgnored` passe à
`true` avec le message « options d'opencode.json ignorées : supprime-les ». Passé
ce premier démarrage, `ctx.options` n'est plus jamais lu, même si le fichier
existe déjà. Pas de marqueur supplémentaire : l'existence du fichier suffit.

**Cas de chargement, distingués.**

| état du fichier | routage | écran |
| --- | --- | --- |
| absent | défauts | config créée, avertissement « nouveau fichier » |
| schema invalide | défauts | bandeau d'erreur, fichier d'origine intact |
| schema valide, paliers inutilisables au catalogue | **inactif** | bandeau nommant chaque palier fautif |
| valide | actif | — |

Un fichier valide dont un palier disparaît du catalogue ne retombe **jamais**
silencieusement sur les défauts : le routage s'arrête et l'écran explique quoi
corriger. `setup` ne lève pas dans ces cas : le RPC, le ledger et les hooks sont
enregistrés même si le routage est inactif, sinon l'utilisateur n'aurait aucun
écran pour réparer son fichier.

Schema (toutes les clés présentes, pas de défauts implicites côté routeur) :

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

`decisionsLogPath` et `ledgerPath` disparaissent de la config : ils sont fixes
(côté serveur), l'écran les affiche en lecture seule.

### 2. Application à chaud

`createRouter` reçoit un **accesseur** (`config: () => RouterConfig`) au lieu de
l'objet, et lit la config à chaque décision. Sur `saveConfig` :

1. validation du JSON (schema + `validateTiers` contre le catalogue réel) ;
2. écriture atomique (`.tmp` puis `rename`) ;
3. remplacement de la config courante et des `TierInfo` dérivés ;
4. `rpc.events.emit("changed", { at })` pour que les pages ouvertes se
   rafraîchissent.

Un refus (schema ou palier invalide) ne touche ni le fichier ni la config
active. Les hooks restent en place : seules les données changent.

**Convergence entre processus.** La config est machine-wide mais chaque serveur
(Desktop, CLI, projet) en garde une copie. L'accesseur vérifie la `mtime` du
fichier au plus une fois par seconde et recharge la config s'il a changé : une
sauvegarde depuis Desktop s'applique donc à toutes les instances en cours, sans
redémarrage et sans `fs.watch`. Un fichier réécrit à l'identique ne déclenche
rien (mtime comparée, pas le contenu).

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

`getConfig` renvoie aussi `models` : pour chaque modèle du catalogue du provider,
son id, ses `variants`, ses prix et limites — c'est ce qui alimente les sélecteurs
de l'écran sans que le GUI connaisse le catalogue.

`status.lastDecisions` : les 30 dernières lignes du journal de décisions,
reparsées, sans contenu de prompt (il n'y en a pas). `status.lastDecision` est la
plus récente : c'est elle que l'écran affiche en tête, avec son `sessionID` et son
heure, sous le libellé « dernière décision » — l'écran est global, pas rattaché à
une session.

`probeClassifier` fait un vrai appel `generate.decisions` (une question triviale)
et rapporte la latence ou l'erreur : c'est le bouton « Tester » du champ
classifieur, et le seul endroit où le plugin touche le réseau à la demande.

### 4. Écran

Page `SettingsPage` id `tier-router`, sections :

- **État** (lecture seule) : palier courant, mode, dépense jour/mois, dépense des
  7 derniers jours (barres), 30 dernières décisions (palier, source, coût).
- **Mode** : `auto` / `shadow` / `off`.
- **Budget** : plafonds jour/mois (vides = pas de plafond), ratios soft/hard.
- **Classifieur** : modèle Jev (liste courte des modèles connus —
  `opencode-go/jev-1.14`, `opencode-go/jev-1.13`, `opencode/jev-1.13-free` — plus
  saisie libre `provider/model`, car les modèles de décision n'apparaissent pas
  dans `ctx.model.list()`), bouton « Tester » (`probeClassifier`), timeout, seuil
  de confiance, longueur minimale.
- **Cache & descente** : `minTokens`, `minTierDelta`, `maxPenaltyUsd`,
  `downgradeDelta`, `fallbackTier`.
- **Paliers** : liste réordonnable ; par ligne, nom, modèle (sélecteur alimenté
  par `models`), variant (sélecteur limité aux variants du modèle, ou « aucun »
  si le modèle n'en expose pas), surcharge `usd` optionnelle. Ajout/suppression,
  avertissement si moins de 2 paliers.
- **Avancé** : `kindMinimumTier` (plancher par nature de tâche) et `providers`,
  en lecture seule avec la mention « redémarrage requis » : les hooks et l'alias
  `auto` sont posés par provider au démarrage, donc `saveConfig` refuse toute
  modification de `providers` (erreur `restart_required`). `aliasID` et
  `sourceModelID` sortent du schema et deviennent des constantes.

Pied de page : « Enregistrer » (désactivé tant que rien ne change), « Réinitialiser
aux défauts », et le chemin du fichier affiché. Les erreurs de validation
s'affichent sur le champ concerné.

### 5. Packaging

- `package.json` : `"exports": { ".": "./index.ts", "./gui-experimental":
  "./dist/gui-experimental.cjs", "./rpc": "./src/rpc.ts" }`, devDeps `vite`,
  `vite-plugin-solid`, `solid-js`.
- `vite.config.ts` avec le preset `gui()` par défaut (`src/gui.tsx` →
  `dist/gui-experimental.cjs`).
- `bun run build` = `vite build`. `dist/` est committé pour qu'une installation
  par symlink fonctionne sans build (le loader local ne build pas).
- Le RPC est exporté sous `./rpc` pour que d'autres plugins puissent l'utiliser
  plus tard.

### 6. Web

La page doit fonctionner dans l'app web (`platform: "web"`). L'écran n'utilise que
`ctx.client.rpc` et les composants de settings : rien de spécifique à Electron.
Première étape du plan : vérifier qu'un `./gui-experimental` de dossier local est
chargé par `opencode web` et par Desktop, avec un page témoin.

### 7. Tests

- `bun test` : chargement/écriture/migration du fichier, validation (schema,
  paliers), merge défauts, application à chaud (le routeur lit la nouvelle
  config), refus qui ne modifie rien.
- Manuel : page dans Desktop (édition, save, rejet, rechargement), puis app web.

## Risques

- **Exports et dossier local** : ajouter `exports` change la résolution du
  point d'entrée serveur d'un dossier symlinké. Vérification en premier ; repli
  si besoin (garder `index.ts` à la racine et déclarer seulement
  `./gui-experimental`).
- **`opencode web`** peut ne pas charger les GUI de plugins locaux. Repli
  documenté : Desktop seul, l'écran restant identique.
- **Rebuild manuel** : `dist/` committé peut diverger des sources. Mitigation :
  un test qui échoue si `dist/gui-experimental.cjs` est plus ancien que
  `src/gui.tsx`.
- L'API GUI est expérimentale : les noms de composants peuvent changer.

## Décisions prises par le builder (à relire)

1. Le fichier de config est créé aux défauts au premier démarrage, sans jamais
   lire `opencode.json` (migration one-shot des options actuelles).
2. `decisionsLogPath` / `ledgerPath` quittent la config et deviennent fixes.
3. Application à chaud par accesseur de config ; hooks inchangés.
4. `dist/` committé avec un test de fraîcheur.
5. Pas de forçage de palier dans l'écran (outil et commande existants).
6. Convergence inter-processus par vérification de `mtime` (1 s), pas de `fs.watch`.
7. Migration : `opencode.json` n'est jamais réécrit ; les options sont migrées une
   fois puis ignorées, et l'écran le signale.
8. Config invalide : jamais de retour silencieux aux défauts quand les paliers
   sont inutilisables — routage inactif et erreur explicite. `setup` ne lève
   jamais, RPC toujours enregistré.
9. Sélecteur de classifieur : liste courte + saisie libre + sonde à la demande
   (pas de réseau au chargement).
10. `providers` lecture seule, refus de sauvegarde si modifié ; `aliasID` et
    `sourceModelID` figés.

## Open questions

Aucune bloquante.
