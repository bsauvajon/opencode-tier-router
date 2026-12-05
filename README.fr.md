# opencode-tier-router

[English](README.md) | Français

Plugin OpenCode V2 qui choisit, à chaque requête d'une session `auto`, le couple
**modèle + variant** d'un palier de coût, sur avis de Jev.

- Jev est fourni par le plan OpenCode Go : `opencode-go/jev-1.14`, réponse
  `billing_source: "go-plus"`, coût 0. Pas de clé externe.
  Les modèles de décision n'apparaissent ni dans `opencode models` ni dans le
  sélecteur de chat (type `decision`), mais `https://opencode.ai/inference/go/v1/models`
  les liste bien. Ne pas viser `opencode/jev-1.14` (provider Zen) : cette route est
  facturée aux crédits OpenCode Models et répond `402` sans crédit.
- Le routage reste **dans le même provider** (`opencode-go` par défaut), via le hook
  natif `experimental.model.resolve` : aucune réécriture HTTP, l'authentification
  et la connexion restent celles d'OpenCode.
- Si Jev est lent, indisponible ou sans crédit, une heuristique locale prend le
  relais. Une panne du classifieur ne bloque jamais la requête.

## Ce que ça ne fait pas

- Pas de routage vers un autre provider : OpenCode refuse un modèle hors du
  provider de la requête.
- Pas de routage par outil ni par sous-agent.
- Pas de remplacement du modèle de titre/compaction choisi par OpenCode : le
  routeur ne réécrit que les requêtes déjà sur `auto`. Choisir le modèle de
  l'agent caché `title` via `agents.title.model` dans `opencode.json`.
- Pas de gestion de quota temps réel : le budget est une estimation dérivée des
  tokens rapportés par OpenCode (`session.step.started` / `session.step.ended`),
  pas d'un appel API.
- Pas de remplacement de `/model` : seules les sessions qui utilisent
  `opencode-go/auto` sont routées.

## Installation

### Depuis une release

Télécharger `opencode-tier-router-vX.Y.Z.tar.gz` depuis les releases du dépôt, puis :

```bash
(
  target=~/.config/opencode/plugins/tier-router
  if [ -L "$target" ]; then
    echo "$target is a development symlink; remove only the symlink, then re-run" >&2
    exit 1
  fi
  mkdir -p "$target" &&
  tar -xzf opencode-tier-router-vX.Y.Z.tar.gz -C "$target" --strip-components=1 &&
  cd "$target" && bun install --frozen-lockfile
)
```

Si l'installation actuelle est le symlink de développement, le supprimer
d'abord avec `rm ~/.config/opencode/plugins/tier-router` ; cela ne supprime
que le lien, pas le dépôt pointé.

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

Sélectionner ensuite `opencode-go/auto` comme modèle. Le chargement du plugin se
vérifie par `opencode models | grep opencode-go/auto`.

### « Model auto isn't included in OpenCode Go »

`auto` est un alias local au plugin, pas un modèle du plan Go : OpenCode Go ne
peut pas le servir. Ce 400 signifie qu'une requête a atteint la passerelle avant
que le hook `experimental.model.resolve` ne l'ait réécrite. La présence de
l'alias dans `opencode models` prouve seulement que la transform de modèles a
tourné, pas que le routage est actif. Vérifier que :

- le plugin est chargé et sa configuration valide (`mode` vaut `auto` ou `shadow`,
  pas `off`) ;
- l'identité de palier enregistrée pour la session existe encore dans `tiers` (un
  modèle retiré est refusé, pas remplacé silencieusement) ;
- la session n'est pas bloquée par une transition `applying` ambiguë.

Le journal de décisions et `/tier-router` indiquent le dernier état ; recharger ou
redémarrer OpenCode après correction de la configuration.

## Cascade qualité (expérimental)

Pour les sessions `auto`, une seconde passe optionnelle juge le **draft réel**
avec Jev et ne rejoue la requête vers un palier supérieur que si le draft échoue.
La gate est un prédicat `sufficient` seuillé sur `probability` (0.5 par défaut),
sans coût sur le plan Go, et ne s'applique qu'aux étapes à texte final (sans tool
calls). Tous les chemins d'erreur sont fail-open : le draft est servi tel quel.
Commencer par `shadow` pour mesurer sans escalader :

```jsonc
"cascade": {
  "mode": "off",            // off | shadow | auto
  "targetTier": "pro",      // doit exister dans tiers
  "gateThreshold": 0.5,
  "gateTimeoutMs": 1500,
  "fetchTimeoutMs": 30000
}
```

Voir `docs/faisabilite-cascade.md` et la spec sous `docs/superpowers/specs/`
pour la précision mesurée et les limites.

## Configuration

