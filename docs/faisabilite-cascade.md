# Étude de faisabilité — Cascade avec quality gate Jev

> Statut : **phase 0 exécutée — GO sur les 3 expériences + escalade réelle** (§10).
> SDK vérifié : `@opencode/plugin` 2.4.2. Banc d'essai : `/tmp/opencode/cascade-phase0/`
> (serveur privé `--standalone`, isolé de la session courante).
> Objectif : reproduire le pattern *Cascade* de GitHub HydraFusion/Copilot Fusion —
> un palier bon marché draft, une gate de qualité juge la **sortie réelle**, escalade
> vers un palier fort seulement si le draft échoue.

## 1. Verdict

**Faisable et validé empiriquement.** L'interception HTTP native permet le chemin
complet draft → gate Jev → escalade, sans réécriture d'authentification ni provider
custom. Les trois conditions de la phase 0 sont levées (§10) :

1. ✅ opencode-go parle HTTP (`/inference/go/openai/v1/chat/completions`), pas WebSocket.
2. ✅ Le remplacement de `event.response` est accepté bout-en-bout (écho **et** escalade réelle).
3. ✅ Jev juge une sortie : **97 % de précision, 0 faux acceptés / 20** au seuil 0.5, p95 310 ms, coût 0.

## 2. Preuves API (SDK 2.4.2, `dist/promise/session.d.ts`)

| Fait | Conséquence |
| --- | --- |
| `SessionHttpResponse` porte `request: Request` (readonly) **et** `response: Response` (mutable) | Au moment de la réponse, on a la requête originale (URL, headers auth, body) ET la réponse draft. L'escalade = un fetch plugin-side qui rejoue la requête en changeant le modèle. Pas besoin de capturer la requête en amont. |
| `SessionHttpRequest.request` est un `Request` Web standard, mutable | Clonable (`request.clone()`), body one-shot → cloner avant lecture. |
| Hooks async (`Promise<void> \| void`), exécutés avant consommation du stream | On peut bufferiser le draft, appeler Jev, fetcher le fort, puis rendre la réponse finale. |
| `context` (boucle agent) n'a **pas** de champ `result` ; seuls `compaction` et `title` en ont un | Impossible de court-circuiter la boucle agent pour fournir une réponse toute faite. L'interception HTTP est le seul point d'entrée transparent. |
| `retry` : `model` readonly | L'escalade ne peut pas passer par le mécanisme de retry natif. |
| `experimental.model.resolve` : échange de modèle intra-provider, avant construction | Conservé pour le choix du palier draft (routeur actuel). |
| Hooks WS séparés (`experimental.ws.*`), les hooks HTTP ne voient pas le trafic WS | Risque protocole : à vérifier pour opencode-go. Indice favorable : l'API catalogue est `https://opencode.ai/inference/go/v1/models` (REST OpenAI-compatible). |
| `ctx.experimental.generate.decisions` : input `text/json/file` + questions `choice/score/predicate` libres | La gate Jev s'exprime nativement : prédicat « ce draft résout-il la tâche ? » + score + confiance. Déjà intégré (`src/jev.ts`), coût 0 plan Go (`billing_source: go-plus`). |
| `ctx.experimental.generate.text` : génération sans session, sans outils | Juge de repli possible, ou draft pour tâches textuelles autonomes. |

## 3. Options d'intégration comparées

