# Design — Cascade avec quality gate Jev (`opencode-tier-router`)

Date: 2026-11-29
Status: in progress
Requested by: Brice
Faisabilité : `docs/faisabilite-cascade.md` §10 — phase 0 GO (HTTP confirmé, remplacement de réponse validé, escalade réelle 200, Jev juge 97 % / 0 faux acceptés au seuil 0.5, p95 310 ms, coût 0).

## Problem

Le routeur v1 choisit un palier *a priori* (avant exécution) sur avis de Jev. Il ne
juge jamais la **sortie réelle** : un draft insuffisant produit par un palier bas est
servi tel quel, sans escalade. C'est l'écart fondamental avec le pattern *Cascade* de
GitHub HydraFusion/Copilot Fusion, où une gate de qualité n'escalade vers un modèle
fort que si le draft échoue — ce qui produit l'essentiel de l'économie (−67 % annoncé).

## Solution

Après livraison, pour les sessions `auto`, le plugin laisse le palier draft produire
sa réponse, **juge cette réponse avec Jev** (coût 0), et ne rejoue la requête vers un
palier fort que si le jugement est insuffisant. Le tout est transparent : même
provider, même auth, la session ne voit qu'une réponse finale. Un mode `shadow`
journalise les décisions de gate sans les appliquer, pour mesurer avant d'activer.

Périmètre MVP : **étapes à texte final** (réponses sans tool calls) — le périmètre
validé par la calibration. Les étapes intermédiaires à tool calls ne sont pas gatées.

## Scope

- Nouveau module `src/cascade.ts` + hook `http.response` (scopé provider, `kind=primary`).
- Gate Jev via `ctx.experimental.generate.decisions` : prédicat `sufficient`, seuil sur
  `probability` (défaut 0.5). Input : tâche (dernier prompt utilisateur) + **draft complet**.
- Escalade : fetch plugin-side réutilisant `event.request` (auth native), swap
  `body.model` + `body.reasoning_effort` vers `cascade.targetTier` (défaut `pro`),
  suppression `content-length`, remplacement de `event.response`.
- Garde de capacité sur la cible (contexte / sortie max).
- Comptabilité double passe : tokens du draft caché enregistrés au ledger, prix du pas
  corrigé vers le modèle réellement servi.
- Modes `cascade.mode : off | shadow | auto` (défaut `off`).
- Journal `decisions.jsonl` étendu (métadonnées seules) + clés de config validées.
- Tests unitaires `bun test` + smoke `--standalone`.

## Out of scope

- Gate « approche » (première étape du tour, avec tool calls) : non calibré → phase
  ultérieure, après calibration complémentaire.
- Gate sur étapes intermédiaires à tool calls, gate par outil / sous-agent.
- Pattern *Critique* (revue cross-famille + révision) : autre étude.
- Routage cross-provider (toujours impossible via resolve).
- Progression UX live pendant le buffering (phase 2) ; page GUI cascade (phase 2).
- Annulation/interruption fine de l'escalade (phase 2) ; MVP borne le risque par un
  timeout de fetch.
- Remplacement de `/model` : les sessions hors alias `auto` ne sont pas gatées.

## Anti-goals

- Bloquer/faire échouer une requête à cause de la gate ou de l'escalade → **fail-open**
  (timeout/erreur gate → draft servi ; erreur fetch escalade → draft servi).
- Écrire du contenu de draft/prompt dans le journal (métadonnées seules).
- Gaté une session qui n'utilise pas `auto` (choix explicite souverain).
- Escalader quand le palier draft est déjà ≥ cible (rien à gagner).

## Constraints

- OpenCode V2 / `@opencode/plugin` 2.4.2, plugin Promise.
- opencode-go primary = HTTP `/inference/go/openai/v1/chat/completions` (SSE,
  `stream_options.include_usage:true`, usage + bloc `opencode` dans le dernier chunk).
- Variant encodé = `reasoning_effort` top-level ; `default`/`null` → champ absent.
- `event.request` relisible à la réponse (`clone().text()`), auth `authorization` présente.
- Le prédicat `decisions` renvoie `probability` (PAS `choice`) → seuiller.
- Aucune dépendance runtime hors `@opencode/plugin`. Aucun secret dans la config.

## Design

### 1. Éligibilité