Une seule source de réglages : `~/.local/share/opencode/tier-router/config.json`.
Elle est créée aux défauts au premier démarrage. Rien n'est lu depuis
`opencode.json` ; si des options y étaient présentes à ce premier démarrage,
elles sont copiées une fois dans le fichier et un bandeau dans l'écran demande de
les retirer.

Tout se règle depuis **Réglages → Tier Router** dans OpenCode Desktop. La page
n'existe pas dans l'app web autonome (`opencode serve` dans un navigateur) : le
client web ne récupère jamais les bundles GUI des plugins, donc aucune page de
réglages de plugin ne peut y apparaître (demande amont :
anomalyco/opencode#60976). Le RPC, lui, fonctionne dans le navigateur : depuis le
web, configure par le fichier ou demande-le à l'agent via l'outil `tier_router`.

Dans Desktop, l'écran couvre le mode de routage, le réglage de retour, le budget,
la table des paliers complète (modèle, variant, surcharge `usd` optionnelle), le
classifieur, les réglages de cache/descente et les planchers par nature de tâche.
Les enregistrements sont validés contre le catalogue réel, écrits atomiquement et
appliqués à toutes les instances en cours sans redémarrage.

Une configuration invalide au démarrage bloque le routage et signale l'erreur.
Après chargement d'une configuration valide, un rechargement invalide conserve la
dernière configuration valide et signale l'erreur. L'écran indique les paliers
qui échouent à la validation du catalogue.

Après toute modification sous `src/gui/`, reconstruire le bundle et recharger :

```bash
bun run build && opencode reload
```

`dist/gui-experimental.cjs` est committé car un plugin local symlinké n'a pas
d'étape de build ; `bun test` compare son contenu à une reconstruction en mémoire.

## Paliers par défaut

| palier | modèle | variant | $/M in → out | cache read | ctx / out |
| --- | --- | --- | --- | --- | --- |
| `quick` | glm-5.3-flash | `low` | 0.15 → 0.50 | 0.03 | 1M / 131k |
| `light` | deepseek-v4.1-flash | `low` | 0.15 → 0.60 | 0.003 | 1M / 384k |
| `standard` | mimo-v2.6-pro | — | 0.435 → 0.87 | 0.0036 | 1M / 131k |
| `pro` | qwen4-max | `high` | 1.50 → 4.50 | 0.075 | 1M / 262k |
| `strong` | kimi-k3.1-pro | `high` | 2 → 10 | 0.20 | 1M / 1M |
| `max` | gemini-4-argon | `high` | 4 → 20 | 0.20 | 1M / 65k |

`quick` et `light` sont au même prix mais spécialisés : glm pour le multimodal et
les sorties longues, deepseek pour le texte courant à cache 10× moins cher.
`standard` (mimo) casse la falaise 0.15 → 1.50 entre deepseek et qwen. `max` n'est
pas un sur-ensemble : gemini sort au plus 65k tokens, kimi 1M.

L'écran vérifie les modifications de paliers contre le catalogue réel avant
enregistrement. Avec moins de 2 paliers utilisables, le routage multi-palier est
inactif. Si le modèle source est disponible, une nouvelle session peut l'utiliser
en repli ; un palier précédent manquant n'est pas remplacé silencieusement.

## Options

| clé | défaut | rôle |
| --- | --- | --- |
| `providers` | `["opencode-go"]` | Providers où l'alias `auto` est ajouté et les hooks posés. Lecture seule dans l'écran : un changement exige un redémarrage. |
| `mode` | `"auto"` | `auto`, `shadow` (journalise sans appliquer), `off`. |
| `feedback` | `"information"` | `information` ou `confirmation`, indépendamment de `mode`. |
| `tiers` | table ci-dessus | `[{ name, model, variant, usd? }]`, `variant: null` seulement si le modèle n'expose aucun effort ; `usd` (`input`, `output`, `cacheRead`, `cacheWrite`) remplace un prix absent du catalogue. |
| `classifier.model` | `"opencode-go/jev-1.14"` | Modèle de décision (repli `opencode-go/jev-1.13`). |
| `classifier.timeoutMs` | `900` | Budget total du classifieur. |
| `classifier.minPromptChars` | `12` | En dessous, aucun routage. |
| `classifier.confidenceThreshold` | `0.34` | En dessous, le palier courant est conservé. |
| `kindMinimumTier` | `plan/review → pro`, `debug/implement → standard` | Plancher par nature de tâche. |
| `budget.dailyUsd` / `monthlyUsd` | — | Plafonds machine (tous projets, toutes sessions). |
| `budget.softRatio` / `hardRatio` | `0.7` / `0.9` | Les seuils budgétaires influencent le palier proposé ; la confirmation peut conserver le palier courant. |
| `cache.minTokens` | `20000` | En dessous, on ignore la garde de cache. |
| `cache.minTierDelta` | `1` | Écart minimal pour accepter un changement malgré un cache chaud. |
| `cache.maxPenaltyUsd` | `0.05` | Économie minimale exigée pour changer malgré un cache chaud. |
| `downgradeDelta` | `1` | Descente minimale acceptée, et seulement au tour utilisateur suivant. |
| `fallbackTier` | `"quick"` | Palier servi tant qu'aucune décision n'a été prise. |
| — | `~/.local/share/opencode/tier-router/decisions.jsonl` | Journal des décisions (métadonnées seules), fixe. |
| — | `~/.local/share/opencode/tier-router/spend.jsonl` | Journal de dépense, fixe. |

## Décision

1. Raccourcis sans appel Jev : prompt < `minPromptChars`, commande slash, acquittement.
2. Jev note la demande sur quatre axes (nature de tâche, complexité, besoin de
   raisonnement profond, palier mérité) et renvoie une confiance.
3. Composition : plancher `kindMinimumTier`, puis garde de capacité (contexte et
   sortie max du modèle), puis budget, puis stickiness, puis cache.
4. Montée proposée immédiatement ; descente seulement au tour utilisateur suivant,
   d'au moins `downgradeDelta` paliers. La confirmation, si activée, précède un
   changement.
5. En mode information, `compaction`, `title` et `generate` utilisent le palier
   le moins cher. En mode confirmation, ils utilisent le palier courant sans
   question ni changement supplémentaire, ce qui peut coûter plus cher.

## Retour de routage et confirmation

Le réglage global `feedback` vaut `"information"` par défaut, y compris pour les
anciennes configurations sans cette clé. Choisir `"confirmation"` dans le fichier
de configuration ou les réglages Desktop demande un accord avant les changements.
Ce réglage est indépendant de `mode` : `auto` applique les choix de routage, sous
réserve de confirmation si elle est activée ; `shadow` annonce les simulations
sans les appliquer ni les confirmer ; `off` ne route pas et ne demande pas de
confirmation.

Desktop et terminal affichent des toasts propres à la session pour la première
sélection et les changements, avec palier, modèle, variant et raison disponible.
Ils indiquent ce que **Tier Router a sélectionné** dans son hook de résolution :
cela ne prouve ni l'exécution ni le modèle final après d'autres hooks ou plugins.
`session.step.started` indique, lui, le modèle observé pour la comptabilité de
l'étape ; il ne confirme pas la sélection du routeur. Une simulation shadow
inchangée n'est pas annoncée plusieurs fois. L'app web autonome ne reçoit
ni toast informatif ni résumé conversationnel automatique. En mode confirmation,
le formulaire natif reste disponible dans les clients OpenCode qui prennent en
charge les formulaires, y compris le web.

En mode confirmation, tout changement proposé de palier, modèle ou variant
demande un accord, y compris le premier choix s'il diffère du palier de repli et
les changements demandés avec `tier_router`. L'outil enregistre une demande de
forçage ; il n'applique pas immédiatement un modèle. Le formulaire natif est
indépendant de l'auto-approbation des permissions. Accepter applique la
proposition ; refuser ou fermer conserve le palier courant. Si aucune réponse
n'est traitée pendant 60 secondes après confirmation de création par le serveur,
la proposition est acceptée automatiquement. La première décision **traitée**
gagne : un refus cliqué avant la fin peut arriver trop tard. Le nettoyage ciblé
du formulaire après interruption, expiration ou erreur est effectué au mieux ;
une panne peut laisser le formulaire affiché.

Une erreur de création, de vérification d'hôte ou de communication conserve le
palier courant et signale une erreur ; elle ne vaut pas expiration. Stop avant
application invalide la proposition et empêche une réponse ou échéance tardive
de l'appliquer. Refuser une descente liée au budget peut dépasser le budget
estimé, y compris sa limite haute. Refuser une montée liée à la capacité conserve
le modèle courant : la requête peut échouer s'il ne peut pas traiter le contexte.

La confirmation utilise le service OpenCode partagé après vérification qu'il
héberge le plugin. En `--standalone` standard, l'adresse et l'authentification du
serveur privé ne sont pas fournies au plugin : la confirmation est indisponible et
le palier courant est conservé. Un hôte SDK embarqué sans HTTP nécessite aussi
une intégration explicite de l'application, non fournie par ce plugin.

## Journal

Des lignes JSON de métadonnées distinguent propositions, décisions et sélections.
Un `proposalID` relie une proposition à sa décision, dont `outcome` indique
acceptation, refus ou erreur ; une acceptation indique sa provenance `reply`,
`timeout` ou `automatic`. Une sélection n'est journalisée qu'après réussite de
son checkpoint durable. Les entrées ne contiennent ni prompt, ni sortie d'outil,
ni secret :

```json
{"at":"2026-11-29T13:24:31.703Z","sessionID":"ses_…","kind":"primary","source":"jev","phase":"selected","proposalID":"…","tier":"pro","model":"qwen4-max","variant":"high","spendTodayUsd":0.0123,"confidence":0.41,"classifier":"jev"}
```

`source` vaut `jev`, `jev-held`, `heuristic`, `sticky`, `tiny`, `cheap`, `capacity`, `budget`,
`cache`, `forced` ou `fallback`.

## Mesure du cache

Trois requêtes sur une session chaude, `glm-5.3-flash`, via `opencode run` :

| requête | modèle#variant | input | cache read |
| --- | --- | --- | --- |
| 1 | glm-5.3-flash#low | 2011 | 12912 |
| 2 | glm-5.3-flash#low | 326 | 14912 |
| 3 | glm-5.3-flash#max | 14663 | 768 |

Conclusion : **le changement de variant invalide le cache** sur opencode-go. La
garde de cache s'applique donc à tout changement de palier, variant compris.

## Coût

OpenCode Go rapporte `cost: 0` pour ses modèles (abonnement, pas de facturation à
la requête). Le plugin estime donc le coût de chaque pas :

- modèle observé sur `session.step.started` utilisé pour la comptabilité, donc
  **toutes** les sessions comptent, y compris celles qui n'utilisent pas `auto` ;
  cela ne prouve pas la sélection antérieure du routeur ;
- tokens `input`, `output`, `reasoning`, `cache.read`, `cache.write` × prix
  models.dev du modèle servi, le raisonnement étant facturé au prix de sortie ;
- le coût rapporté par OpenCode n'est utilisé que s'il est non nul.

Pour l'estimation du prochain appel (garde budgétaire), la part déjà en cache est
facturée au prix `cacheRead`, pas au prix d'entrée : une session chaude de 660k
tokens ne coûte pas 2,64 $ mais quelques centimes, et le routeur ne descend donc
pas de palier sans raison.

Conséquence : le budget reste une **estimation**, pas une facture.

## Limites connues

- Les cibles refusées ne sont pas reproposées au même tour pour la même
  configuration et la même origine, même après refus d'une autre cible ou après
  redémarrage. Un nouveau tour ou une configuration modifiée efface ces refus.
  Une interruption ou un crash entre le checkpoint
  durable `applying` et le checkpoint final de sélection peut laisser un état
  `applying` ambigu qui bloque les transitions suivantes. Aucune réparation
  automatique n'est fournie. À la reprise, un état durable `selected` valide fait
  autorité ; il ne prouve toujours pas l'exécution. Si l'état `applying` ambigu
  contient un identifiant de formulaire, la reprise tente son annulation ciblée au
  mieux, sans effacer l'état ni débloquer la transition. Pendant le blocage, les
  tours de prompt ne modifient pas cet état et les demandes de forçage sont refusées.
- Une erreur après mutation du modèle par le routeur est signalée comme une
  sélection ambiguë, sans prétendre que le palier précédent a été conservé. Un
  checkpoint durable `selected` valide fait autorité à la reprise, même si son
  écriture a signalé une erreur et que la restauration d'`applying` a aussi échoué.
- Si l'identité sélectionnée d'une session manque dans la configuration courante,
  le routeur ne lui substitue pas un autre palier et n'efface pas l'identité
  enregistrée. Il journalise une seule fois le diagnostic de métadonnées
  `identity_missing` tant que la situation persiste ; après chargement de la
  session, `/tier-router` indique que l'identité est indisponible au lieu
  d'affirmer qu'aucune requête n'a été routée. Avant chargement de la session, la
  commande indique seulement que le statut de routage est indisponible.
- L'écran de réglages utilise l'API GUI expérimentale (`./gui-experimental`) : un renommage peut casser la page jusqu'à mise à jour du plugin.
- `experimental.model.resolve` et `experimental.generate.decisions` sont marqués
  expérimentaux : une évolution d'OpenCode peut casser l'intégration.
- L'alias `auto` est ré-ajouté à chaque rechargement des transforms ; un refresh
  du catalogue géré peut le faire disparaître quelques secondes.
- Un appel Jev par étape (jusqu'à 4 par tour). Pas encore de cache par tour.
- Le journal de dépense est append-only : il n'est jamais purgé.
- La réception interactive sur OpenCode 2.4.2 n'a pas été effectuée pour Desktop,
  terminal, web ou standalone. L'OpenCode 2.4.5 disponible localement ne remplace
  pas cette validation.

## Développement

```bash
bun install
bun test
bunx tsc --noEmit
```
