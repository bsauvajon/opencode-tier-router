# opencode-tier-router

Plugin OpenCode V2 qui choisit, à chaque requête d'une session `auto`, le couple
**modèle + variant** d'un palier de coût, sur avis de Jev.

- Jev est fourni par le provider `opencode` (`opencode/jev-1.13-free`) : pas de clé
  externe, pas de facturation.
  Attention : le plan OpenCode Go ne couvre que les requêtes vers le provider
  `opencode-go` (message serveur exact : « OpenCode Go covers only requests to the
  OpenCode Go provider »). Les variantes payantes de Jev (`jev-1.13`, `jev-1.14`)
  sont facturées aux crédits OpenCode Models et répondent `402 Insufficient
  balance` sans crédit, même si la console les affiche comme activées — la console
  montre la visibilité catalogue, pas la couverture du plan. `jev-1.13-free`
  répond avec `billing_source: "free"` et un coût de 0.
- Le routage reste **dans le même provider** (`opencode-go` par défaut), via le hook
  natif `experimental.model.resolve` : aucune réécriture HTTP, l'authentification
  et la connexion restent celles d'OpenCode.
- Si Jev est lent, indisponible ou sans crédit, une heuristique locale prend le
  relais. Une panne du classifieur ne bloque jamais la requête.

## Ce que ça ne fait pas

- Pas de routage vers un autre provider : OpenCode refuse un modèle hors du
  provider de la requête.
- Pas de routage par outil ni par sous-agent.
- Pas de gestion de quota temps réel : le budget vient de ce qu'OpenCode rapporte
  (`session.step.ended`), pas d'un appel API.
- Pas de remplacement de `/model` : seules les sessions qui utilisent
  `opencode-go/auto` sont routées.

## Installation

Le code vit dans ce dépôt et est lié depuis la config OpenCode :

```bash
ln -s "$PWD" ~/.config/opencode/plugins/tier-router
```

puis dans `~/.config/opencode/opencode.json` :

```jsonc
{
  "plugins": [
    {
      "package": "./plugins/tier-router",
      "options": { "providers": ["opencode-go"] }
    }
  ]
}
```

Sélectionner ensuite `opencode-go/auto` comme modèle. Le chargement du plugin se
vérifie par `opencode models | grep opencode-go/auto`.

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

La table est validée contre le catalogue réel au chargement : un palier dont le
modèle ou le variant n'existe pas est écarté avec un avertissement (table par
défaut) ou fait échouer le chargement (table explicite). Moins de 2 paliers
utilisables = plugin inactif.

## Options

| option | défaut | rôle |
| --- | --- | --- |
| `providers` | `["opencode-go"]` | Providers où l'alias `auto` est ajouté et les hooks posés. |
| `mode` | `"auto"` | `auto`, `shadow` (journalise sans appliquer), `off`. |
| `tiers` | table ci-dessus | `[{ name, model, variant, usd? }]`, `variant: null` seulement si le modèle n'expose aucun effort ; `usd` (`input`, `output`, `cacheRead`, `cacheWrite`) remplace un prix absent du catalogue. |
| `classifier.model` | `"opencode/jev-1.13-free"` | Modèle de décision. |
| `classifier.timeoutMs` | `900` | Budget total du classifieur. |
| `classifier.minPromptChars` | `12` | En dessous, aucun routage. |
| `classifier.confidenceThreshold` | `0.34` | En dessous, le palier courant est conservé. |
| `kindMinimumTier` | `plan/review → pro`, `debug/implement → standard` | Plancher par nature de tâche. |
| `budget.dailyUsd` / `monthlyUsd` | — | Plafonds machine (tous projets, toutes sessions). |
| `budget.softRatio` / `hardRatio` | `0.7` / `0.9` | Au-delà du soft, on ne monte plus ; au-delà du hard, plancher au palier le moins cher. |
| `cache.minTokens` | `20000` | En dessous, on ignore la garde de cache. |
| `cache.minTierDelta` | `1` | Écart minimal pour accepter un changement malgré un cache chaud. |
| `cache.maxPenaltyUsd` | `0.05` | Économie minimale exigée pour changer malgré un cache chaud. |
| `downgradeDelta` | `1` | Descente minimale acceptée, et seulement au tour utilisateur suivant. |
| `fallbackTier` | `"quick"` | Palier servi tant qu'aucune décision n'a été prise. |
| `decisionsLogPath` | `~/.local/share/opencode/tier-router/decisions.jsonl` | Journal des décisions (métadonnées seules). |
| `ledgerPath` | `~/.local/share/opencode/tier-router/spend.jsonl` | Journal de dépense. |

## Décision

1. Raccourcis sans appel Jev : prompt < `minPromptChars`, commande slash, acquittement.
2. Jev note la demande sur quatre axes (nature de tâche, complexité, besoin de
   raisonnement profond, palier mérité) et renvoie une confiance.
3. Composition : plancher `kindMinimumTier`, puis garde de capacité (contexte et
   sortie max du modèle), puis budget, puis stickiness, puis cache.
4. Montée immédiate ; descente seulement au tour utilisateur suivant, d'au moins
   `downgradeDelta` paliers.
5. `compaction`, `title` et `generate` partent toujours au palier le moins cher.

## Journal

Une ligne JSON par décision, sans contenu de prompt ni sortie d'outil :

```json
{"at":"2026-11-29T13:24:31.703Z","sessionID":"ses_…","kind":"primary","source":"jev","tier":"pro","model":"qwen4-max","variant":"high","spendTodayUsd":0.0123,"confidence":0.41,"classifier":"jev"}
```

`source` vaut `jev`, `jev-held`, `sticky`, `tiny`, `cheap`, `capacity`, `budget`,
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

- modèle du pas lu sur `session.step.started`, donc **toutes** les sessions
  comptent, y compris celles qui n'utilisent pas `auto` ;
- tokens `input`, `output`, `reasoning`, `cache.read`, `cache.write` × prix
  models.dev du modèle servi, le raisonnement étant facturé au prix de sortie ;
- le coût rapporté par OpenCode n'est utilisé que s'il est non nul.

Pour l'estimation du prochain appel (garde budgétaire), la part déjà en cache est
facturée au prix `cacheRead`, pas au prix d'entrée : une session chaude de 660k
tokens ne coûte pas 2,64 $ mais quelques centimes, et le routeur ne descend donc
pas de palier sans raison.

Conséquence : le budget reste une **estimation**, pas une facture.

## Limites connues

- `experimental.model.resolve` et `experimental.generate.decisions` sont marqués
  expérimentaux : une évolution d'OpenCode peut les casser. Le plugin journalise
  l'erreur et laisse la requête partir sur le palier courant.
- L'alias `auto` est ré-ajouté à chaque rechargement des transforms ; un refresh
  du catalogue géré peut le faire disparaître quelques secondes.
- Un appel Jev par étape (jusqu'à 4 par tour). Pas encore de cache par tour.
- Le journal de dépense est append-only : il n'est jamais purgé.

## Développement

```bash
bun install
bun test
bunx tsc --noEmit
```
