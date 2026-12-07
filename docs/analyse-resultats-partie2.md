# TaskHive, analyse des résultats : partie II

Tests de réplication, de sharding et de panne du cluster MongoDB.

Réalisé par Loïc Restout et Léanne Basin (BUT 3).

Les tests sont automatisés dans `tests/tests.sh`. On les lance sur le cluster démarré avec `bash tests/tests.sh`, et les sorties complètes sont enregistrées dans `tests/resultats/`. Jeu de données : 32 entreprises, 131 utilisateurs, 65 projets, 499 tâches.

## 1. Démarrage automatique

`docker compose up -d --build` sur des volumes vides amène les 14 conteneurs à l'état attendu **en 34 s**, sans aucune commande manuelle :

- les 3 replica sets sont initialisés et ont chacun un Primary et 2 Secondary ;
- les 2 shards sont ajoutés au cluster et les 4 collections sont shardées ;
- l'application a inséré les fixtures et répond `{"status":"ok"}` sur `/health`.

Un second `docker compose up -d` sur les mêmes volumes ne refait rien : les journaux affichent « déjà initialisé », « shard déjà présent » et « déjà shardée ».

**Observation.** Le premier essai échouait : le nœud était bien devenu Primary, mais la connexion mongosh ouverte *avant* `rs.initiate` continuait à le voir comme un serveur isolé. Le script ouvre désormais une connexion neuve après l'initiation. Autre piège : mongosh ne rattrape pas une erreur levée dans une fonction passée en paramètre après un appel à la base. Les attentes sont donc écrites en boucles simples.

## 2. Réplication

**État des replica sets** (extrait de `tests/resultats/replication.txt`) :

```
shard1RS :
  s1a:27018    PRIMARY    en ligne   reçoit les écritures
  s1b:27018    SECONDARY  en ligne   copie depuis s1a:27018
  s1c:27018    SECONDARY  en ligne   copie depuis s1a:27018
```

**Même nombre de documents sur chaque membre** (lecture directe sur chaque nœud, sans passer par `mongos`) :

| Membre | users | projects | tasks | activities |
|---|---:|---:|---:|---:|
| s1a, s1b, s1c | 60 | 30 | 240 | 30 |
| s2a, s2b, s2c | 71 | 35 | 259 | 35 |

Chaque document existe donc en **3 exemplaires**, un par membre de son shard. Les serveurs de configuration sont répliqués de la même façon.

**Propagation d'une écriture.** Un document témoin est écrit via `mongos` avec `w: 1` (seul le Primary confirme), puis on le cherche sur chaque membre :

| Membre | Document visible après |
|---|---:|
| s1a (Primary) | 21 ms |
| s1b (Secondary) | 45 ms |
| s1c (Secondary) | 63 ms |

**Analyse.** La réplication est asynchrone mais quasi immédiate sur un même hôte : quelques dizaines de millisecondes. Ce délai justifie le write concern `majority` utilisé par défaut : l'application n'est confirmée qu'une fois l'écriture présente sur 2 nœuds, donc elle n'est pas perdue si le Primary tombe juste après. Un premier relevé utilisait le « retard » affiché par `replSetGetStatus` et donnait 10 s. C'était un artefact : un replica set inactif écrit une opération vide toutes les 10 s, et le statut ne voit les Secondary qu'au dernier heartbeat. La mesure directe ci-dessus est la bonne.

## 3. Sharding

**Répartition des documents** (extrait de `tests/resultats/sharding.txt`) :

| Collection | Total | shard1RS | shard2RS |
|---|---:|---:|---:|
| users | 131 | 60 (46 %) | 71 (54 %) |
| projects | 65 | 30 (46 %) | 35 (54 %) |
| tasks | 499 | 240 (48 %) | 259 (52 %) |
| activities | 65 | 30 (46 %) | 35 (54 %) |

Les entreprises se répartissent en **15 sur shard1RS et 17 sur shard2RS** (kodexa et fumosolution sont sur shard2RS). `companies`, non shardée, est sur shard1RS, le shard primaire de la base.

**Routage des requêtes** (`explain` à travers `mongos`) :

| Requête | Plan | Shards interrogés |
|---|---|---|
| `tasks.find({ companyId: <kodexa>, status: "todo" })` | `SINGLE_SHARD` | shard2RS |
| `tasks.find({ status: "todo" })` | `SHARD_MERGE` | shard1RS et shard2RS |

**Analyse.**

- La répartition est équilibrée (46 à 54 %) dès l'insertion, sans migration, grâce au hachage de `companyId`. Elle n'est pas exactement 50/50 parce qu'on répartit des *entreprises* et non des documents : avec 32 entreprises de tailles proches, l'écart est faible. Il diminuera quand le nombre d'entreprises augmentera.
- Les `companyId` sont des ObjectId générés à l'insertion, donc la liste exacte des entreprises de chaque shard change d'une installation à l'autre. La proportion reste proche de la moitié.
- Toutes les requêtes de l'application filtrent sur `companyId` (isolation multi-entreprise) : elles sont **ciblées sur un seul shard**. Seule une requête qui ne filtre pas sur `companyId` interroge tous les shards. C'est l'intérêt principal de cette clé : ajouter un shard augmente la capacité sans multiplier le travail de chaque requête.