Hook `http.response`, scopé `{ providerID }`, actif seulement si :
- `cascade.mode != off` ;
- `event.kind === "primary"` ;
- session routée `auto` (le routeur a résolu ce pas) ;
- index du palier draft < index de `targetTier` (sinon rien à escalader) ;
- réponse **texte final** : parsing du SSE bufferisé → aucun `tool_calls` dans les
  `choices` et `finish_reason == "stop"` (ou `finish_reason` absente avec contenu
  textuel non vide). `finish_reason=="length"` n'est pas gatée (réponse tronquée).
  Si tool calls → pas de gate, réponse rendue intacte.

La réponse est clonée puis bufferisée (`clone().text()`) ; l'originale n'est pas
disturbée en mode shadow/off.

### 2. Gate

`decisions(model jev, input=[{text: TASK}, {text: DRAFT complet}], questions=[predicate sufficient])`.
- `TASK` = dernier prompt utilisateur (texte). `DRAFT` = texte assistant complet du SSE.
- `p = answers.sufficient.probability` ; `accepté = p >= cascade.gateThreshold` (0.5).
- `cascade.gateTimeoutMs` (défaut 1500) ; timeout/erreur/input trop grand → **fail-open**
  (accepté, journal `source: "cascade-gate-error"`).
- Le coût Jev (si non nul) est enregistré au ledger comme le classifieur existant.

### 3. Escalade (mode auto, rejet)

- Cible = `cascade.targetTier` (défaut `pro`). Garde de capacité : si la cible ne couvre
  pas contexte/sortie, prendre le palier couvrant d'index > draft le moins cher ; sinon
  accepter le draft (journal `capacity`).
- `const b = JSON.parse(await event.request.clone().text())` ;
  `b.model = cible.model` ; `b.reasoning_effort = cible.variant` (ou delete si null) ;
  `headers = new Headers(event.request.headers)` ; `headers.delete("content-length")`.
- `fetch(event.request.url, { method:"POST", headers, body: JSON.stringify(b), signal })`
  avec `AbortController` + timeout (`cascade.fetchTimeoutMs`, défaut 30000).
- `event.response = new Response(strongText, { status, headers })`.
- Erreur fetch / non-200 → fail-open : rendre la réponse draft bufferisée, journal.

### 4. Comptabilité

- **Passe (draft accepté)** : OpenCode compte le draft nativement ; rien à corriger.
- **Escalade** : OpenCode compte la réponse forte rendue, mais `session.step.started`
  a annoncé le modèle draft. La cascade est le **seul propriétaire** de la
  comptabilité sur ce chemin : elle enregistre le coût du draft (passe cachée) et
  le coût de la passe forte au prix de la cible, puis marque le message `consumed`
  pour que le handler `session.step.ended` d'`index.ts` saute son propre
  `ledger.record` (il continue de mettre à jour `lastStep`). `servedOverride`
  n'est donc pas utilisé.
- Journal cascade : `draftTier/draftModel`, `gateProbability`, `gateThreshold`,
  `accepted`, `escalated`, `targetTier/targetModel`, `draftTokens`, `strongTokens`,
  `gateMs`, `fetchMs`, `source`. Aucun contenu.

### 5. Modes

- `off` : hook inactif (early return), aucun appel gate.
- `shadow` : gate exécutée, journal `wouldEscalate` + probabilité, **réponse draft
  rendue** (pas de fetch escalade). Mesure P(échec) réel sans risque qualité.
- `auto` : gate + escalade appliquée.

### 6. Config

Nouveau bloc `cascade` dans `config.json` (validé comme le reste) :
```jsonc
"cascade": {
  "mode": "off",            // off | shadow | auto
  "targetTier": "pro",      // doit exister dans tiers
  "gateThreshold": 0.5,     // 0..1
  "gateTimeoutMs": 1500,
  "fetchTimeoutMs": 30000
}
```
`targetTier` absent du catalogue → cascade inactive + avertissement journal (comme la
validation des paliers). RPC `status` étendu avec l'état cascade ; GUI en phase 2.

## Acceptance criteria

- [x] `mode=off` → aucun appel gate, réponse intacte, aucune entrée cascade au journal.
- [x] `mode=shadow`, étape texte final éligible → gate exécutée, journal `wouldEscalate`
      + probabilité, modèle servi = draft (aucun fetch escalade).
- [x] `mode=auto`, `p >= seuil` → draft servi, journal `accepted=true`, pas d'escalade.
- [x] `mode=auto`, `p < seuil` → fetch escalade vers `targetTier`, `event.response`
      remplacé, modèle du stream = cible, journal `escalated=true` + tokens des 2 passes.
