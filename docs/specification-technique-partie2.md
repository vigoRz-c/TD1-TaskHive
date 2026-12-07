# TaskHive, spécification technique : partie II

TD1 R5 « Nouveaux paradigmes de bases de données » : haute disponibilité et montée en charge.

Réalisé par Loïc Restout et Léanne Basin (BUT 3).

## 1. Objectif

TaskHive devient une scaleup : plus d'entreprises, plus d'utilisateurs, et un service qui doit tenir en cas de panne. La partie II remplace le serveur MongoDB unique de la partie I par un **cluster MongoDB répliqué et shardé**, sans changer les fonctionnalités de l'application.

| Besoin | Réponse |
|---|---|
| Haute disponibilité | Chaque shard et les serveurs de configuration forment un **replica set de 3 nœuds**. Si le Primary tombe, les deux autres élisent un nouveau Primary automatiquement. |
| Montée en charge | Les données sont réparties sur **2 shards** selon l'entreprise (`companyId`). Ajouter un shard augmente la capacité sans toucher au code. |
| Point d'entrée unique | L'application ne parle qu'aux **routeurs `mongos`**, qui envoient chaque requête au bon shard. |
| Métadonnées du cluster | Un replica set de **serveurs de configuration** stocke la liste des shards, la répartition des données (chunks) et les comptes. |

## 2. Architecture des serveurs

![Architecture du cluster : le navigateur appelle l'application, qui passe par deux routeurs mongos ; les mongos lisent les métadonnées sur le replica set de configuration et routent les requêtes vers les deux shards, chacun répliqué sur trois nœuds](img/architecture-cluster.svg)

Tout tourne dans Docker Compose (`compose.yml`), soit 14 conteneurs :

| Conteneur(s) | Rôle | Processus | Port | Volume |
|---|---|---|---|---|
| `cfg1`, `cfg2`, `cfg3` | Serveurs de configuration, replica set `cfgRS` | `mongod --configsvr` | 27019 | `cfgN-data` |
| `s1a`, `s1b`, `s1c` | Shard 1, replica set `shard1RS` | `mongod --shardsvr` | 27018 | `s1x-data` |
| `s2a`, `s2b`, `s2c` | Shard 2, replica set `shard2RS` | `mongod --shardsvr` | 27018 | `s2x-data` |
| `mongos1`, `mongos2` | Routeurs, seuls points d'entrée de l'application | `mongos` | 27017 | aucun (sans état) |
| `mongo-keyfile` | Usage unique : génère la clé d'authentification interne | `bash` | aucun | `mongo-keyfile` |
| `mongo-init` | Usage unique : ajoute les shards, sharde les collections, crée le compte applicatif | `mongosh` | aucun | aucun |
| `app` | Application TaskHive (inchangée) | `node` | 3000 | aucun |

Choix de dimensionnement :

- **3 nœuds par replica set** : c'est le minimum pour qu'une élection reste possible après la perte d'un nœud (la majorité de 3 est 2). Avec 2 nœuds, la perte d'un seul bloquerait les écritures.
- **3 serveurs de configuration** : sans eux, aucun `mongos` ne sait où sont les données. Ils sont donc répliqués comme les shards.
- **2 `mongos`** : un routeur ne stocke rien, mais s'il est seul, c'est un point unique de panne. L'URI de l'application liste les deux et le driver bascule si l'un tombe.
- Chaque `mongod` est limité à 256 Mo de cache WiredTiger (`--wiredTigerCacheSizeGB 0.25`) : les 11 processus MongoDB tiennent ainsi sur un poste de développement.

## 3. Flux réseaux

Deux réseaux Docker séparent les flux :

- `frontend` : le navigateur vers l'application (port 3000 publié) et le poste local vers `mongos1` (port 27017 publié **uniquement sur 127.0.0.1**, pour Compass).
- `backend` : tout le trafic MongoDB. Il est déclaré `internal: true`, donc aucun conteneur MongoDB n'a accès à Internet et aucun port de shard ou de serveur de configuration n'est joignable depuis l'extérieur.

| Source | Destination | Port | Contenu |
|---|---|---|---|
| Navigateur | `app` | 3000 (HTTP) | API REST JSON + interface web, jeton JWT |
| `app` | `mongos1`, `mongos2` | 27017 | Toutes les requêtes de l'application (driver MongoDB, compte `taskhive-app`) |
| `mongos1/2` | `cfg1..3` | 27019 | Lecture des métadonnées : shards, chunks, comptes |
| `mongos1/2` | `s1a..c`, `s2a..c` | 27018 | Requêtes routées vers le shard qui possède les données |
| Primary → Secondary (dans chaque replica set) | membres du même replica set | 27018 / 27019 | Réplication : les Secondary copient l'oplog du Primary |
| Tous les membres d'un replica set | membres du même replica set | 27018 / 27019 | Heartbeats toutes les 2 s, votes lors d'une élection |
| Shards | `cfg1..3` | 27019 | Mise à jour des métadonnées (déplacement de chunks par le balancer) |
| `mongo-init` | `mongos1` | 27017 | Configuration du cluster au démarrage |
| Poste local | `mongos1` | 127.0.0.1:27017 | Administration (Compass, mongosh) |

Toutes les connexions entre membres du cluster sont authentifiées par une **keyFile** commune (voir section 7).

## 4. Réplication

Chaque replica set a un **Primary**, qui reçoit les écritures, et deux **Secondary**, qui rejouent son journal d'opérations (oplog).

| Réglage | Valeur | Effet |
|---|---|---|
| Write concern (défaut MongoDB 8) | `w: "majority"` | Une écriture est confirmée quand 2 nœuds sur 3 l'ont reçue : elle survit à la perte du Primary. |
| `electionTimeoutMillis` | 5000 (défaut : 10000) | Un Primary silencieux pendant 5 s est remplacé. Le délai est réduit pour une reprise plus rapide, sans descendre trop bas, ce qui provoquerait des élections inutiles. |
| `retryWrites=true` (URI) | activé | Une écriture coupée par une élection est rejouée une fois par le driver, sans erreur pour l'utilisateur. |
| `readPreference=primaryPreferred` (URI) | activé | Les lectures vont au Primary. Pendant l'élection, elles passent aux Secondary au lieu d'échouer. |
| `serverSelectionTimeoutMS` | 15000 | Le driver attend la fin d'une élection avant de renvoyer une erreur. |

**Reprise sans intervention.** Quand le Primary d'un shard tombe, les deux Secondary ne reçoivent plus ses heartbeats. Au bout de 5 s, l'un se présente, obtient la majorité (2 votes sur 3) et devient Primary. Les `mongos` surveillent les replica sets : ils envoient aussitôt les requêtes au nouveau Primary. L'application garde la même URI et ne redémarre pas. Quand l'ancien Primary revient, il redevient Secondary et rattrape les écritures manquées depuis l'oplog.

## 5. Sharding

### 5.1 Clé de sharding : `{ companyId: "hashed" }`

Les collections `users`, `projects`, `tasks` et `activities` sont shardées sur le **hash de `companyId`**.

**Pourquoi `companyId` ?**

1. **Toutes les requêtes filtrent sur `companyId`.** C'est la règle d'isolation multi-entreprise de la partie I (`lib/tenant.js`) : un utilisateur ne voit que les données de son entreprise. Avec cette clé, `mongos` envoie chaque requête à **un seul shard** (*targeted query*) au lieu de les interroger tous (*scatter-gather*). Les tests le montrent : `find({ companyId, status })` est routé en `SINGLE_SHARD`.
2. **Les données d'une entreprise restent ensemble.** Un tableau Kanban (projet + tâches + journal) est lu sur un seul shard, sans jointure entre serveurs.
3. **Les index existants restent valables.** Tous les index commencent déjà par `companyId`. L'index unique `{ companyId, email }` des utilisateurs reste possible, car il commence par la clé de sharding (MongoDB n'accepte un index unique sur une collection shardée que dans ce cas).
4. **Cardinalité suffisante.** Il y a autant de valeurs que d'entreprises, et ce nombre augmente avec la croissance de la scaleup.

