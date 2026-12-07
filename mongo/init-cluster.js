// ------------------------------------------------------------------
// Configuration du cluster shardé, exécutée par le conteneur mongo-init
// à travers le routeur mongos1 (authentifié en root).
//
//   1. ajoute les deux shards au cluster,
//   2. active le sharding sur la base de l'application,
//   3. sharde les collections volumineuses sur { companyId: "hashed" },
//   4. crée le compte applicatif (droits limités à la base taskhive).
//
// Idempotent : relancé à chaque « docker compose up », il ne refait que ce
// qui manque. (Boucles écrites en ligne : mongosh ne rattrape pas toujours
// une erreur levée dans une fonction passée en paramètre.)
// ------------------------------------------------------------------

const dbName = process.env.MONGO_DB_NAME || 'taskhive';
const shards = (process.env.SHARDS || '').split(';').map((s) => s.trim()).filter(Boolean);
const appUser = process.env.MONGO_APP_USERNAME;
const appPwd = process.env.MONGO_APP_PASSWORD;
const SHARD_KEY = { companyId: 'hashed' };
// companies reste non shardée (petite collection, index unique sur slug)
const SHARDED_COLLECTIONS = ['users', 'projects', 'tasks', 'activities'];
const log = (msg) => print(`[init-cluster] ${msg}`);

// 1. Shards
const known = new Set(db.adminCommand({ listShards: 1 }).shards.map((s) => s._id));
for (const spec of shards) {
  const name = spec.split('/')[0];
  if (known.has(name)) {
    log(`shard ${name} déjà présent`);
    continue;
  }
  let ok = false;
  for (let i = 0; i < 60 && !ok; i += 1) {
    try {
      ok = db.adminCommand({ addShard: spec, name }).ok === 1;
    } catch (e) {
      log(`ajout du shard ${name} : nouvel essai (${e.message})`);
    }
    if (!ok) sleep(2000);
  }
  if (!ok) throw new Error(`impossible d'ajouter le shard ${name}`);
  log(`shard ${name} ajouté (${spec})`);
}

// 2. Sharding de la base
db.adminCommand({ enableSharding: dbName });

// 3. Collections shardées
const app = db.getSiblingDB(dbName);
const config = db.getSiblingDB('config');
for (const coll of SHARDED_COLLECTIONS) {
  const ns = `${dbName}.${coll}`;
  const meta = config.collections.findOne({ _id: ns });
  if (meta && meta.key && !meta.unsplittable) {
    log(`${ns} déjà shardée`);
    continue;
  }
  // L'index de la clé de sharding doit exister (collection vide ou données de la partie I)
  app.getCollection(coll).createIndex(SHARD_KEY);
  const res = db.adminCommand({ shardCollection: ns, key: SHARD_KEY });
  if (res.ok !== 1) throw new Error(`sharding de ${ns} : ${JSON.stringify(res)}`);
  log(`${ns} shardée sur { companyId: "hashed" }`);
}

// 4. Compte de l'application : lecture/écriture et administration de SA base uniquement
if (appUser && appPwd) {
  const adminDb = db.getSiblingDB('admin');
  const roles = [{ role: 'readWrite', db: dbName }, { role: 'dbAdmin', db: dbName }];
  if (adminDb.getUser(appUser)) {
    adminDb.updateUser(appUser, { pwd: appPwd, roles });
    log(`compte applicatif "${appUser}" mis à jour`);
  } else {
    adminDb.createUser({ user: appUser, pwd: appPwd, roles });
    log(`compte applicatif "${appUser}" créé`);
  }
}

// Résumé
for (const s of db.adminCommand({ listShards: 1 }).shards) log(`shard ${s._id} : ${s.host}`);
log('cluster prêt');
