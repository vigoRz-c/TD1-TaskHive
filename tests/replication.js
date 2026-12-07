// Test de réplication : état des trois replica sets et copies des données.
// Exécuté dans le conteneur mongos1 par tests/tests.sh.
const U = process.env.MONGO_INITDB_ROOT_USERNAME;
const P = encodeURIComponent(process.env.MONGO_INITDB_ROOT_PASSWORD);
const node = (host) => new Mongo(`mongodb://${U}:${P}@${host}/?authSource=admin&directConnection=true&readPreference=secondaryPreferred`);
const RS = {
  cfgRS: ['cfg1:27019', 'cfg2:27019', 'cfg3:27019'],
  shard1RS: ['s1a:27018', 's1b:27018', 's1c:27018'],
  shard2RS: ['s2a:27018', 's2b:27018', 's2c:27018'],
};
const COLLS = ['users', 'projects', 'tasks', 'activities'];

print('=== 1. État des replica sets ===');
for (const [name, hosts] of Object.entries(RS)) {
  const st = node(hosts[0]).getDB('admin').runCommand({ replSetGetStatus: 1 });
  print(`\n${name} (mandat électoral n° ${st.term}) :`);
  for (const m of st.members) {
    const source = m.syncSourceHost ? `copie depuis ${m.syncSourceHost}` : (m.stateStr === 'PRIMARY' ? 'reçoit les écritures' : '');
    print(`  ${m.name.padEnd(12)} ${m.stateStr.padEnd(10)} ${m.health === 1 ? 'en ligne' : 'HORS LIGNE'}   ${source}`);
  }
}

print('\n=== 2. Les mêmes documents sur chaque membre d\'un shard ===');
for (const name of ['shard1RS', 'shard2RS']) {
  print(`\n${name} : nombre de documents par membre`);
  print(`  ${'membre'.padEnd(12)} ${COLLS.map((c) => c.padStart(10)).join(' ')}`);
  for (const host of RS[name]) {
    const tdb = node(host).getDB('taskhive');
    print(`  ${host.padEnd(12)} ${COLLS.map((c) => String(tdb.getCollection(c).countDocuments({})).padStart(10)).join(' ')}`);
  }
}

print('\n=== 3. Une écriture se propage aux Secondary ===');
const mongos = db.getSiblingDB('demo_replication');
const marker = { _id: new ObjectId(), at: new Date(), note: 'document témoin écrit via mongos' };
// w: 1 : le Primary confirme seul, on mesure ensuite l'arrivée sur les Secondary
mongos.temoin.insertOne(marker, { writeConcern: { w: 1 } });
const primaryShard = db.getSiblingDB('config').databases.findOne({ _id: 'demo_replication' }).primary;
print(`document ${marker._id} écrit via mongos (base demo_replication, shard primaire ${primaryShard})`);
const t0 = Date.now();
for (const host of RS[primaryShard]) {
  const coll = node(host).getDB('demo_replication').temoin;
  let found = null;
  for (let i = 0; i < 100 && !found; i += 1) {
    found = coll.findOne({ _id: marker._id });
    if (!found) sleep(50);
  }
  print(`  ${host.padEnd(12)} ${found ? `présent (après ${Date.now() - t0} ms)` : 'ABSENT'}`);
}
mongos.dropDatabase();