- [x] Réponse draft avec tool calls → non gatée, rendue intacte, aucun appel Jev.
- [x] Timeout/erreur gate → fail-open : draft servi, journal `cascade-gate-error`.
- [x] Erreur fetch escalade / non-200 → fail-open : draft servi, journal.
- [x] `targetTier` hors catalogue → cascade inactive, avertissement journal clair.
- [x] Escalade → ledger enregistre les tokens du draft ; prix du pas corrigé vers cible.
- [x] Garde capacité : cible ne couvre pas → pas d'escalade vers elle (couvrante ou draft).
- [x] Journal sans contenu de draft/prompt (métadonnées seules).
- [x] Palier draft déjà ≥ cible → pas de gate.
- [x] `bun test` vert (nouveaux tests cascade) ; `bunx tsc --noEmit` propre.

## Phases

### Phase 1 — MVP cascade (shadow + auto)
- Work : `src/cascade.ts` (parsing SSE, éligibilité, gate, escalade, comptabilité),
  hook `http.response` dans `index.ts`, bloc config `cascade` + validation, journal
  étendu, corrélation par messageID, tests unitaires, smoke standalone.
- **Data model impact**: none (pas de DB ; schéma de config + journaux JSONL étendus).
- **DoD**: `bun test` vert incluant tests cascade (parsing SSE tool-calls/usage, seuil
  gate, réécriture requête escalade model/variant/content-length, fail-open, modes,
  garde capacité, comptabilité) ; `bunx tsc --noEmit` propre ; smoke `--standalone` :
  shadow journalise sans changer le modèle servi ; auto escalade un draft rejeté
  (modèle servi = cible vérifié dans le stream + journal) et sert le draft si accepté.

### Phase 2 — Durcissement & UX
- Work : annulation/abort sur interruption utilisateur (AbortController par session +
  event.subscribe), page GUI cascade (mode, cible, seuil, timeouts) + rebuild bundle,
  seuil ajustable par `kind`, calibration complémentaire sur étapes à tool calls
  (pour extension éventuelle du périmètre), harnais d'éval qualité routé vs fort fixe.
- **Data model impact**: none (config + GUI ; journaux inchangés).
- **DoD**: la page GUI affiche/enregistre les réglages cascade (bundle rebuild,
  `bun test` garde dist) ; une interruption pendant l'escalade abort le fetch (test) ;
  rapport de calibration approche produit ; `bun test` + `tsc` verts.

## Data model impact (summary)

None. Pas de base de données. Le schéma de `config.json` gagne un bloc `cascade` ;
`decisions.jsonl` gagne des entrées `source:"cascade*"` ; `spend.jsonl` gagne les
passes draft cachées. Aucune migration.

## Open questions

Aucune bloquante. (Les 3 forks — périmètre, politique données, cible — sont tranchés.)

## Decisions (à relire, renversables)

1. **Périmètre MVP = texte final** (validé calibration) ; approche/tool-calls reportés.
2. **Draft complet envoyé à Jev** (choix utilisateur) ; journal métadonnées seules ;
   erreur input-trop-grand → fail-open. Données restent chez opencode-go (coût 0).
3. **Cible = `cascade.targetTier`, défaut `pro`**, garde de capacité ; pas de +1 ni de
   réutilisation du classifieur a priori.
4. **Seuil gate 0.5** (0 faux acceptés mesuré) ; `gateTimeoutMs` 1500, `fetchTimeoutMs`
   30000 (bornent le risque orphan en MVP ; annulation fine en phase 2).
5. **`cascade.mode` défaut `off`** ; `shadow` = banc de mesure recommandé avant `auto`.
6. **Cascade uniquement sur sessions `auto`** et draft < cible ; choix explicite souverain.
7. **Fail-open partout** : gate/escalade ne bloquent jamais la requête.
8. **Comptabilité** : ledger plugin pour la passe draft cachée + le handler `step.ended` saute
   son propre `ledger.record` pour les messages `consumed` par la cascade (le prix de la
   passe forte est déjà corrigé au moment du rendu) ; budget guard a priori inchangé
   (sélection draft), la dépense réelle double passe est comptée après coup.
9. **Extension du plugin tier-router existant** (même dépôt, config/ledger/journal
   partagés), pas un plugin séparé.
