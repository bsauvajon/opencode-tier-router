# Design — Retour utilisateur sur le routage

Date : 2026-11-30

Statut : conception validée en conversation ; document à relire

## Objectif

Rendre visibles le modèle et le palier choisis, ainsi que leurs changements,
pendant l'utilisation d'OpenCode Desktop, web et terminal. Permettre en option
de confirmer les changements, sans modifier OpenCode ni ajouter de panneau.
Le routeur continue de sélectionner un modèle et une variante dans le même
fournisseur ; il ne relance pas automatiquement une réponse jugée insuffisante.

## Réglage et comportement

- Nouveau réglage global `feedback` dans le fichier de configuration existant :
  `"information"` par défaut, ou `"confirmation"`. Un ancien fichier sans cette
  clé conserve le mode information. Exposer le réglage dans les paramètres Desktop
  existants ; le fichier reste utilisable depuis web et terminal.
- Ce réglage est distinct de `mode` (`auto`, `shadow`, `off`). En `shadow`,
  signaler une éventuelle simulation comme telle, sans confirmation d'un
  changement non appliqué ; en `off`, pas de nouveau routage ni de confirmation.
- L'information porte sur le premier choix et les changements, pas chaque étape
  inchangée. Elle nomme palier, modèle et variante ; pour un changement, elle
  précise l'ancien et le nouveau palier et la raison disponible, notamment
  budget, capacité, forçage ou repli heuristique. Ne pas inventer de coût précis.
- En information, conserver la politique de routage actuelle, y compris les
  tâches automatiques utilisant le palier le moins cher.
- En confirmation, tout changement proposé de palier, de modèle ou de variante
  demande confirmation avant application, y compris un changement forcé par
  `tier_router` ou proposé à cause du budget ou de la capacité. Le palier
  initial de repli constitue la base tant qu'aucun autre n'a été appliqué : si
  le premier choix en diffère, il est soumis à confirmation.
- Le forçage ne change pas immédiatement le modèle : la confirmation intervient
  lors de son application effective. La réponse de l'outil distingue une demande
  enregistrée d'un changement déjà appliqué.
- En confirmation seulement, `compaction`, `title` et `generate` utilisent le
  palier courant, sans le modifier et sans demande supplémentaire. Cela peut
  coûter plus cher que la politique actuelle.

## Affichage

Desktop et terminal reçoivent des toasts propres à la session au premier choix
et aux changements. La GUI Desktop et l'extension TUI sont deux points d'entrée
distincts, consommant des événements RPC du plugin serveur. Pas de nouveau
panneau ni d'appel au modèle pour produire ces informations.

L'app web autonome ne charge pas les extensions GUI : elle reçoit donc un
résumé conversationnel **après la fin du traitement**, regroupant les choix et
changements du tour, leurs refus éventuels et les erreurs de confirmation. Ce
message apparaît aussi dans l'historique Desktop et terminal ; il est clairement
identifié comme information du routeur, pas comme demande de l'utilisateur.
Le publier hors du hook de résolution, après attente de session inactive, sans
relancer l'agent. Suivre la technique du plugin quota : message persistant avec
métadonnées distinctives, `resume: false` et filtrage pour les différents
contextes de génération, compaction et titre. Exclure aussi ce message de la
lecture des tours par le classifieur et du comptage des tours du routeur.

Ce mécanisme dépend du comportement de la version d'OpenCode, et le message
reste visible pour d'autres plugins. Les tests doivent vérifier notamment une
nouvelle demande utilisateur concurrente et l'absence de relance ou de
contamination du contexte modèle. Si cette sécurité ne peut pas être démontrée,
ne pas injecter silencieusement le message : signaler le blocage avant livraison.

## Confirmation

Utiliser un formulaire natif OpenCode, contenant les deux paliers, leurs
modèles et variantes, la raison connue, les choix accepter/refuser et le délai.
Le formulaire est indépendant de l'auto-approbation des permissions OpenCode.

| Résultat | Comportement |
| --- | --- |
| Accepter | Appliquer la proposition. |
| Refuser ou fermer | Conserver le palier courant et poursuivre sur celui-ci. |
| Aucune réponse après 60 secondes | Accepter automatiquement. Le délai démarre à la confirmation de création côté serveur, pas à l'affichage. |
| Création impossible, mauvais serveur ou erreur de communication | Conserver le palier courant et signaler l'erreur ; ne pas assimiler l'erreur à une expiration. |
| Arrêt de la session avant application | Invalider la proposition ; aucun changement tardif. |

