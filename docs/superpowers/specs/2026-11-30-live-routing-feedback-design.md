# Design — Retour utilisateur sur le routage

Date : 2026-11-30

Statut : approuvée le 2026-11-30 ; amendée le 2026-12-01 selon décision utilisateur

## Objectif

Rendre visibles le modèle et le palier choisis, ainsi que leurs changements,
dans OpenCode Desktop et terminal. Permettre en option de confirmer les
changements, sans modifier OpenCode ni ajouter de panneau. Le web autonome ne
reçoit pas de notification informative du routeur.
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

Le web autonome ne charge pas les extensions GUI ; en mode information, il ne
reçoit donc ni toast ni résumé conversationnel. En mode confirmation, le
formulaire natif de changement reste affiché par les clients OpenCode qui
prennent en charge les formulaires, y compris le web ; cela ne constitue pas un
flux d'information sur les décisions qui ne changent pas le palier.

Décision de sécurité : ne pas injecter de résumé dans la conversation. Une
analyse statique du chemin OpenCode 2.4.2 indique qu'un `session.prompt` avec
`delivery: "steer"` peut être admis dans l'inbox après `session.wait`, puis
entraîner une étape modèle lorsque la réponse en cours se termine. La
reproduction runtime n'a pas été exécutée ; la possibilité de livraison sûre
n'est donc pas établie. Tout autre mécanisme de notification web est hors de
cette conception et nécessitera une nouvelle étude approuvée.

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
- « Appliqué » désigne ici le modèle sélectionné par Tier Router dans son hook
  de résolution ; cela ne prouve ni son exécution ni le choix final après les
  hooks ou plugins suivants. L'identité du palier courant suit cette sélection,
  pas seulement un index susceptible de changer après réordonnancement de la
  configuration. Conserver par session les métadonnées nécessaires à sa reprise,
  sans prompts ni sorties d'outil. Un changement de configuration ne doit pas
  produire une substitution silencieuse. Si le palier précédent ne peut pas
  être retrouvé lors d'une reprise, signaler la situation et ne pas sélectionner
  un autre palier sans confirmation.
- Conserver les protections existantes de validation, de capacité et d'erreurs.
  Le journal reste limité aux métadonnées ; distinguer proposition, décision,
  sélection par Tier Router et erreur sans inclure le contenu des messages.
- Une interruption ou un crash entre l'intention durable `applying` et le
  checkpoint durable de sélection laisse un état ambigu qui bloque les
  transitions suivantes ; ne jamais le convertir en sélection ou refus supposé.
- Échec de stockage après le checkpoint final : l'état durable valide fait
  autorité. Si l'écriture de sélection a commité puis rejette et que la
  restauration d'`applying` échoue elle aussi, la reprise considère `selected`
  comme la sélection du routeur et non comme un état ambigu. Seul un état
  durable `applying` bloque. Compromis assumé (arbitrage utilisateur du
  2026-12-01) : il évite un blocage définitif quand la restauration du marqueur
  conservateur est impossible, sans prétendre prouver l'exécution ni le modèle
  final après les autres hooks.

## Vérification et documentation

- Tests du routeur : premier choix, montées et descentes, variantes, forçage,
  absence de confirmation quand rien ne change, modes `shadow` et `off`, tâches
  automatiques, refus malgré budget ou capacité, reprise et modifications de
  configuration. Vérifier la compatibilité des anciens fichiers de config.
- Tests du cycle formulaire : réponse, fermeture, délai, arbitrage en course,
  arrêt, rechargement, erreur réseau, autre serveur, plusieurs sessions et
  absence de mutation tardive. Tester le nettoyage ciblé et documenter son
  caractère best effort.
- Tests des notifications : bon destinataire par session, contenu du toast,
  absence de doublon pour un palier inchangé, fermeture/désabonnement et
  reconnexion. Vérifier les exports GUI et TUI et l'absence de publication de
  message conversationnel.
- Vérification interactive avec Desktop et terminal sur OpenCode 2.4.2 : toasts,
  réponse au formulaire, délai et arrêt. Vérifier également dans le web que le
  formulaire natif de confirmation fonctionne, et qu'en mode information aucun
  toast ou résumé n'est publié. Ne pas présenter ces essais comme effectués s'ils
  sont impossibles dans l'environnement de développement.
- Mettre à jour `README.md` et `README.fr.md`, reconstruire le bundle GUI suivi
  par le dépôt, et documenter les limites : absence de feedback informatif web,
  formulaire indépendant de l'auto-approbation, service partagé, course au délai,
  risque de dépassement du budget et dépendance aux API expérimentales.

## Hors périmètre

Résumé/message conversationnel, toast web, panneau web additionnel, modification
d'OpenCode, confirmation de permission native, réglage d'un délai
personnalisable, routage multi-fournisseurs, réessai automatique et récupération
de secrets par des moyens non documentés.
