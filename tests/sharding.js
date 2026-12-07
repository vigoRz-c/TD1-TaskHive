// Test de sharding : répartition des données et routage des requêtes.
// Exécuté dans le conteneur mongos1 par tests/tests.sh.
const tdb = db.getSiblingDB('taskhive');
const cfg = db.getSiblingDB('config');
const COLLS = ['users', 'projects', 'tasks', 'activities'];

print('=== 1. Shards du cluster ===');
for (const s of db.adminCommand({ listShards: 1 }).shards) print(`  ${s._id.padEnd(9)} ${s.host}`);

print('\n=== 2. Clé de sharding et chunks par shard ===');
for (const c of COLLS) {
  const meta = cfg.collections.findOne({ _id: `taskhive.${c}` });
  const chunks = cfg.chunks.aggregate([{ $match: { uuid: meta.uuid } }, { $group: { _id: '$shard', n: { $sum: 1 } } }, { $sort: { _id: 1 } }]).toArray();
  print(`  ${c.padEnd(11)} clé ${JSON.stringify(meta.key)}  chunks : ${chunks.map((x) => `${x._id}=${x.n}`).join(', ')}`);
}
const companiesPrimary = cfg.databases.findOne({ _id: 'taskhive' }).primary;
print(`  companies   non shardée : stockée sur le shard primaire de la base (${companiesPrimary})`);

print('\n=== 3. Répartition des documents (getShardDistribution) ===');
for (const c of COLLS) {
  const stats = tdb.getCollection(c).aggregate([{ $collStats: { storageStats: {} } }]).toArray();
  const total = stats.reduce((n, s) => n + s.storageStats.count, 0);
  const parts = stats.sort((a, b) => a.shard.localeCompare(b.shard))
    .map((s) => `${s.shard}=${s.storageStats.count} (${Math.round((100 * s.storageStats.count) / total)} %)`);
  print(`  ${c.padEnd(11)} total ${String(total).padStart(4)} : ${parts.join(', ')}`);
}

print('\n=== 4. Entreprises par shard ===');
const shardOf = {};
for (const s of tdb.tasks.aggregate([{ $collStats: { count: {} } }]).toArray()) shardOf[s.shard] = [];
for (const comp of tdb.companies.find({}, { slug: 1 }).sort({ slug: 1 }).toArray()) {
  const plan = tdb.tasks.find({ companyId: comp._id }).explain('queryPlanner').queryPlanner.winningPlan;
  const shards = (plan.shards || []).map((s) => s.shardName);
  for (const s of shards) (shardOf[s] = shardOf[s] || []).push(comp.slug);
}
for (const [s, list] of Object.entries(shardOf).sort()) print(`  ${s} (${list.length} entreprises) : ${list.join(', ')}`);

print('\n=== 5. Routage des requêtes par mongos (explain) ===');
const kodexa = tdb.companies.findOne({ slug: 'kodexa' });
const targeted = tdb.tasks.find({ companyId: kodexa._id, status: 'todo' }).explain('queryPlanner').queryPlanner.winningPlan;
print(`  tasks.find({ companyId: <kodexa>, status: "todo" }) -> ${targeted.stage}, shards interrogés : ${targeted.shards.map((s) => s.shardName).join(', ')}`);
const broadcast = tdb.tasks.find({ status: 'todo' }).explain('queryPlanner').queryPlanner.winningPlan;
print(`  tasks.find({ status: "todo" })                     -> ${broadcast.stage}, shards interrogés : ${broadcast.shards.map((s) => s.shardName).join(', ')}`);
