# Design — `opencode-tier-router`

Date: 2026-11-29
Status: proposé (en attente d'approbation)

## Intent

Un plugin OpenCode V2 qui choisit, à chaque requête, le **modèle et le variant** à
utiliser parmi une échelle de paliers configurable, en s'appuyant sur le Jev fourni
par le provider `opencode` (pas de clé externe) et sur le coût réel de la session.

Pourquoi : `reasoning-router` ne fait varier que l'effort d'un modèle unique et
refuse les modèles opencode-go. Ici, on veut l'inverse — un palier = un couple
`(modèle, variant)` — sans réécriture HTTP, en restant 100 % OpenCode (Go ou Zen).

## Non-goals

- Routage vers un autre provider : impossible avec `experimental.model.resolve`
  (« A model from another provider fails as unavailable »).
- Routage par outil (tool-level) ou par sous-agent.
- Interface graphique (barre sous le composer, etc.).
- Facturation réelle : le coût vient de ce qu'OpenCode rapporte, pas d'un appel API.
- Remplacer `/model` : le choix explicite de l'utilisateur reste souverain hors alias.

## Anti-goals

- Modifier silencieusement une session qui n'utilise pas l'alias `auto`.
- Bloquer ou faire échouer une requête parce que Jev est lent/indisponible.
- Envoyer du code ou des sorties d'outils au classifieur.
- Écrire des prompts, des credentials ou des erreurs brutes dans les logs.

## Constraints

- OpenCode V2 ≥ 2.0.18 (testé ici sur 2.4.2), plugin Promise (`Plugin.define`).
- Providers cibles : `opencode-go` et `opencode` (Zen) — tous deux servis par
  `@ai-sdk/openai-compatible`, donc même mécanique, providers configurables.
- Jev : `opencode/jev-1.14` (repli `jev-1.13`), via `ctx.experimental.generate.decisions`.
  API vérifiée : questions `predicate` / `choice` / `score`, réponses avec
  `probability` ou `confidence`, et `cost`/`tokens` du classifieur.
- Aucun secret dans la config. Aucune dépendance runtime hors `@opencode/plugin`.

## Approaches considered

1. **Alias `auto` + hook `experimental.model.resolve`** (retenu).
   On ajoute un modèle `auto` au provider existant ; à chaque résolution, si le
   modèle demandé est `auto`, on le remplace par `(modèle, variant)` du palier
   décidé. Natif : pas de body à réécrire, l'authentification et la connexion du
   provider restent celles d'OpenCode. La session garde `auto` comme modèle
   sélectionné, seul le message assistant porte le modèle réel.
2. **Réécriture HTTP** (comme `reasoning-router`).
   Hook `http.request`, remplacement du champ `model` et de l'effort dans le body.
   Fonctionne pour tout provider, mais dépend du protocole réel (openai-compatible
   vs responses), fragile à chaque évolution, et duplique l'auth. Rejeté.
3. **Interception transparente de tous les modèles opencode-go** (à la Hermes).
   Aucun alias à sélectionner, mais écrase les choix explicites de l'utilisateur et
   surprend en cas de bug. Rejeté pour la v1 ; réactivable via `scope: "all"` plus tard.

## Design

### 1. Alias

`setup()` enregistre un modèle `auto` sous chaque provider configuré
(`providers: ["opencode-go"]` par défaut) via `ctx.model.transform` :

```ts
editor.update(providerID, "auto", (model) => {
  model.name = "Auto (tier router)"
  model.capabilities = { ...source.capabilities, input: ["text"], output: ["text"] }
  model.limit = source.limit
})
```

`auto` est un clone des capacités du modèle le plus faible de l'échelle, pour ne
jamais promettre une capacité que le palier choisi n'a pas.

Première étape du plan (spike de vérification, avant tout le reste) : confirmer
qu'un modèle ajouté à `opencode-go` apparaît et qu'une requête l'atteint
(`ctx.model.list("opencode-go")` + une session de test).

### 2. Décision

Hook `experimental.model.resolve`, scopé `{ providerID }`, ignoré si
`event.model.id !== "auto"` ou `event.kind === "title"`.

Pour `kind === "compaction"` : palier le moins cher (résumé = tâche mécanique).

Pour `kind === "primary"` :

1. Raccourcis, sans appel Jev :
   - texte utilisateur < `minPromptChars` (défaut 12) → palier courant inchangé ;
   - slash-command, ack court, continuation (`"continue"`, `"go"`, `"ok"`) →
     inchangé ;
   - pas de nouveau tour utilisateur depuis le dernier routage et palier inchangé
     par la politique → inchangé.
2. Sinon appel Jev (budget `timeoutMs`, défaut 900 ms) avec l'input borné :
   message courant, jusqu'à 3 tours user/assistant précédents tronqués à 2 000
   caractères, nom du modèle actif, estimation de taille de contexte, et le
   snapshot de dépense (jour/mois). Jamais de sortie d'outil brute.
3. Questions (mêmes axes que `hermes-jev-routing`) :
   - `task_kind` (choice) : `plan | implement | debug | refactor | review | explain | chat`
   - `complexity` (score, 5 niveaux)
   - `deep_reasoning` (predicate)
   - `deserved_tier` (score, 5 niveaux, libellés = paliers configurés)
4. Composition : `tier = max(deserved_tier, kindMinimumTier[kind])`, puis applique
   la politique de coût (§4). Si `confidence < confidenceThreshold` (défaut 0.34)
   sur `deserved_tier`, on garde le palier courant.
5. Échec/timeout Jev → heuristique locale (mots-clés `debug|error|trace|race|
   refactor|architecture|plan` + longueur + erreurs d'outils récentes), puis
   `fallbackTier` (défaut : palier courant, sinon 0).

### 3. Table de paliers

Configurée dans les options du plugin ; chaque entrée fixe **modèle et variant**
(`variant: null` pour un modèle sans contrôle de raisonnement). Défaut livré :

```jsonc
"tiers": [
  { "name": "quick",    "model": "glm-5.3-flash",       "variant": "low"  },
  { "name": "light",    "model": "deepseek-v4.1-flash", "variant": "low"  },
  { "name": "standard", "model": "mimo-v2.6-pro",       "variant": null   },
  { "name": "pro",      "model": "qwen4-max",           "variant": "high" },
  { "name": "strong",   "model": "kimi-k3.1-pro",       "variant": "high" },
  { "name": "max",      "model": "gemini-4-argon",      "variant": "high" }
]
```

Justification des trois premiers crans :

- `quick` et `light` sont au même prix (0.15/M in) mais **spécialisés** : glm pour
  le multimodal (vidéo) et les sorties longues (131k) au cache cher (0.03) ;
  deepseek pour le texte courant au cache 10× moins cher (0.003) et 384k de sortie.
  Ce sont deux usages, pas deux marches de prix.
- `standard` (`mimo-v2.6-pro`, 0.435 / 0.87, cache 0.003625, multimodal) casse la
  falaise 0.15 → 1.50 qui existait entre deepseek et qwen. Sans lui, tout
  « implement » classé *standard* coûtait 10× le palier précédent.
- `pro` (`qwen4-max`) écrit son cache à 1.875/M : un changement de modèle vers ce
  palier en session chaude coûte cher, ce que la politique de cache doit refléter.

Les variantes doivent exister pour le modèle (`reasoning_options` de models.dev) ;
`variant: null` est autorisé uniquement quand le modèle n'expose aucun effort
(`mimo-v2.6-pro`), et refusé sinon.

La table ci-dessus est le **défaut livré**. Au chargement, chaque entrée est
validée contre le catalogue réel du provider : modèle absent → entrée écartée avec
un avertissement nommant le palier ; variante absente → idem ; moins de 2 paliers
valides restants → le plugin refuse de s'activer et l'explique dans le journal
(pas de routage silencieux à un seul palier). Une erreur de configuration
**explicite** (table fournie par l'utilisateur) reste, elle, bruyante et bloquante.

Prix : lus depuis `model.cost` du provider (models.dev), avec surcharge possible
par palier (`usd: { input, output, cacheRead }`) pour un provider sans prix.

### 3 bis. Garde de capacité

Un palier plus cher n'est pas un sur-ensemble : `gemini-4-argon` plafonne à 65k
tokens de sortie quand `kimi-k3.1-pro` en sort 1M. Avant d'appliquer un palier, on
vérifie qu'il couvre le besoin du tour :

- `limit.context` ≥ contexte estimé (system + messages + outils) ;
- `limit.output` ≥ sortie attendue (`options.maxTokens`, à défaut la sortie max du
  modèle courant).

Si le palier décidé ne couvre pas, on prend le **moins cher** des paliers qui
couvre ; si aucun ne couvre, on garde le modèle courant. Cette garde s'applique
aussi bien à la montée qu'à la descente.

### 4. Politique de coût

- **Budget machine** : `budget.dailyUsd` / `budget.monthlyUsd` optionnels,
  `softRatio` 0.7, `hardRatio` 0.9. Un seul plafond pour toute la machine, pas un
  plafond par projet. Compteur alimenté par `session.step.ended` (`cost`, `tokens`,
  `assistantMessageID`) de **toutes** les sessions, y compris celles qui n'utilisent
  pas `auto`. Persistance : journal append-only commun à tous les projets
  (`~/.local/share/opencode/tier-router/spend.jsonl`) avec déduplication par
  `assistantMessageID`, plutôt que `ctx.storage` (dont la portée par location
  n'est pas garantie et ferait compter N fois la même dépense quand N projets
  chargent le plugin). Agrégats jour/mois recalculés au chargement, remis à zéro
  au changement de jour/mois local.
- Sous `softRatio` : on ne peut pas monter au-delà du palier dont le coût estimé
  d'un appel typique (tokens d'entrée du tour × prix entrée + `maxTokens` × prix
  sortie) dépasse la marge restante.
- Au-dessus de `hardRatio` : plancher au palier le moins cher, quel que soit Jev.
- **Cache** : changer de modèle invalide le cache de prompt. Tant que la mesure
  n'a pas prouvé le contraire (voir étape de mesure ci-dessous), **tout**
  changement de palier — variant compris — est traité comme un changement de
  cache et soumis à la même garde. Si le dernier pas a lu plus de
  `cache.minTokens` (défaut 20 000) en cache, on n'accepte un changement que si
  l'écart de palier ≥ `cache.minTierDelta` (défaut 1) et si l'économie estimée
  dépasse `cache.maxPenaltyUsd` (défaut 0.05) ; sinon on garde le couple courant.
- **Mesure préalable** (étape du plan, avant de finaliser cette politique) :
  session chaude de 2 requêtes identiques, puis même modèle avec un variant
  différent, comparaison des tokens `cacheRead`/`cacheWrite` rapportés par
  `session.step.ended`. Résultat consigné dans le README. Si le cache survit au
  changement de variant, la garde est relâchée pour les changements de variant
  uniquement ; elle ne l'est jamais pour un changement de modèle.
- Le coût du classifieur Jev (`cost` de la réponse decisions) est ajouté au
  compteur, pour ne pas le rendre invisible.

### 5. Stickyness

Par session : `{ tier, model, variant, lastTurnID }`. Montée immédiate. Descente
seulement au premier tour utilisateur suivant (marqué par le hook `prompt`) et si
la décision est inférieure d'au moins `downgradeDelta` (défaut 1). Objectif : ne
pas osciller entre deux paliers voisins d'un tour à l'autre.

### 6. Modes et observabilité

- `mode: "auto" | "shadow" | "off"` (défaut `auto`).
  - `auto` : la décision est appliquée.
  - `shadow` : `auto` est **quand même résolu** vers le palier sticky de la
    session (initialisé au palier le moins cher, ou à `fallbackTier`) pour que la
    requête aboutisse ; la décision calculée est journalisée comme
    `wouldRouteTo`, jamais appliquée. C'est le mode de vérification : on compare
    ce que Jev voulait à ce qui a servi, sans risquer un mauvais routage.
  - `off` : hook non enregistré.
- Journal JSONL (`decisionsLogPath`, défaut
  `~/.local/share/opencode/tier-router/decisions.jsonl`) : timestamp, session,
  kind, palier décidé, modèle/variant servis, source (`jev|heuristic|sticky`),
  confiance, coût du classifieur, raison du refus éventuel. Aucun contenu de
  prompt, aucune sortie d'outil.
- Commande `/tier-router` : affiche le palier courant, la dépense du jour, et
  `last` (dernière décision). Outil `tier_router` minimal pour forcer un palier
  sur la session courante (`sessionID` + `tier`), utile pour tester.

### 7. Livraison

- Code dans `~/.config/opencode/plugins/tier-router/` (dossier local, sans build),
  déclaré dans `opencode.json` : `{ "package": "./plugins/tier-router", "options": { ... } }`.
- Dépôt git `opencode-tier-router` avec `README.md` (installation, options,
  tableau des paliers, limites), `src/`, `test/`, et ce design.
- Tests : `bun test` (unitaires : composition de palier, politique de coût,
  cache, stickyness, parsing/validation de config, fallback heuristique).
- Vérification finale : session réelle en `shadow` (journal), puis `auto`
  (modèle servi vérifié dans le message assistant), puis budget soft/hard simulé.

## Risques

- Un modèle ajouté à un provider géré (`opencode-go`) pourrait être écrasé par un
  refresh du catalogue. Mitigation : transform réappliqué à chaque reload ; test
  de non-régression au démarrage.
- `experimental.*` peut changer : le hook et `generate.decisions` sont marqués
  expérimentaux. Mitigation : détection au chargement + message clair, pas de
  crash silencieux.
- Jev peut être lent : budget court, fallback heuristique, et jamais de blocage
  de la requête.

## Décisions prises par le builder (à relire)

1. **`shadow` résout `auto`** vers le palier sticky (défaut : le moins cher) et ne
   journalise que la décision calculée. Sinon, toute requête `auto` échouerait en
   shadow.
2. **Budget = plafond machine**, journal de dépense commun avec déduplication par
   `assistantMessageID`, indépendant de la portée de `ctx.storage`.
3. **Table de paliers = défaut livré à 6 crans** (`quick, light, standard, pro,
   strong, max`), `mimo-v2.6-pro` intercalé pour casser la falaise 0.15 → 1.50,
   validée contre le catalogue réel : entrées inconnues écartées avec
   avertissement, refus d'activation sous 2 paliers valides.
4. **Cache : conservateur d'abord.** Tout changement de palier est gardé comme un
   changement de cache jusqu'à la mesure `cacheRead` prévue au plan.
5. **`kind === "generate"`** (titres, appels transitoires) → palier le moins cher,
   comme `compaction`.
6. Un `tier_router` explicite (outil) prime sur la décision de Jev mais **pas** sur
   le plancher budgétaire `hardRatio`.
7. **Garde de capacité** avant tout routage : un palier plus cher n'est pas un
   sur-ensemble (`gemini-4-argon` sort 65k tokens max, `kimi-k3.1-pro` 1M). Si le
   palier ne couvre pas contexte/sortie, on prend le moins cher qui couvre.
8. **`variant: null`** autorisé seulement pour un modèle sans contrôle d'effort
   (`mimo-v2.6-pro`) ; refusé si le modèle expose des `reasoning_options`.

## Open questions

Aucune bloquante.