| Option | Mécanisme | Verdict |
| --- | --- | --- |
| **A. Hooks HTTP** (`http.response`) | Le draft part nativement (auth, retry, comptabilité OpenCode). Le plugin bufferise la réponse, gate via Jev, et si échec rejoue la requête vers le palier fort et remplace `event.response`. | **Recommandée.** Transparente, un seul fetch plugin-side (l'escalade), réutilise l'auth native. |
| B. Sessions enfants | `session.create`/`fork` + `prompt` + `wait`, gate, puis `synthetic` dans la session principale. | Rejetée pour le mode auto : le hook `prompt` ne peut pas annuler l'admission → la boucle principale tourne quand même (double travail) ; pas de merge de fork ; l'historique est pollué. Adaptée à une commande `/cascade` explicite, pas au routage transparent. |
| C. Outil `cascade` | Un tool registrado fait draft→gate→escalade via `generate.text`, l'agent l'appelle. | Partielle : `generate.text` n'a pas d'outils → seulement les tâches textuelles autonomes (explain, plan, review). Dépend du bon vouloir du modèle. Peut être un complément, pas le cœur. |
| D. Provider custom (`provider.transform`) | Provider AI-SDK avec fetch interne draft→gate→escalade. | Dominée par A : réintroduit la complexité auth/connexion que la v1 a explicitement évitée, plus de code, même résultat. |

## 4. Architecture de référence (option A)

```
resolve hook (existant)          → choisit le palier draft (bon marché)
http.response (kind=primary, session routée, étape éligible)
  1. clone + bufferise la réponse draft (SSE brut)
  2. parse : tool calls ? texte final ? usage tokens ?
  3. gate Jev : decisions(task + draft, [predicate "suffisant ?", score, confiance])
     - timeout dur (ex. 900 ms comme le classifieur) ; gate KO → draft accepté (fail-open)
  4. passe → event.response = réponse draft replayée (bytes bruts, protocole fidèle)
     échoue → fetch plugin-side : clone de event.request, body.model = palier fort
              event.response = réponse forte (SSE brut replayé)
  5. journal cascade + ledger : tokens du draft comptés par le plugin si escalade
     (OpenCode ne voit que la réponse finale rendue)
```

**Périmètre de gate recommandé (v1) : la première étape primaire de chaque tour
utilisateur** — gate « approche » avant tout effet de bord (aucun outil n'a encore
tourné). Si échec, le tour entier monte au palier fort (stickiness existante).
C'est l'économie de Fusion : une gate par tour, le fort ne paie que les tours ratés.
Variante complémentaire : gate sur les étapes à texte final (sans tool calls),
détectables après buffering. Les étapes intermédiaires à tool calls ne sont pas
gatées (latence). Limite honnête : pour l'implémentation multi-étapes, la gate juge
l'approche initiale, pas le résultat final — la gate « résultat de tour complet »
est une phase ultérieure.

**Comptabilité — le piège principal.** En cas d'escalade, OpenCode comptabilise la
réponse forte mais `session.step.started` a annoncé le modèle draft. Le plugin doit :
- parser l'`usage` du SSE draft bufferisé et l'enregistrer dans son ledger (coût caché) ;
- corriger le prix utilisé par `estimateStepCost` pour ce pas (modèle réellement servi) ;
- journaliser `source: "cascade-escalade"` avec les deux modèles et les tokens des deux passes.
Le budget soft/hard existant doit intégrer le coût des drafts dès l'estimation du prochain appel.

**Cache.** Draft et fort ont des caches distincts : l'escalade paie l'input plein prix
côté fort. La garde de cache existante s'applique au changement de palier ; la gate
ne doit pas escalader pour un gain marginal (réutiliser `cache.maxPenaltyUsd` comme
seuil d'économie minimale, ou un seuil de confiance asymétrique).

## 5. Risques et mitigations

| Risque | Gravité | Mitigation |
| --- | --- | --- |
| opencode-go en WebSocket → hooks HTTP aveugles | Bloquant | Phase 0 exp. 1. Si WS : hooks `experimental.ws.receive` (frames, plus complexe) ou provider custom, ou demande amont. |
| Jev mauvais juge (fine-tuné routage, pas critique) | Élevé | Phase 0 exp. 3 : calibration sur ~30-50 cas (bons/mauvais drafts). Faux-acceptés coûtent en qualité, faux-rejets en $ → seuil asymétrique. Repli : juge glm-5.3-flash (~0,001 $/gate). |
| Latence : plus de streaming sur les étapes gatées (buffering obligatoire) | Élevé (UX) | Gate limitée à 1 étape/tour ; notifications de progression (RPC/events GUI, ou `synthetic` en dernier recours) ; timeout gate dur ; fail-open. |
| Interruption utilisateur pendant gate/escalade → fetch orphelin | Moyen | `SessionHttpResponse` n'expose pas de signal. AbortController par session, abort sur événement d'interruption (`event.subscribe`), à câbler en phase 2. |
| Comptabilité double passe (cf. §4) | Moyen | Ledger plugin + correction du modèle servi ; tests unitaires sur le parsing SSE usage. |
| Encodage du variant sur le fil inconnu (`#high` → quel champ du body ?) | Moyen | Phase 0 exp. 2 : inspecter une requête réelle clonée. |
| Hooks expérimentaux (`http.*` stables dans le SDK mais `experimental.*` mouvants) | Accepté | Déjà assumé par la v1 ; journaliser l'erreur et laisser passer la requête (fail-open). |
| Limite de taille d'input `decisions` (draft long) | Faible | Tronquer le draft à N chars pour la gate (la gate juge la substance, pas chaque ligne) ; mesurer en phase 0. |

## 6. Phase 0 — expériences go/no-go (~1 jour)

1. **Protocole & écho** : poser `http.request`/`http.response` sur opencode-go,
   vérifier qu'ils fires sur `kind=primary`, cloner une requête, remplacer la réponse
   par elle-même replayée → la session doit se comporter normalement. Confirme HTTP
   + remplacement + rejouabilité du body.
2. **Forme de la requête** : dump (métadonnées seules, pas de contenu prompt dans les
   logs durables) de l'URL, des headers (auth présente ?), du body : encodage modèle
   + variant, format SSE. Vérifie que le fetch d'escalade peut réutiliser la requête.
3. **Calibration Jev-juge** : jeu de ~30-50 (tâche, draft bon/mauvais), questions
   predicate+score via `decisions`, mesurer taux de faux acceptés/rejets et latence
   p50/p95. Coût 0. Critère go : précision ≥ ~80 % et p95 < ~1 s, sinon juge de repli.

## 7. Modèle coût / latence

Par tour gaté : `E[coût] = C_draft + C_gate(≈0) + P(échec) × C_fort`.
Avec P(échec) ≈ 0,25 et un rapport de prix fort/cheap de 10-30×, l'économie vs
« toujours fort » ≈ 60-75 % sur les tours gatés — l'ordre de grandeur des −67 %
annoncés par Fusion (TerminalBench). Latence : passe = T_draft + T_gate (~0,5-1 s) ;
échec = T_draft + T_gate + T_fort (silence UX à couvrir, cf. risques).
**Nuance plan Go** : coût facturé 0 (abonnement) — le gain réel est la pression sur
les quotas/rate-limits des modèles forts et le budget estimé, pas une facture.

## 8. Effort et phasing

| Phase | Contenu | Estimation |
| --- | --- | --- |
| 0 | 3 expériences ci-dessus, go/no-go | ~1 j |
| 1 (MVP) | Moteur cascade (buffering, gate, fetch escalade, replay), comptabilité double passe, mode `shadow-cascade` (journalise sans appliquer), clés de config, journal étendu, tests | ~3-5 j |
| 2 | Interruption/abort, retry/fallback internes, interaction garde de cache, progression UX, page GUI, harnais d'éval qualité (comparer routé vs fort fixe) | ~2-3 j |

Le mode shadow existant est le banc d'essai naturel : on journalise les décisions de
gate sans les appliquer, on mesure P(échec) réel et la précision avant d'activer.

## 9. Questions ouvertes

- Encodage exact du variant sur le fil opencode-go (exp. 2).
- Taille max d'input `decisions` et fenêtre de contexte de Jev (exp. 3).
- Hooks HTTP : position exacte dans la chaîne auth/retry (l'auth est-elle déjà dans
  `event.request.headers` ?) — exp. 1/2.
- Gate « approche » (première étape) vs « réponse » (texte final) : laquelle calibrer
  en premier ? Recommandation : approche, plus proche de l'économie Fusion.
- Faut-il une gate par tour ou par étape ? v1 : par tour (latence).

## 10. Résultats phase 0 (exécutée — GO)

Banc : `/tmp/opencode/cascade-phase0/`, plugin de test posant `http.request`/`http.response`
(scopés `opencode-go`) + runner de calibration, lancé via `opencode run --standalone`.
Aucun impact sur la session courante (serveur privé, autre location).

### Faits validés

| # | Fait | Preuve |
| --- | --- | --- |
| 1 | opencode-go = **HTTP**, pas WS | primary → `https://opencode.ai/inference/go/openai/v1/chat/completions` ; hooks HTTP fired. |
| 2 | Protocole **hétérogène selon kind** | primary = chat/completions ; `title` = `/v1/responses` (modèle `gpt-6-luna`). La cascade ne cible que `primary`. |
| 3 | Auth réutilisable | header `authorization` présent dans `event.request` ; fetch plugin-side → **200**, pas de 402. |
| 4 | **Body relisible à la réponse** | `event.request.clone().text()` réussit dans `http.response` → l'escalade réutilise `event.request` directement, pas besoin de capture amont. |
| 5 | Encodage variant = **`reasoning_effort`** top-level | `glm-5.3-flash#max` → body `reasoning_effort:"max"`, model id inchangé. Variant `default` → champ absent. Escalade = swap `body.model` + `body.reasoning_effort`, supprimer `content-length`. |
| 6 | **Remplacement de réponse accepté** | mode écho (bytes identiques) → session OK ; mode escalade (SSE d'un autre modèle) → session OK, tokens comptés, exit 0. |
| 7 | Usage dans le **dernier chunk SSE** | `stream_options.include_usage:true` ; bloc `opencode` : `billing_source`, `list_cost`, `allowance`, `tokens` (input/output/reasoning/cache_read/cache_write). Parsable pour comptabilité du draft caché. |
| 8 | **Escalade réelle bout-en-bout** | draft deepseek → fetch qwen4-max#high → 200 en 2877 ms, stream model `qwen4-max`, `cache_read` 1920→256 (miss cache cross-modèle confirmé). |
| 9 | **Jev juge** (40 drafts courts, 20 bons / 20 mauvais) | prédicat `sufficient` : good médiane 0.85, bad médiane 0.06. **Seuil 0.5 → accuracy 0.97, faux acceptés 0/20, faux rejetés 1/20.** Latence p50 208 / p95 310 / max 343 ms, 0 dépassement 900 ms. Coût 0. Input ~48k chars accepté sans erreur. |

### Recette de gate (correction importante)

Le prédicat `decisions` renvoie **`probability`**, PAS `choice`. La gate doit seuiller :

```
réponse = decisions(model jev, input=[TASK, DRAFT], questions=[predicate "sufficient", score "quality"])
p = answers.find(name=="sufficient").probability
accepté = p >= 0.5      // 0.5 = qualité-safe (0 faux acceptés) ; plus bas = moins d'escalades mais plus de faux acceptés
```

Seuils mesurés (prédicat) : 0.3 → acc 0.95 / FA 2 ; **0.5 → acc 0.97 / FA 0 / FR 1** ; 0.7 → acc 0.90 / FA 0 / FR 4 ; 0.9 → acc 0.57.
Le score `quality` (échelle 0-3) est moins discriminant (acc 0.93 au mieux) ; le prédicat suffit.
Recommandation : **prédicat seuil 0.5**, ajustable par `kind` (les `plan` sont jugés plus sévèrement : plan-good-1 à 0.33 → faux rejet).

### Corrections d'architecture apportées par la phase 0

- **Pas de Map de capture** : `event.request` est relisible à la réponse (fait 4). Le corrélateur par sessionID du banc collisionnait title/primary ; en production, utiliser `event.request` directement.
- **Gate = seuil sur `probability`**, pas lecture de `choice` (bug de parsing du banc corrigé dans l'analyse).
- **Comptabilité** : les données sont disponibles (usage draft dans le SSE bufferisé, usage fort dans le SSE d'escalade). En escalade, OpenCode compte le fort mais `step.started` annonce le draft → le plugin corrige le prix du pas et enregistre les tokens du draft.
- **Cache** : l'escalade cross-modèle perd le cache (fait 8) → la garde de cache / seuil d'économie minimale reste pertinente.

### Risques restants (raffinés)

| Risque | Statut phase 0 |
| --- | --- |
| Protocole WS | **Levé** (HTTP confirmé). |
| Jev mauvais juge | **Levé sur drafts courts** (97 %, 0 FA). Reste à calibrer sur étapes agentiques à tool calls (périmètre « gate approche »). |
| Latence / streaming | **Confirmé** : buffering obligatoire (écho et escalade bufferisent). Gate ~0.2-0.3 s ; escalade ~2.9 s sur l'exemple. UX à couvrir. |
| Interruption pendant gate/escalade | **Non testé** (phase 2). Fenêtre réelle : fetch escalade 2.9 s → fetch orphelin si interrupt. AbortController par session requis. |
| Comptabilité double passe | Données confirmées disponibles ; implémentation phase 1. |
| Taille input decisions | **Levée** (~48k chars OK). |

### Limites honnêtes de la calibration

- 40 drafts **courts, autonomes, textuels/code** (explain, plan, review, implement, debug, refactor). Représentatif du périmètre « gate réponse / approche textuelle », **pas** des étapes agentiques riches en tool calls. Une calibration complémentaire sur premières étapes réelles (avec tool calls) est nécessaire avant d'activer la gate « approche » en production.
- Le probe long (~48k chars) était du remplissage étiqueté « good » à tort ; Jev l'a jugé « failing » (correct sur le fond). Il valide la **tenue en taille**, pas la qualité sur longs drafts réels.
- Artefact harness : le modèle fort a émis un tag `<dcp-message-id>` dans la sortie de test (contexte injecté) — sans rapport avec la cascade.

### Go/no-go

**GO pour la phase 1 (MVP).** Les trois conditions sont levées et le chemin complet
draft → gate → escalade est prouvé sur serveur privé. Prochaine étape recommandée :
MVP en mode `shadow-cascade` (journalise les décisions de gate sans appliquer), puis
activation progressive avec le seuil 0.5 et la comptabilité double passe.

