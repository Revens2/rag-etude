# chatgpt-web-mcp

Collecte ChatGPT Web vers ConvIA, sur le VPS Etude. **Lecture seule cote ChatGPT** :
le service n envoie jamais de message, ne cree, ne renomme, ne deplace, n archive
et ne supprime rien.

## Chaine

    ChatGPT Web
      -> navigateur persistant (chatgpt-web-browser.service, proprietaire unique du profil)
      -> chatgpt-web-mcp (inventaire, filtres, etat)
      -> spool d ecriture du vault (adr/0020)
      -> Google Drive -> miroir -> convia-queue
      -> source `chatgpt-web` -> pending_analysis -> LLM Wiki / RAG

Le MCP ne monte **aucune seconde pile HTTP** : toute lecture part d une page
authentifiee du navigateur. Aucun cookie n est exporte.

## Pourquoi pas d outbox maison

Le spool du vault est deja une outbox durable avec accuse de reception : une
intention deposee dans `queue/` finit dans `done/` (recu `ok`) ou `failed/`
(recu `echec`), et son `id` sert de cle d idempotence cote pousseur. En
construire une seconde donnerait deux sources de verite pour le meme fait --
« la note est-elle sur Drive » -- et c est exactement ce qui produit des doublons.

Une conversation n est donc `ACKED` que si le pousseur a confirme l ecriture,
jamais parce qu on l a recuperee.

## Fail-closed

- `scheduled_discriminators_confirmed: false` tant qu aucun champ distinguant
  une Scheduled Task n a ete **observe** sur des donnees reelles. Dans cet etat,
  **tout part en quarantaine** : aucune tache planifiee ne peut entrer en silence.
- `project_denylist_settled: false` tant que le Project banni n a pas ete designe.
  Les conversations appartenant a un Project attendent en quarantaine.
- L absence d un champ inconnu ne prouve jamais « ce n est pas une tache planifiee ».

## Ordre des filtres

Structurel d abord, pertinence ensuite. Une Scheduled Task tres technique reste
exclue. Un fil majoritairement technique est conserve **entier**, meme s il
contient des passages personnels ; l inverse est exclu entier. On ne decoupe
jamais un transcript.

## Commandes

    node src/cli.js doctor          # diagnostic maillon par maillon
    node src/cli.js status          # compteurs, dernier run
    node src/cli.js browser-status
    node src/cli.js login           # ouvre la page de connexion
    node src/cli.js probe           # reteste l acces a chatgpt.com
    node src/cli.js discovery       # endpoints JSON reellement observes
    node src/cli.js projects
    node src/cli.js ban-project <id>
    node src/cli.js sync-now [--fixture] [--backfill] [--from-start]
    node src/cli.js acks
    node src/cli.js rollback

## Connexion / reconnexion

Aucun mot de passe ni code 2FA n est jamais demande dans un terminal ou un chat.
La connexion se fait a la main, dans le navigateur du VPS, via un affichage
distant temporaire et prive.

1. Sur le VPS :

       sudo -u chatgptmcp node /opt/chatgpt-web-mcp/src/cli.js login

2. Depuis le PC, tunnel SSH vers le serveur X virtuel (aucun port n est expose) :

       ssh -L 5900:127.0.0.1:5900 vps-etude

   puis lancer `x11vnc -display :99 -localhost -rfbport 5900 -nopw` **le temps de
   la connexion seulement**, et s y connecter sur `127.0.0.1:5900`.

3. Se connecter normalement, resoudre le challenge s il y en a un.

4. Verifier :

       sudo -u chatgptmcp node /opt/chatgpt-web-mcp/src/cli.js probe

   L etat doit passer a `READY`.

5. **Arreter x11vnc.** Aucun acces graphique ne doit rester ouvert.

Etats possibles : `READY`, `AUTH_REQUIRED`, `CHALLENGE_REQUIRED`,
`CLOUDFLARE_BLOCKED`, `UI_CHANGED`, `ERROR`.

## Aucun contournement

Pas de proxy residentiel, pas de rotation d IP, pas de furtivite anti-bot, pas de
resolution automatique de CAPTCHA, pas d extraction de cookies. Un challenge se
resout a la main ou pas du tout.

## Planification

`chatgpt-web-sync.timer` : `:20` de 00 a 03 et de 08 a 23, **Europe/Paris**
(fuseau ecrit explicitement dans l unite : l horloge du VPS est en UTC). Aucun
jitter. Rien entre 04:20 et 07:20.

Budget de 7 minutes : a `:27` la collecte cesse de prendre de nouveaux elements,
termine l element courant, checkpointe et sort, pour ne pas gener l entretien
ConvIA de `:30`.

Un verrou unique couvre le timer, `chatgpt_sync_start`, le backfill et toute
sync manuelle.

## Rollback

    sudo systemctl disable --now chatgpt-web-sync.timer
    sudo systemctl stop chatgpt-web-mcp.service chatgpt-web-browser.service
    sudo systemctl disable chatgpt-web-mcp.service chatgpt-web-browser.service

Les 8 sources ConvIA historiques, le RAG et l entretien de `:30` ne sont pas
touches. La base, le profil et la quarantaine sont conserves pour diagnostic.