Un refus de descente peut faire dépasser le budget estimé, y compris sa limite
haute. Un refus de montée demandée par la capacité conserve aussi le modèle
courant : la requête peut alors échouer si celui-ci ne peut pas traiter le
contexte. Ne pas masquer cette erreur ni changer de modèle sans accord.

Les réponses et annulations natives ne sont pas atomiques. Une seule décision
terminale est prise par un arbitre local : la première décision **traitée**
gagne. Un refus cliqué avant la fin mais traité après l'expiration peut donc être
ignoré. Le formulaire est ensuite annulé de manière ciblée ; une panne peut le
laisser affiché. Les réponses et délais tardifs ne modifient jamais le palier.
Les propositions d'une même session sont coordonnées afin d'éviter doubles
questions et décisions contradictoires ; les sessions restent indépendantes.

## Intégration et état

- Le contexte plugin ne fournit pas directement les formulaires. Pour le service
  partagé, utiliser le client public `@opencode/client` et `Service.discover` /
  `Service.headers`, puis vérifier que le serveur découvert est bien l'hôte du
  plugin avant toute mutation. Ne jamais journaliser les identifiants. Souscrire
  aux événements natifs de formulaire avant sa création ; filtrer par session et
  formulaire. La présentation de question via `metadata.kind = "question"` est
  vérifiée dans le code OpenCode 2.4.2, mais n'est pas une garantie générale de
  l'API.
- En `--standalone` standard, l'adresse et l'authentification du serveur privé
  ne sont pas fournies au plugin : ne pas se connecter par erreur à un autre
  service. La confirmation est alors indisponible et le palier courant est
  conservé. Un hôte SDK embarqué sans HTTP nécessiterait une intégration
  explicite de l'application, hors de ce périmètre.
- L'attente du formulaire, son délai et l'application restent liés à l'exécution
  active et à son interruption. Après arrêt ou rechargement, invalider les
  anciennes propositions et nettoyer leurs formulaires au mieux ; une ancienne
  échéance ne devient jamais un accord après redémarrage.
- L'identité du palier courant doit suivre le palier effectivement appliqué,
  pas seulement un index susceptible de changer après réordonnancement de la
  configuration. Conserver par session les métadonnées nécessaires à sa reprise,
  sans prompts ni sorties d'outil. Un changement de configuration ne doit pas
  produire une substitution silencieuse. Si le palier précédent ne peut pas
  être retrouvé ou utilisé lors d'une reprise, signaler la situation et ne pas
  appliquer un autre palier sans confirmation.
- Conserver les protections existantes de validation, de capacité et d'erreurs.
  Le journal reste limité aux métadonnées ; distinguer proposition, décision,
  application et erreur sans inclure le contenu des messages.

## Vérification et documentation

- Tests du routeur : premier choix, montées et descentes, variantes, forçage,
  absence de confirmation quand rien ne change, modes `shadow` et `off`, tâches
  automatiques, refus malgré budget ou capacité, reprise et modifications de
  configuration. Vérifier la compatibilité des anciens fichiers de config.
- Tests du cycle formulaire : réponse, fermeture, délai, arbitrage en course,
  arrêt, rechargement, erreur réseau, autre serveur, plusieurs sessions et
  absence de mutation tardive. Tester le nettoyage ciblé et documenter son
  caractère best effort.
- Tests des notifications et résumés : bon destinataire, regroupement par tour,
  pas de doublon inutile, absence du résumé dans tous les contextes modèle et
  dans le classifieur, pas de nouveau tour ni de perturbation lors d'une demande
  concurrente. Tester les paquets GUI et TUI et leurs exports.
- Vérification interactive avec Desktop, web et terminal sur OpenCode 2.4.2 :
  affichage, réponse au formulaire, délai et arrêt. Ne pas présenter ces essais
  comme effectués s'ils sont impossibles dans l'environnement de développement.
- Mettre à jour `README.md` et `README.fr.md`, reconstruire le bundle GUI suivi
  par le dépôt, et documenter les limites : résumé différé, formulaire
  indépendant de l'auto-approbation, service partagé, course au délai, risque
  de dépassement du budget et dépendance aux API expérimentales.

## Hors périmètre

Modification d'OpenCode, panneau web additionnel, confirmation de permission
native, réglage d'un délai personnalisable, routage multi-fournisseurs,
réessai automatique et récupération de secrets par des moyens non documentés.
