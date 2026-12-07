# TaskHive, gestion de projet SaaS (TD1 R5)

Outil de gestion de projet multi-entreprises (inspiré de Trello / Notion / ClickUp) : entreprises, utilisateurs, projets, tâches et tableau Kanban.

Réalisé par **Loïc Restout** ([@vigoRz-c](https://github.com/vigoRz-c)) et
**Léanne Basin** ([@leannebasin](https://github.com/leannebasin)) (BUT 3).

Stack : **Node.js 22 + Express 5 + MongoDB 8**, le tout lancé par **Docker Compose**.

**Partie II** : la base tourne sur un **cluster MongoDB répliqué et shardé** (3 serveurs de configuration, 2 shards de 3 nœuds, 2 routeurs `mongos`), entièrement configuré au démarrage. Les fonctionnalités de l'application sont inchangées.

## Livrables

| Livrable | Fichier |
|---|---|
| Spécification technique | [rendu/1 - Specification technique.pdf](<rendu/1 - Specification technique.pdf>) |
| Spécification fonctionnelle | [rendu/2 - Specification fonctionnelle.pdf](<rendu/2 - Specification fonctionnelle.pdf>) |
| Partie II : spécification technique (serveurs, flux réseaux, clé de sharding) | [rendu/3 - Specification technique partie 2.pdf](<rendu/3 - Specification technique partie 2.pdf>) ([source](docs/specification-technique-partie2.md)) |
| Partie II : analyse des résultats (réplication, sharding, panne) | [rendu/4 - Analyse des resultats partie 2.pdf](<rendu/4 - Analyse des resultats partie 2.pdf>) ([source](docs/analyse-resultats-partie2.md)) |

Pour lancer l'application : cloner le dépôt, puis exécuter `docker compose up -d --build` à sa racine.

## Prérequis

Docker et Docker Compose, rien d'autre.

## Démarrage

À la racine du projet :

```bash
docker compose up -d --build
```

Puis ouvrir **http://localhost:3000**.

Le premier démarrage télécharge les images et installe les dépendances dans l'image Docker (1 à 2 minutes). Ensuite, **aucune commande manuelle** n'est nécessaire, tout s'enchaîne seul (environ 35 s) :

1. `mongo-keyfile` génère la clé d'authentification interne du cluster ;
2. les 9 `mongod` démarrent ; le premier nœud de chaque replica set (`cfg1`, `s1a`, `s2a`) l'initialise, crée le compte administrateur et ajoute les deux autres membres ;
3. les routeurs `mongos1` et `mongos2` démarrent ;
4. `mongo-init` ajoute les deux shards, sharde les collections sur `{ companyId: "hashed" }` et crée le compte de l'application ;
5. `app` crée les validateurs et les index, puis insère les données de démonstration (32 entreprises).

Vérifier que tout tourne :

```bash
docker compose ps                    # tous les services « healthy », mongo-keyfile et mongo-init « Exited (0) »
curl http://localhost:3000/health    # {"status":"ok"}
docker compose logs mongo-init       # ... cluster prêt
```

## Architecture (partie II)

| Conteneurs | Rôle | Port |
|---|---|---|
| `cfg1`, `cfg2`, `cfg3` | Serveurs de configuration (replica set `cfgRS`) | 27019 |
| `s1a`, `s1b`, `s1c` | Shard 1 (replica set `shard1RS`) | 27018 |
| `s2a`, `s2b`, `s2c` | Shard 2 (replica set `shard2RS`) | 27018 |
| `mongos1`, `mongos2` | Routeurs : seuls points d'entrée de l'application | 27017 |
| `app` | Application | 3000 |

Les conteneurs MongoDB sont sur un réseau Docker interne, sans accès à Internet. Seuls `app` (port 3000) et `mongos1` (`127.0.0.1:27017`, pour Compass) sont accessibles depuis la machine. Le détail est dans la [spécification technique de la partie II](docs/specification-technique-partie2.md).

## Tests de réplication, de sharding et de panne

Cluster démarré, depuis la racine du projet (bash et curl : Linux, macOS ou Git Bash sous Windows) :

```bash
bash tests/tests.sh               # tous les tests
bash tests/tests.sh replication   # état des replica sets, copies identiques, propagation d'une écriture
bash tests/tests.sh sharding      # répartition des documents et des entreprises, routage des requêtes
bash tests/tests.sh panne         # tue le Primary d'un shard pendant un trafic continu sur l'API
bash tests/tests.sh routeur       # tue mongos1 : l'application continue par mongos2
```

Les sorties sont enregistrées dans `tests/resultats/`. On peut aussi provoquer une panne à la main :

```bash
docker compose kill s1a           # arrêt brutal d'un nœud : un Secondary est élu Primary en 5 à 7 s
docker compose start s1a          # le nœud revient en Secondary et rattrape les écritures manquées
```

## Comptes de démonstration

Mot de passe commun : **`demo1234`**

| Entreprise | Personne | Poste | Rôle dans l'application | E-mail |
|---|---|---|---|---|
| *(aucune : laisser l'identifiant vide)* | Admin plateforme | Administrateur de la plateforme | superadmin (toutes les entreprises) | admin@taskhive.test |
| `kodexa` | Loïc Restout | CEO | admin | loic.restout@kodexa.test |
| `kodexa` | Camille Perrin | Cheffe de projet | manager | camille.perrin@kodexa.test |
| `kodexa` | Nathan Leroy | Lead développeur | manager | nathan.leroy@kodexa.test |
| `kodexa` | Mathis Caron | Développeur | membre | mathis.caron@kodexa.test |
| `fumosolution` | Clément Lemaire | CEO | admin | clement.lemaire@fumosolution.test |
| `fumosolution` | Léanne Basin | Lead développeuse front-end | manager | leanne.basin@fumosolution.test |
| `fumosolution` | Louka Carpentier | Lead développeur back-end | manager | louka.carpentier@fumosolution.test |
| `fumosolution` | Loïc Restout | Développeur back-end | membre | loic.restout@fumosolution.test |
| `fumosolution` | Maxence Lepeuve | Administrateur bases de données | membre | maxence.lepeuve@fumosolution.test |
| `fumosolution` | Noa Arnould | Administrateur réseau | membre | noa.arnould@fumosolution.test |
| `fumosolution` | Raphael | Administrateur réseau | membre | raphael@fumosolution.test |

Hiérarchie des rôles : **admin** (CEO : gère l'entreprise et les comptes) > **manager** (chef d'équipe : crée et gère les projets) > **membre** (travaille sur les tâches de ses projets).

Se connecter avec `kodexa` puis avec `fumosolution` permet de vérifier l'**isolation** : chaque entreprise ne voit que ses données.
Loïc Restout a un compte distinct dans chacune des deux entreprises, avec un rôle différent (CEO chez Kodexa, développeur back-end chez Fumosolution).
Les postes de Fumosolution reprennent la répartition réelle des projets de l'équipe (Fumobilite, Fumotion, Fumovolution) et les parcours du BUT : développement (Léanne, Louka, Loïc), réseau (Noa, Raphael), bases de données (Maxence).
Fumovolution regroupe Clément, Léanne, Louka, Loïc et Maxence. Noa travaille sur un jeu de stratégie en ligne et Raphael sur l'infrastructure réseau, chacun dans son propre projet.
On peut aussi créer sa propre entreprise avec l'onglet « Créer une entreprise ».

## Utilisation

- **Tableau de bord** : projets avec leur avancement.
- **Projet** : tableau Kanban (À faire / En cours / En revue / Terminé). On fait glisser les cartes pour changer leur statut. Un clic sur une carte ouvre la tâche : modification, attribution, priorité, échéance, étiquettes, commentaires. Le journal d'activité est à droite.
- **Mes tâches** : les tâches qui me sont assignées, tous projets confondus.
- **Équipe** : gestion des utilisateurs (admin).
- **Entreprise** : statistiques, renommage, offre, suppression (admin).

## Configuration

Toute la configuration est dans **`config.env`**. Modifier ce fichier suffit : aucun changement de code n'est nécessaire.

| Variable | Description |
|---|---|
| `MONGO_URI` | Chaîne de connexion : les deux `mongos`, avec `retryWrites=true` et `readPreference=primaryPreferred` |
| `MONGO_DB_NAME` | Nom de la base (`taskhive`) |
| `MONGO_MAX_POOL_SIZE`, `MONGO_SERVER_SELECTION_TIMEOUT_MS` | Réglages du driver (15 s : laisse le temps à une élection) |
| `MONGO_INITDB_ROOT_USERNAME` / `_PASSWORD` | Compte administrateur du cluster, créé sur chaque replica set au premier lancement |
| `MONGO_APP_USERNAME` / `_PASSWORD` | Compte de l'application, limité à la base `taskhive` (créé par `mongo-init`) |
| `JWT_SECRET`, `JWT_EXPIRES_IN` | Secret et durée des sessions (**changer le secret en production**) |
| `SEED_DEMO` | `true` : crée les données de démonstration si la base est vide |
| `SEED_EXTRA_COMPANIES` | Nombre d'entreprises générées en plus de kodexa et fumosolution (30), pour répartir les données entre les shards |
| `SUPERADMIN_EMAIL`, `SUPERADMIN_PASSWORD_HASH` | Compte **administrateur de la plateforme** : il voit toutes les entreprises et peut entrer dans chacune. Il se connecte sur l'écran habituel avec son e-mail (l'identifiant d'entreprise n'est pas nécessaire). Seul le hash bcrypt du mot de passe est stocké. Pour en générer un : `docker compose exec app node -e "console.log(require('bcryptjs').hashSync('MOT_DE_PASSE', 12))"` |
| `PORT` | Port interne de l'application |

### Utiliser une autre base MongoDB

On modifie seulement `MONGO_URI` dans `config.env` (adresse du serveur, identifiants, options de connexion), puis on relance `docker compose up -d app` : l'application relit la configuration à son redémarrage. Le code n'a pas à changer.

## Commandes utiles

```bash
docker compose logs -f app                 # journaux de l'application
docker compose logs mongo-init cfg1 s1a s2a  # initialisation du cluster
docker compose exec mongos1 mongosh -u taskhive -p taskhive-dev-password --authenticationDatabase admin taskhive
#   puis : sh.status()   db.tasks.getShardDistribution()
docker compose down                        # arrêter (les données sont conservées)
docker compose down -v                     # arrêter ET effacer le cluster (tout est recréé au prochain démarrage)
```

Le cluster est aussi accessible depuis la machine hôte via `mongos1`, sur `127.0.0.1:27017` (MongoDB Compass), avec le même compte.

## Contenu du rendu

```
compose.yml                      cluster MongoDB (config servers, 2 shards, 2 mongos) + app
mongo/                           scripts d'initialisation des replica sets et du cluster
tests/                           tests de réplication, sharding et panne (+ résultats)
docs/                            sources des documents de la partie II (Markdown, schéma SVG)
Dockerfile                       image de l'application (multi-étapes, non-root)
config.env                       fichier de configuration
README.md                        ce fichier
package.json / package-lock.json dépendances Node.js
src/                             API (Express + driver MongoDB)
public/                          interface web (HTML/CSS/JS)
rendu/                           spécifications (PDF), partie II comprise
```

## API

API REST JSON sous `/api`. Le détail des routes est dans `rendu/1 - Specification technique.pdf` (section 7). Exemple :

```bash
TOKEN=$(curl -s -X POST localhost:3000/api/auth/login -H 'Content-Type: application/json' \
  -d '{"companySlug":"kodexa","email":"loic.restout@kodexa.test","password":"demo1234"}' | jq -r .token)
curl -s localhost:3000/api/projects -H "Authorization: Bearer $TOKEN"
```
