# Retour utilisateur sur le routage — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Informer en direct les utilisateurs Desktop et terminal des décisions de routage, avec confirmation facultative ; le web ne reçoit que les formulaires natifs en mode confirmation.

**Architecture:** Le routeur garde par session l'identité qu'il a sélectionnée dans son hook (sans affirmer qu'elle sera exécutée ni conservée par les plugins suivants) et ne change de sélection qu'après accord lorsqu'il est requis. Des événements RPC alimentent des toasts propres à la session dans Desktop et TUI ; les formulaires natifs OpenCode assurent la confirmation dans les clients compatibles. Aucun message de résumé n'est injecté dans la conversation.

**Tech Stack:** TypeScript, Bun, OpenCode 2.4.2, `@opencode/plugin`, `@opencode/client`, Effect 4.1.0, Solid, Vite, `bun test`.

**Spec:** `docs/superpowers/specs/2026-11-30-live-routing-feedback-design.md`

## Global Constraints

- `feedback` vaut `information` par défaut ou `confirmation`, indépendamment de `mode`.
- Toute modification de palier, modèle ou variant est confirmée avant sélection en mode confirmation ; refus, fermeture ou erreur conservent la sélection courante ; expiration après 60 secondes de la création confirmée vaut acceptation.
- L'arrêt invalide la proposition ; aucun délai ni réponse tardifs ne peut sélectionner un changement. Formulaires indépendants de l'auto-approbation ; nettoyage ciblé au mieux.
- En confirmation, `compaction`, `title` et `generate` utilisent le palier courant sans le changer. En information, conserver la politique existante.
- Identité persistée par session : palier, modèle et variant sélectionnés par le routeur dans son hook. Cela ne prouve ni exécution effective ni résultat final après d'autres plugins ; aucun prompt, sortie d'outil ou secret dans le journal, les événements ou cet état.
- `shadow` signale la simulation sans confirmation ; `off` ne route pas. Aucun réessai automatique, panneau supplémentaire ou modification d'OpenCode.
- Aucun toast web ou message de résumé conversationnel. En mode confirmation seulement, conserver l'affichage du formulaire natif dans les clients OpenCode compatibles, web inclus.
- Vérifier l'hôte découvert avant toute mutation ; en `--standalone` standard ou SDK sans intégration explicite, confirmation indisponible et palier courant conservé.
- Documentation bilingue ; bundle GUI suivi à reconstruire ; vérification interactive Desktop, web (formulaire en confirmation, aucun feedback informatif) et terminal sur OpenCode 2.4.2, ou limitations explicitement signalées.

## Review Focus

- Service découvert incorrect, mauvais PID/location ou reconnexion : ne créer aucun formulaire hors de l'hôte et conserver le palier.
- Stop, réponse et délai arrivent ensemble : une décision terminale au plus ; aucune mutation après interruption.
- Réordonnancement ou modification des paliers : conserver l'identité sélectionnée par le routeur, sans substitution silencieuse ni affirmation d'exécution.
- Refus capacité/budget, premier choix différent du fallback ou variant seul : garder l'identité courante jusqu'à accord ; n'ignorer ni erreur ni limite dépassée.
- Événement RPC tardif, d'une autre session ou après reconnexion : aucun toast dans la mauvaise session ni doublon périmé.

## Structure des fichiers

- `src/config.ts`, `src/configstore.ts`, `src/types.ts`, `src/gui.tsx`, `src/gui/budget.tsx` : réglage global et compatibilité.
- `src/session-state.ts` : identité sélectionnée par le routeur, reprise et état conservateur par session.
- `src/confirmation.ts` : service natif de formulaire et arbitre ; pas d'application du routage.
- `src/router.ts`, `src/control.ts`, `index.ts` : sélection, application conditionnelle et raccordement aux hooks.
- `src/rpc.ts`, `src/gui.tsx`, `src/tui.ts` : événements RPC et toasts Desktop/TUI.
- `test/` : tests unitaires avec dépendances factices ; `package.json`, lockfile, bundle GUI et README : exports, distribution et documentation.

---

### Task 1: Réglage global et compatibilité

**Files:**
- Modify: `src/types.ts`, `src/config.ts`, `src/configstore.ts`
- Modify: `src/gui.tsx`, `src/gui/budget.tsx`
- Test: `test/config.test.ts`, `test/configstore.test.ts`, `test/rpc.test.ts`

**Interfaces:**
- Produit : `export type FeedbackMode = "information" | "confirmation"` et `RouterConfig.feedback: FeedbackMode` dans `src/types.ts`.
- Consomme : `parseConfigObject(options: unknown): RouterConfig`, `defaultsJson()`, `documentOf(config)` et le RPC existant de configuration.

- [ ] **Step 1: Écrire les tests de configuration** : vérifier `parseConfigObject({}).feedback === "information"`, accepte `confirmation`, refuse valeur invalide, `defaultsJson()` vaut `information`, `documentOf()` sérialise la valeur. Ajouter lecture d'ancien fichier sans clé, sauvegarde/relecture, refus sans écriture et reset.
- [ ] **Step 2: Vérifier l'échec** : `bun test test/config.test.ts test/configstore.test.ts test/rpc.test.ts`. Attendu : échec sur `feedback` absent ou non validé.
- [ ] **Step 3: Implémenter le réglage** : ajouter `feedback` aux types, parseur, `defaultsJson`, `documentOf` et `CONFIG_KEYS`. Ajouter un sélecteur accessible `information`/`confirmation` dans `ModeBudget`, libellés EN/FR dans `src/gui.tsx`. Pas de stockage séparé.
- [ ] **Step 4: Vérifier** : `bun test test/config.test.ts test/configstore.test.ts test/rpc.test.ts`. Attendu : tous les cas passent.
- [ ] **Step 5: Commit** : `git add src/types.ts src/config.ts src/configstore.ts src/gui.tsx src/gui/budget.tsx test/config.test.ts test/configstore.test.ts test/rpc.test.ts && git commit -m "feat: add routing feedback setting"`.

### Task 2: Identité et reprise conservatrices

**Files:**
- Create: `src/session-state.ts`, `test/session-state.test.ts`
- Modify: `src/types.ts`, `src/configstore.ts`, `test/configstore.test.ts`

**Interfaces:**
- Produit dans `src/configstore.ts` : `ConfigSnapshot = { config: RouterConfig; revision: number; routingAllowed: boolean }` et `ConfigStore.snapshot(): ConfigSnapshot`. Config, révision et permission proviennent d'une lecture cohérente ; `revision` s'incrémente pendant la vie du plugin après remplacement ou rechargement valide, jamais après reload invalide. Cette révision n'est pas comparée entre processus : toute proposition en attente est invalidée au redémarrage, et l'identité appliquée seule sert à reprendre le palier. `routingAllowed` reste faux tant qu'une configuration valide n'a pas été réparée.
- Produit : `AppliedTier = { name: string; providerID: string; model: string; variant: string | null }` ; `RoutingSnapshot = { revision: number; config: RouterConfig; tiers: TierInfo[]; routingAllowed: boolean }`. Ici `AppliedTier` signifie modèle que le routeur a sélectionné dans son hook, pas modèle exécuté ni résultat final après les autres plugins. L'identité compare nom, fournisseur, modèle et variant ; l'index reste dérivé. Le routeur construit ce snapshot depuis un seul `ConfigStore.snapshot()` et calcule les paliers depuis `config` de ce snapshot.
- Produit : `StoredTransition = { id: string; from: AppliedTier; to: AppliedTier; phase: "pending" | "applying"; formID?: string }` et `StoredSession = { version: 1; applied: AppliedTier; configRevision: number; turn: number; forcedTier?: string; lastRoutedTurn?: number; transition?: StoredTransition }`. Le champ `applied` conserve la dernière sélection du routeur, sans affirmer exécution. Ces structures sont JSON-sérialisables, incluent le seul ID nécessaire à l'annulation ciblée et n'incluent aucun secret ni texte de conversation.
- Produit : `createSessionStateStore(storage: SessionStorage): SessionStateStore`. `SessionStorage.get(key: string, signal?: AbortSignal): Promise<unknown>` et `set(key: string, value: unknown, signal?: AbortSignal): Promise<void>`. `SessionStateStore.load(sessionID: string, signal?: AbortSignal): Promise<StoredSession | undefined>` et `save(sessionID: string, state: StoredSession, signal?: AbortSignal): Promise<void>`. Les hooks transmettent leur signal ; appels sans signal (par ex. forçage outil) restent supportés. `undefined` seul représente une clé absente ; lecture rejetée et record invalide sont des erreurs.
- L'adaptateur vers `ctx.storage` Effect est raccordé à Task 5 avec `Effect.runPromise(ctx.storage.get/set(...), signal ? { signal } : undefined)`. `StoredTransition` évite toute dépendance inverse envers `Proposal` de Task 3.

- [ ] **Step 1: Écrire les tests** : deux instances avec KV mémoire partagé retrouvent identité sélectionnée, tour, forçage et `formID` pour annulation ciblée ; réordonnancement garde identité ; remplacement modèle sous même nom change identité ; aucun prompt ni secret dans le record. `ConfigStore.snapshot()` retourne config/révision/permission cohérentes. Config absente avec défauts valides → `routingAllowed: true`; fichier JSON/schéma invalide, erreur de lecture non-`ENOENT` ou migration invalide au premier démarrage → `false` sans écrire de faux document valide ; après config valide, reload invalide garde dernière config, révision et permission ; après réparation valide, snapshot complet change avec une nouvelle révision. Injecter échec lecture/écriture, interruption via `AbortSignal` et état invalide. Un `pending` au redémarrage est invalidé et son formulaire annulé au mieux via `formID`, sans reprendre son délai ; un `applying` sans checkpoint durable final de sélection est ambigu, sans conclure qu'il a été sélectionné, refusé ou exécuté.
- [ ] **Step 2: Vérifier l'échec** : `bun test test/session-state.test.ts test/configstore.test.ts`. Attendu : échec sur module et comportements absents.
- [ ] **Step 3: Implémenter stockage/versionnement** : persister avant mutation et ne pas réutiliser les journaux best effort comme checkpoint. Pour config, distinguer fichier absent (`ENOENT`) d'erreur de lecture ; un fichier JSON invalide, une erreur non-`ENOENT` ou des options de migration invalides au premier démarrage désactivent le routage, exposent l'erreur et ne réécrivent pas la source invalide. Si les options de migration sont invalides et qu'aucun fichier n'existe, ne pas écrire de défauts qui figeraient une migration erronée ; une vraie première installation sans options crée les défauts valides. `ConfigStore.snapshot()` retourne en un appel `{ config, revision, routingAllowed }` ; exposer aussi `current()` pour les appelants existants. `routingAllowed` est `true` pour une installation neuve avec défauts valides ou une config valide ; `false` pour un premier démarrage illisible/invalide ou une migration invalide ; au rechargement invalide après config valide, conserver config, révision et `routingAllowed === true`. Après réparation/replacement valide, mettre à jour config et révision ensemble. Ne jamais calculer les paliers du routeur depuis une autre révision.
- [ ] **Step 4: Vérifier** : `bun test test/session-state.test.ts test/configstore.test.ts`. Attendu : cas d'erreur, absence et reprise passent.
- [ ] **Step 5: Commit** : `git add src/types.ts src/session-state.ts src/configstore.ts test/session-state.test.ts test/configstore.test.ts && git commit -m "feat: persist applied routing identity"`.

### Task 3: Confirmation native et arbitre

**Files:**
- Create: `src/confirmation.ts`, `test/confirmation.test.ts`
- Modify: `src/rpc.ts`, `index.ts`, `package.json`, `bun.lock`
- Test: `test/rpc.test.ts`

**Interfaces:**
- Consomme `AppliedTier` de Task 2.
- Produit `Proposal = { id: string; sessionID: string; from: AppliedTier; to: AppliedTier; reason: string }` et `ConfirmResult = { kind: "accepted"; via: "reply" | "timeout" } | { kind: "rejected" } | { kind: "invalidated" } | { kind: "error"; code: string }`.
- Produit `createConfirmation(deps: ConfirmationDeps): { confirm(proposal: Proposal, context: { signal: AbortSignal; recordFormID(formID: string): Promise<void> }): Promise<ConfirmResult>; cancel(sessionID: string, formID: string): Promise<void>; dispose(): Promise<void> }`. `recordFormID` persiste l'identifiant avant POST ; `cancel` annule uniquement formulaire identifié. Injecter découverte/client/abonnement/horloge/vérification d'hôte/nettoyage ; tests n'écrasent pas les structures API 2.4.2 avec `any`.
- Produit `hostIdentity({}): { instanceID: string }` RPC en lecture seule. `index.ts` génère une seule fois `instanceID` aléatoire à l'activation et enregistre la méthode dans l'enregistrement RPC existant ; `src/rpc.ts` déclare le schéma. Ce contrat est prêt avant la validation du transport ; Task 4 le conserve en ajoutant l'événement `routing`.

- [ ] **Step 1: Écrire les tests** : accepter, refus, fermeture, texte personnalisé non `accept`, délai exact (attente à 59 999 ms, acceptation à 60 000 ms après succès de création), événement précoce avant réponse POST, filtres session/formulaire/location et première décision traitée gagnante. Assert `recordFormID` est appelé avant le POST et que `cancel(sessionID, formID)` ne touche aucun autre formulaire. Service absent, standalone, version/PID/nonce incorrects → aucune création de formulaire. Tester interruption, événements tardifs, panne SSE, POST échoué/réponse perdue, échec de nettoyage et sessions indépendantes ; aucune erreur ne vaut timeout.
- [ ] **Step 2: Vérifier l'échec** : `bun test test/confirmation.test.ts test/rpc.test.ts`. Attendu : échec car transport absent.
- [ ] **Step 3: Ajouter dépendances exactes** : `@opencode/client@2.4.2`, `effect@4.1.0` (version lockée par `@opencode/plugin@2.4.2`) ; mettre à jour lockfile. Ne pas importer de modules internes OpenCode.
- [ ] **Step 4: Implémenter le transport/arbitre** : découvrir uniquement le service partagé, construire le client avec `OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })`, vérifier `server.info().version === ctx.app.version` et `server.info().pid === process.pid`, puis appeler la méthode RPC publique `client.rpc(TierRouterRpc).hostIdentity({}, { location: ctx.location.directory, signal })` et comparer `instanceID` avant mutation. Cette définition RPC est enregistrée en Task 3 ; appels exécutés après activation du plugin. Vérification paresseuse ; aucun scan de ports, `Service.ensure`, repli localhost ou récupération de secret. Consommer l'abonnement aux événements avant POST, filtrer location/session/formulaire et générer un ID `frm_…` prédéfini ; le persister dans la proposition `pending` avant le POST pour permettre l'annulation ciblée après reprise. Le délai démarre après acquittement de création ; timeout réseau distinct produit erreur. Première décision traitée est terminale ; annulation ciblée bornée et best effort. Service absent, standalone ou identité incorrecte : `error`, aucune création.
- [ ] **Step 5: Construire le formulaire** : `metadata.kind = "question"`, un champ string obligatoire `decision`, options `accept`/`reject`, `custom: true`. Le texte indique ancien/nouveau palier, modèle, variant, raison et délai. Toute réponse autre que valeur exacte `accept` refuse. Sur OpenCode 2.4.2, traiter `form.replied` / `form.cancelled` avec `data.id`, `data.sessionID` ; `FormInfo` Promise est retourné directement.
- [ ] **Step 6: Vérifier** : `bun test test/confirmation.test.ts test/rpc.test.ts`, `bunx tsc --noEmit`. Attendu : tests verts et contrats typés 2.4.2.
- [ ] **Step 7: Commit** : `git add src/confirmation.ts src/rpc.ts index.ts package.json bun.lock test/confirmation.test.ts test/rpc.test.ts && git commit -m "feat: add native routing confirmation"`.

### Task 4: Transitions du routeur

**Files:**
- Modify: `src/router.ts`, `src/types.ts`, `src/session-state.ts`, `src/policy.ts` si nécessaire, `src/jev.ts`, `src/control.ts`
- Modify: `index.ts` for Promise-based dependency wiring only; Effect migration stays in Task 5.
- Modify: `test/helpers.ts`
- Test: `test/router.test.ts`, `test/control.test.ts`, `test/convergence.test.ts`, `test/jev.test.ts`, `test/session-state.test.ts`

**Interfaces:**
- Consomme `RoutingSnapshot` (y compris `routingAllowed`), `AppliedTier`, `SessionStateStore` de Task 2 et `Proposal`/`ConfirmResult` de Task 3.
- `RouterDeps` fournit `snapshot(): RoutingSnapshot`, `stateStore: SessionStateStore`, `confirm(proposal: Proposal, context: { signal: AbortSignal; recordFormID(formID: string): Promise<void> }): Promise<ConfirmResult>`, `cancelForm(sessionID: string, formID: string): Promise<void>` et `emit(event: RoutingEvent): void`.
- In the current Promise plugin entry, `index.ts` builds the coherent router snapshot from one `ConfigStore.snapshot()` and derives tiers from that same config; it adapts Promise `ctx.storage` to `SessionStateStore`, `ctx.session.context().messages` to `Turn[]`, and Task 3 confirmation/cleanup. Its `emit` is a no-op until Task 5 adds the RPC event. Do not migrate `Plugin.define` or add `routing` RPC here.
- Produit `RoutingEvent = { sessionID: string; turn: number; status: "selected" | "simulated" | "rejected" | "error"; from?: AppliedTier; to: AppliedTier; reason: string }`. `selected` signifie Tier Router a choisi `to` dans son hook de résolution, sans prouver exécution ni choix final après d'autres plugins.
- `StoredSession` peut porter `lastRejected?: { turn: number; configRevision: number; from: AppliedTier; to: AppliedTier }`, marqueur JSON facultatif d'une proposition explicitement refusée; l'absence de ce champ reste valide pour les records existants. Il empêche de reproposer le même choix après redémarrage dans le même tour/révision, sans prétendre qu'un refus est une sélection.
- `Router.onModelResolve(event, context?: { signal: AbortSignal }): Promise<void>` ; `onPrompt(event, context?: { signal: AbortSignal }): Promise<void>` ; `setForced(sessionID, tier, signal?: AbortSignal): Promise<void>`. Les signaux de contexte sont facultatifs à cette frontière intermédiaire : l'API Promise `ctx.session.hook` de `@opencode/plugin@2.4.2` n'en expose aucun. Ne jamais fabriquer de signal inerte. Le routeur garde l'invalidation interne par session ; Task 5 doit toujours transmettre le vrai signal du hook Effect. `setForced` enregistre une demande, jamais une sélection.
- `RouterDeps.readTurns(sessionID: string, signal?: AbortSignal): Promise<Turn[]>` ; le client Promise de contexte ne peut pas annuler l'appel HTTP, donc vérifier le signal avant/après et ignorer un résultat arrivé après interruption. Task 5 transmet le signal réel.
- Le classifieur accepte un signal optionnel à cette frontière : `askJev(deps: JevDeps, input: JevInput, signal?: AbortSignal): Promise<JevDecision | null>` et `JevDeps.decisions(input, signal?: AbortSignal): Promise<DecisionResult>`. Task 5 le transmet depuis l'effet du hook.

- [ ] **Step 1: Écrire les tests routeur** : premier choix différent du fallback, changements palier/modèle/variant demandent confirmation ; identité inchangée n'en demande pas. `routingAllowed === false` bloque le routage. Acceptation/timeout sélectionnent exactement la proposition dans le hook et après checkpoint final ; refus/fermeture/erreur conservent l'identité sélectionnée même avec contrainte budget/capacité. Forçage sur prompt court confirme avant sélection ; tool attend la persistance et dit demande enregistrée. Tester `off`, `shadow`, tâches auxiliaires dans les deux réglages et refus non répété au même tour.
- [ ] **Step 2: Écrire tests de concurrence/reprise** : appliquer latest-wins par session : toute nouvelle résolution, `onPrompt` ou `setForced` invalide immédiatement la proposition active; résultat tardif de son formulaire ne peut jamais muter le modèle. Une seule proposition active par session, sessions séparées indépendantes et aucun verrou détenu pendant l'attente formulaire. Tester changements de config/tour/forçage, Stop avant mutation, tour/force persistés, et refus mémorisé par `{turn, configRevision, from, to}` : même proposition refusée reste supprimée après redémarrage, mais prochain tour, nouvelle cible ou révision permet nouvelle proposition. Réordonnancement/suppression ne remplace jamais silencieusement modèle; identité persistée absente bloque. Interruption/crash après `applying` mais avant checkpoint durable final laisse transition ambiguë, sans annoncer sélection.
- [ ] **Step 3: Vérifier l'échec** : `bun test test/router.test.ts test/control.test.ts test/convergence.test.ts test/jev.test.ts test/session-state.test.ts`. Attendu : échec sur comportements/contrats nouveaux.
- [ ] **Step 4: Implémenter en trois lots séquentiels, un seul éditeur de `src/router.ts` à la fois** :
  1. **Contrats et reprise** : Lot1 déjà terminé; conserver `RouterDeps` et état sérialisés sans `any`, Promise adapter, identité complète, reprise `pending` (annuler le `formID` ciblé et clear), reprise `applying` ambiguë/bloquante, writes ordonnées par session, `onPrompt`/`setForced` persistants.
  2. **Choix, confirmation et sélection durable — une transaction** : dériver candidat du snapshot cohérent et politique existante; aucun formulaire si identité inchangée, `off`, `shadow` ou tâche auxiliaire en confirmation; en `information`, garder politique historique. En confirmation, persister `pending` avant le formulaire et le `formID` via `recordFormID` avant POST; libérer le verrou durant l'attente. Appliquer latest-wins: nouveau resolve/prompt/force invalide la proposition active, et toute réponse périmée est ignorée. Refus/fermeture conserve l'identité courante, clear la transition et persiste `lastRejected` pour `{turn, configRevision, from, to}`; erreur n'est jamais acceptation ni refus. Pour acceptation/timeout, reprendre la coordination et revalider proposal, snapshot, révision, identité, tour, force et signal; persister `applying` avec `formID`, muter `event.model` et l'état mémoire dans une section synchrone, puis persister l'identité choisie et retirer `transition`. N'émettre `selected` qu'après checkpoint final réussi. Crash/interruption/échec final entre ces checkpoints laisse `applying` ambigu et bloque; aucun StepStarted/FIFO/modèle concordant comme preuve; catch ne fait jamais de fallback silencieux. Pas de routage inter-provider.
  3. **Interruption et régressions** : propager `AbortSignal` à `readTurns`/`askJev`, nettoyer le timer du classifieur dans `finally`, et garantir aucun fallback ni mutation tardive après interruption, y compris les fonctions qui ignorent le signal. L'adaptateur Effect/caller RPC sera fait en Task5. Conserver validations capacité/provider.
- [ ] **Step 5: Vérifier** : `bun test test/router.test.ts test/control.test.ts test/convergence.test.ts test/jev.test.ts test/session-state.test.ts`. Attendu : tests verts, information préservée, sélection/refus/arrêt vérifiés; aucun test ne traite `session.step.started` comme preuve de sélection du routeur.
- [ ] **Step 6: Commit** : `git add src/router.ts src/types.ts src/session-state.ts src/policy.ts src/jev.ts src/control.ts index.ts test/helpers.ts test/router.test.ts test/control.test.ts test/convergence.test.ts test/jev.test.ts test/session-state.test.ts && git commit -m "feat: gate routing transitions"`.

### Task 5: Raccordement Effect et RPC

**Files:**
- Modify: `index.ts`, `src/rpc.ts`, `src/rpc-handlers.ts`
- Create: `test/plugin-feedback.test.ts`

**Interfaces:**
- Consomme `Router`/`RoutingEvent` de Task 4, `SessionStateStore` de Task 2, transport et `hostIdentity` de Task 3.
- `ctx.storage` est adapté à `SessionStorage` ; les méthodes acceptent un `AbortSignal` optionnel et appellent `Effect.runPromise(ctx.storage.get/set(...), signal ? { signal } : undefined)`. Les hooks passent leur signal ; l'outil `tier_router`, qui n'en expose pas, utilise l'appel sans signal.
- Produit événement RPC `routing` de forme `RoutingEvent`, sans prompt ni secret ; méthode `hostIdentity` de Task 3 reste enregistrée et inchangée. Le statut `selected` est la sélection du routeur, pas preuve d'exécution ou de résultat final après hooks/plugins suivants.

- [ ] **Step 1: Écrire tests d'intégration** : exécuter une fibre Effect réelle, interrompre pendant confirmation puis libérer réponse et horloge ; assert aucun changement tardif et annulation ciblée. Vérifier interruption de persistance et classification ; lecture/écriture avortées ne sont pas interprétées comme absence ni appliquées plus tard. Tester snapshot atomique après fichier config externe modifié, `routingAllowed` erroné, nettoyage à l'arrêt et événements RPC sans prompt/secret ; méthode `hostIdentity` retourne l'identité de cette instance.
- [ ] **Step 2: Vérifier l'échec** : `bun test test/plugin-feedback.test.ts test/rpc.test.ts`. Attendu : échec sur la fibre interruptible, snapshot cohérent et schémas RPC.
- [ ] **Step 3: Implémenter le raccordement** : migrer `index.ts` vers `Plugin.define` Effect et `Effect.gen`, en remplaçant l'adaptation Promise provisoire de Task 4. Convertir tous les appels du contexte auparavant Promise (`model.list`, `session.context`, génération de décisions, enregistrement RPC/command/tool/hooks) vers leurs effets typés ; adapter I/O fichier et ledger Promise avec `Effect.tryPromise`. Les hooks retournent des effets composés, jamais une Promise détachée ; utiliser le signal fourni par l'interprétation de `Effect.tryPromise` pour `Router.onModelResolve`, `onPrompt` et client de décision. Exécuter le flux `ctx.event.subscribe` comme Stream dans le scope du plugin afin que désactivation arrête l'abonnement ; registrations et ressources ont des finalizers dans ce scope. Adapter KV `ctx.storage` en respectant schéma JSON, erreurs et signal optionnel (`Effect.runPromise(effect, signal ? { signal } : undefined)`). Adapter `readTurns(sessionID, signal)` avec le client public et le signal. Capturer config, révision et `routingAllowed` depuis une seule lecture `ConfigStore.snapshot()`, calculer `TierInfo` à partir de cette même config, puis produire le snapshot ensemble ; éviter `currentTiers` périmé après modification externe. Garder dernière config valide après reload invalide. Enregistrer événements `RoutingEvent` en RPC avec sessionID ; `routingActive` vaut `routingAllowed && tiers.length >= 2`. `session.step.started` demeure uniquement source du modèle observé pour la comptabilité actuelle; il ne finalise pas et ne prouve pas une sélection du routeur. Aucun engagement sur les plugins exécutés après le routeur.
- [ ] **Step 4: Vérifier** : `bun test test/plugin-feedback.test.ts test/rpc.test.ts test/router.test.ts test/control.test.ts test/convergence.test.ts test/jev.test.ts test/session-state.test.ts`, puis `bunx tsc --noEmit`. Attendu : types/test verts sous OpenCode 2.4.2 ; Effect non embarqué GUI.
- [ ] **Step 5: Commit** : `git add index.ts src/rpc.ts src/rpc-handlers.ts test/plugin-feedback.test.ts && git commit -m "feat: connect interruptible routing feedback"`.

### Task 6: Toasts Desktop et terminal

**Files:**
- Create: `src/tui.ts`, `test/notifications.test.ts`
- Modify: `src/gui.tsx`, `package.json`, `test/dist.test.ts`
- Build: `dist/gui-experimental.cjs`

**Interfaces:**
- Consomme l'événement `routing` de Task 5. La GUI cible `ctx.sessions.current()?.id`; TUI cible l'ID renvoyé par `context.ui.router.current()` selon l'API 2.4.2. Export package `./tui: ./src/tui.ts`.

- [ ] **Step 1: Écrire tests GUI/TUI** avec faux événements/client : session active → toast indiquant explicitement que Tier Router a sélectionné palier/modèle/variant; changement ancien/nouveau et raison ; autre session → aucun toast ; inchangé → pas de doublon ; shadow clairement marqué simulation. Le toast ne dit pas que le modèle a été exécuté. Désabonnement à la fermeture ; reconnexion prend client courant sans réafficher événement périmé. Tester séparément les deux exports.
- [ ] **Step 2: Vérifier l'échec** : `bun test test/notifications.test.ts test/dist.test.ts`. Attendu : TUI/export/tests comportementaux échouent avant implémentation.
- [ ] **Step 3: Implémenter** avec `ctx.toast.show` GUI et `context.ui.toast.show` TUI, abonnements RPC liés à la location et types du plugin 2.4.2. Pas de panneau ni publication d'un message conversationnel.
- [ ] **Step 4: Vérifier** : `bun test test/notifications.test.ts`, `bun run build`, `bun run check:dist`, `bunx tsc --noEmit`. Attendu : tests/types passent et bundle GUI plus récent que sources.
- [ ] **Step 5: Commit** : `git add src/gui.tsx src/tui.ts package.json test/notifications.test.ts test/dist.test.ts dist/gui-experimental.cjs && git commit -m "feat: show session routing toasts"`.

### Task 7: Documentation et réception

**Files:**
- Modify: `README.md`, `README.fr.md`
- Verify: bundle GUI et lockfile des tâches précédentes

**Interfaces:**
- Consomme les interfaces et réglages des Tasks 1–6 ; aucun nouveau point d'entrée.

- [ ] **Step 1: Documenter en français et anglais** : défaut information, réglage confirmation, premier choix et forçage, refus/délai/erreur/Stop, budget/capacité, tâches auxiliaires plus chères, `shadow`/`off`, aucun toast/résumé web mais formulaire natif web en confirmation, formulaire indépendant auto-approbation, service partagé, standalone/SDK, course au délai, nettoyage best effort et API expérimentales. Expliquer que Tier Router annonce sa sélection, pas l'exécution ni le résultat final après les plugins suivants ; distinguer clairement cette sélection des modèles réellement observés par `session.step.started` pour la comptabilité. Expliquer état ambigu pouvant bloquer ; ne pas annoncer de réparation inexistante.
- [ ] **Step 2: Vérification complète** : `bun test`, `bunx tsc --noEmit`, `bun run build`, `bun run check:dist`, `git diff --check`. Attendu : toutes commandes réussissent ; ne pas présenter OpenCode 2.4.3 comme vérification interactive 2.4.2.
- [ ] **Step 3: Réception interactive** en environnement isolé OpenCode 2.4.2 : Desktop et TUI, premier choix/changement/formulaire, acceptation/refus/60 s/arrêt/session ciblée ; web, formulaire confirmation et absence toast/résumé en information ; standalone, confirmation indisponible. Rapporter les tests impossibles sans les présenter comme validés.
- [ ] **Step 4: Commit** : `git add README.md README.fr.md && git commit -m "docs: explain live routing feedback"`.
- [ ] **Step 5: Revues** : revue de conformité au plan/spec et revue qualité/régressions dans deux sessions `reviewer` distinctes ; corriger constats confirmés et relancer leurs vérifications.

## Auto-relecture du plan

- Couverture : chaque section de la spec a une tâche : réglage (1), état/reprise et invalidation config (2), confirmation (3), transition routeur (4), intégration Effect/RPC (5), toasts et absence de message web (6), docs/vérification (7).
- Review Focus : hôte erroné et panne dans Task 3 ; courses Stop/délai dans Tasks 3–5 ; réordonnancement dans Tasks 2 et 4 ; budget/capacité dans Task 4 ; mauvaise session/reconnexion dans Task 6.
- Cohérence des interfaces : `AppliedTier`/`RoutingSnapshot`/`StoredTransition` et stockage produits par Task 2 ; proposition/résultat et `hostIdentity` produits par Task 3 ; `RoutingEvent` produit Task 4, transporté par Task 5 et consommé Task 6. L'ordre des tâches est acyclique.
- État invalide : Task 2 distingue configuration invalide au démarrage (routage bloqué) d'un reload invalide après configuration valide (dernière config valide maintenue) ; Task 5 inclut cette décision dans le snapshot et ne route jamais avec les défauts substitués en silence.
- Sémantique : `AppliedTier`/`StoredSession.applied` et `RoutingEvent.status: "selected"` décrivent le modèle que Tier Router a sélectionné dans son hook; ils ne prétendent pas qu'il a été exécuté ou conservé après les plugins suivants. Seul `session.step.started` indique le modèle observé pour la comptabilité, sans finaliser l'état routeur.
- Aucun résumé, filtrage de prompt de résumé, fixture de publication ou barrière d'innocuité web ne reste au plan ; ces exigences ont été retirées de la spécification approuvée.
- Limite : aucune transaction publique ne joint le checkpoint de stockage et la mutation `event.model` ; un arrêt/crash entre eux laisse `applying` ambigu et bloque au lieu de choisir silencieusement. La sélection du routeur ne garantit pas le modèle réellement exécuté après traitement des autres plugins. Réception interactive 2.4.2 doit être rapportée selon environnement disponible.