**Pourquoi hachée plutôt que par intervalle ?** Les `companyId` sont des ObjectId, croissants dans le temps. Avec une clé par intervalle, toutes les nouvelles entreprises arriveraient dans le dernier chunk, donc sur le même shard (*hot spot* d'écriture). Le hachage disperse uniformément les entreprises, anciennes comme nouvelles. On perd les requêtes par intervalle de `companyId`, mais l'application n'en fait aucune : elle cherche toujours une entreprise précise.

**Clés écartées :**

| Clé | Problème |
|---|---|
| `_id` (haché) | Répartition parfaite, mais les tâches d'une même entreprise seraient dispersées : chaque requête de l'application irait sur tous les shards. |
| `projectId` | Les requêtes « Mes tâches » et « Équipe » ne filtrent pas sur `projectId` : elles deviendraient des requêtes sur tous les shards. `users` n'a pas de `projectId`. |
| `{ companyId: 1 }` (intervalle) | *Hot spot* sur le dernier shard, voir ci-dessus. |
| `createdAt` | Croissante : toutes les écritures sur le même shard. |

**Limite connue :** une très grosse entreprise ne peut pas être répartie sur plusieurs shards, car toutes ses données ont la même valeur de clé. Si ce cas apparaissait, on passerait à une clé composée `{ companyId: "hashed", _id: 1 }` pour `tasks` et `activities` (les requêtes resteraient ciblées par `companyId`).

### 5.2 Collection `companies`

`companies` n'est pas shardée. Elle contient un petit document par entreprise et un index unique sur `slug`, qui est incompatible avec une clé `companyId`. Elle reste sur le **shard primaire** de la base, lui-même répliqué : elle est donc aussi protégée contre les pannes.

### 5.3 Répartition initiale et balancer

Comme les collections sont shardées vides avec une clé hachée, MongoDB crée d'emblée un chunk par shard. Les données se répartissent dès la première insertion, sans migration. Le **balancer** (actif par défaut) déplace ensuite des chunks si un shard devient trop chargé, par exemple après l'ajout d'un troisième shard.

## 6. Démarrage entièrement automatisé

`docker compose up -d --build` suffit. Les dépendances `depends_on` (avec les conditions `service_healthy` et `service_completed_successfully`) imposent l'ordre :

1. **`mongo-keyfile`** écrit une clé aléatoire de 756 octets (droits `400`, propriétaire `mongodb`) dans un volume partagé, seulement si elle n'existe pas encore.
2. **Les 9 `mongod`** démarrent avec `mongo/node-entrypoint.sh`. Sur le premier nœud de chaque replica set (`cfg1`, `s1a`, `s2a`), `mongo/init-replicaset.js` :
   - initie le replica set avec ce seul nœud, qui devient Primary ;
   - crée le compte administrateur via la *localhost exception* (MongoDB autorise une connexion locale tant qu'aucun compte n'existe, ce qui ferme ensuite cette exception) ;
   - s'authentifie et ajoute les deux autres membres.

   Un nœud est déclaré sain quand on peut s'y authentifier et qu'il est Primary ou Secondary.
3. **`mongos1` et `mongos2`** démarrent quand les 3 serveurs de configuration sont sains.
4. **`mongo-init`** exécute `mongo/init-cluster.js` à travers `mongos1` : ajout des deux shards, activation du sharding, sharding des 4 collections, création du compte `taskhive-app`.
5. **`app`** démarre une fois `mongo-init` terminé avec succès. Elle crée les validateurs `$jsonSchema` et les index (code de la partie I, inchangé), puis insère les **fixtures** : kodexa, fumosolution et 30 entreprises générées (`SEED_EXTRA_COMPANIES`), soit 32 entreprises, 131 utilisateurs, 65 projets et 499 tâches.

Tous les scripts sont **idempotents** : à un redémarrage (`docker compose up -d` sur des volumes existants), ils constatent que tout est déjà en place et ne refont rien. Démarrage complet mesuré : **environ 35 s** sur un poste de développement, images déjà téléchargées.

## 7. Sécurité

- **Authentification interne (keyFile)** : un nœud qui n'a pas la clé ne peut pas rejoindre le cluster. La keyFile active aussi le contrôle d'accès pour les clients.
- **Deux comptes** :
  - `taskhive` (root), pour l'administration et l'initialisation ;
  - `taskhive-app`, utilisé par l'application, limité à `readWrite` et `dbAdmin` sur la seule base `taskhive`. Il ne peut ni modifier le cluster ni lire d'autres bases.
- **Réseau** : le réseau `backend` est interne, sans accès Internet. Seuls le port 3000 de l'application et le port 27017 de `mongos1`, ce dernier uniquement en local, sont publiés.
- Tous les processus MongoDB tournent avec l'utilisateur `mongodb` (uid 999), jamais root. L'application garde son utilisateur non-root et `no-new-privileges`.
- Les identifiants sont dans `config.env` (valeurs de développement à changer en production). La keyFile est générée au premier démarrage et n'est jamais versionnée.

## 8. Ce qui change dans l'application

Les fonctionnalités sont strictement les mêmes. Le passage au cluster est transparent pour le code :

| Fichier | Modification |
|---|---|
| `config.env` | `MONGO_URI` pointe vers les deux `mongos`, avec `retryWrites` et `readPreference=primaryPreferred`. Ajout du compte applicatif et de `SEED_EXTRA_COMPANIES`. |
| `src/seed.js`, `src/config.js`, `src/server.js` | Génération d'entreprises de démonstration supplémentaires, pour que la répartition entre shards soit visible. |
| `compose.yml`, `mongo/` | Nouvelle infrastructure (sections 2 à 6). |

Les requêtes, les index, les validateurs et l'isolation par `companyId` de la partie I fonctionnent tels quels à travers `mongos`. Les `$lookup` des routes `projects` et `tasks` sont pris en charge sur des collections shardées depuis MongoDB 5.1.

## 9. Évolutions possibles

- **Ajouter un shard** : déclarer `s3a..s3c` dans `compose.yml` et les ajouter à la variable `SHARDS` de `mongo-init`. Le balancer leur transfère ensuite des chunks sans interruption.
- **Plusieurs instances de l'application** : l'authentification JWT est sans état (partie I), donc on peut placer plusieurs conteneurs `app` derrière un répartiteur de charge.
- **Production** : chiffrer les connexions (TLS), répartir les membres d'un même replica set sur des machines ou zones différentes (ici, tout est sur un seul hôte Docker : la tolérance aux pannes porte sur les processus, pas sur la machine), sauvegarder chaque shard et la configuration.