## 4. Panne du Primary d'un shard

**Protocole** (`bash tests/tests.sh panne`) :

1. Trafic continu sur l'API, comme un utilisateur de kodexa : une création de tâche puis une lecture du tableau, toutes les 0,5 s pendant 40 s.
2. Au bout de 5 s, le **Primary du shard de kodexa est tué** (`docker compose kill`, SIGKILL : un arrêt brutal, pas un arrêt propre qui transmettrait le rôle).
3. On mesure la durée de l'élection, puis on relance l'ancien Primary.

Le test a été lancé deux fois :

| | Essai 1 | Essai 2 (`tests/resultats/panne.txt`) |
|---|---|---|
| Nœud tué | s2a | s2c |
| Nouveau Primary | s2c | s2b |
| Élection constatée | environ 9 s après la panne | environ 7 s après la panne |
| Requêtes pendant le test | 32 | 19 |
| Écritures réussies | 32 / 32 | 19 / 19 |
| Lectures réussies | 32 / 32 | 19 / 19 |
| Requête la plus lente | 1 écriture de 4,7 s | 1 écriture de 20,2 s |
| Autres requêtes | 130 à 320 ms | 120 à 220 ms |
| Redémarrage de l'application | aucun | aucun |

Extrait de l'essai 2 :

```
18:54:02.989 requête 5  écriture=201 (218 ms)    lecture=200 (177 ms)
18:54:03.129 PANNE : docker compose kill s2c
18:54:24.154 requête 6  écriture=201 (20221 ms)  lecture=200 (183 ms)
18:54:25.170 requête 7  écriture=201 (137 ms)    lecture=200 (146 ms)
```

**Retour de l'ancien Primary.** Relancé, s2c revient en **SECONDARY**, sans reprendre le rôle de Primary, et rattrape seul les écritures manquées : les 19 tâches créées pendant la panne sont présentes sur s2c comme via `mongos`.

**Analyse.**

- **Aucune erreur visible pour l'utilisateur et aucune intervention manuelle.** Toutes les requêtes ont abouti (code 201 ou 200), et l'application n'a été ni redémarrée ni reconfigurée. L'exigence du sujet est remplie.
- **Le coût de la panne est un délai, pas une erreur.** Seule l'écriture envoyée au moment du crash est ralentie. Elle part vers un Primary qui ne répond plus : `mongos` attend de trouver un nouveau Primary, puis rejoue l'opération sur celui-ci (`retryWrites`). Sa durée a varié d'un essai à l'autre : 4,7 s dans l'essai 1, 20 s dans l'essai 2. Elle dépend du moment exact du crash par rapport aux cycles de surveillance des replica sets par `mongos`. Nous n'avons pas isolé la cause exacte de cet écart ; d'autres essais seraient nécessaires pour la mesurer.
- **L'élection prend 5 à 7 s** : 5 s sans heartbeat (`electionTimeoutMillis`), plus le vote. Les durées mesurées par le script (7 à 9 s) incluent environ 1 à 2 s de détection par sondage via mongosh.
- **Les lectures n'ont pas été ralenties**, grâce à `readPreference=primaryPreferred` : pendant l'élection, elles sont servies par les Secondary restants.
- **L'autre shard n'est pas touché.** Les entreprises de shard1RS ne subissent aucun ralentissement : une panne ne concerne que la moitié des entreprises.

**Pistes d'amélioration.** Pour borner le cas des 20 s, on pourrait fixer un `maxTimeMS` sur les écritures, ou un délai d'expiration des connexions plus court entre `mongos` et les shards. On transformerait alors une longue attente en erreur rapide, que l'interface proposerait de réessayer. Nous avons préféré garder la garantie « aucune écriture perdue ni refusée ».

## 5. Panne d'un routeur mongos

`bash tests/tests.sh routeur` tue `mongos1` puis interroge l'API pendant 8 s. Les 8 requêtes répondent `200` en 10 à 21 ms : le driver Node.js, qui connaît les deux routeurs par l'URI, envoie tout vers `mongos2` sans délai visible. Le seul effet de cette panne est que l'accès local par Compass (port publié par `mongos1`) est coupé tant que `mongos1` est arrêté.

## 6. Bilan

| Exigence du sujet | Démonstration | Résultat |
|---|---|---|
| Fonctionnement de l'application sur la nouvelle infrastructure | Connexion, tableaux, « Mes tâches », équipe et entreprise répondent `200` à travers `mongos` | Conforme |
| Plusieurs copies des données | Comptes identiques sur les 3 membres de chaque shard ; écriture propagée en moins de 70 ms | Conforme |
| Répartition effective entre les shards | 46 à 54 % des documents par shard, requêtes ciblées sur un seul shard | Conforme |
| Reprise automatique après la perte d'un Primary | 100 % des requêtes réussies, nouveau Primary élu en 5 à 7 s, aucune intervention | Conforme |
| Automatisation complète | Cluster prêt en 34 s après `docker compose up -d --build` | Conforme |

Limite à garder en tête : tous les conteneurs tournent sur la même machine. Les tests prouvent la tolérance à la panne d'un *processus* MongoDB, pas celle d'un serveur physique. En production, les trois membres de chaque replica set seraient placés sur trois machines différentes.
