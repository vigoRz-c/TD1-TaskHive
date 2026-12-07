// ------------------------------------------------------------------
// Initialisation d'un replica set (exécuté par mongosh sur le 1er nœud,
// connecté en localhost).
//
// Le cluster utilise une keyFile : le contrôle d'accès est donc actif dès
// le départ. Tant qu'aucun compte n'existe, MongoDB autorise les
// connexions locales (« localhost exception ») : on en profite pour
//   1. initier le replica set avec ce seul nœud (il devient Primary),
//   2. créer le compte administrateur (ce qui ferme l'exception),
//   3. s'authentifier puis ajouter les autres membres.
//
// Variables (compose.yml / config.env) :
//   RS_NAME, RS_SELF, RS_MEMBERS, RS_CONFIGSVR, MONGO_PORT,
//   MONGO_INITDB_ROOT_USERNAME, MONGO_INITDB_ROOT_PASSWORD
//
// Remarque : mongosh ne rattrape pas toujours une erreur levée dans une
// fonction passée en paramètre ; les attentes sont donc écrites en boucles.
// ------------------------------------------------------------------

const rsName = process.env.RS_NAME;
const self = process.env.RS_SELF;
const members = (process.env.RS_MEMBERS || '').split(',').map((h) => h.trim()).filter(Boolean);
const isConfigServer = process.env.RS_CONFIGSVR === 'true';
const user = process.env.MONGO_INITDB_ROOT_USERNAME;
const pwd = process.env.MONGO_INITDB_ROOT_PASSWORD;
const localUri = `mongodb://127.0.0.1:${process.env.MONGO_PORT}/?directConnection=true`;
const log = (msg) => print(`[init-rs ${rsName}] ${msg}`);

// 1. Le replica set existe-t-il déjà ?
let secured = false;
try {
  rs.status();
  log('replica set déjà initialisé');
} catch (e) {
  if (e.codeName === 'NotYetInitialized') {
    rs.initiate({
      _id: rsName,
      configsvr: isConfigServer,
      members: [{ _id: 0, host: self }],
      // Panne du Primary détectée en 5 s au lieu de 10 s (valeur par défaut)
      settings: { electionTimeoutMillis: 5000 },
    });
    log(`replica set initié avec ${self}`);
  } else if (e.codeName === 'Unauthorized') {
    secured = true; // un compte existe déjà : configuration faite lors d'un précédent démarrage
  } else {
    throw e;
  }
}

// Nouvelle connexion locale : celle ouverte avant rs.initiate garde l'état « standalone »
db = new Mongo(localUri).getDB('admin');

// 2. Compte administrateur (une seule fois, via la localhost exception)
if (!secured) {
  let primary = false;
  for (let i = 0; i < 120 && !primary; i += 1) {
    primary = db.runCommand({ hello: 1 }).isWritablePrimary === true;
    if (!primary) sleep(1000);
  }
  if (!primary) throw new Error('le nœud n\'est pas devenu Primary');
  try {
    db.createUser({ user, pwd, roles: [{ role: 'root', db: 'admin' }] });
    log(`compte administrateur "${user}" créé`);
  } catch (e) {
    if (e.codeName !== 'Unauthorized' && !/already exists/.test(e.message)) throw e;
  }
}

// 3. Ajout des membres manquants (authentifié)
db.auth(user, pwd);
const present = new Set(rs.conf().members.map((m) => m.host));
for (const host of members) {
  if (present.has(host)) continue;
  let added = false;
  for (let i = 0; i < 90 && !added; i += 1) {
    try {
      // Le nœud doit répondre avant d'être ajouté
      new Mongo(`mongodb://${host}/?directConnection=true`).getDB('admin').runCommand({ ping: 1 });
      const res = rs.add(host);
      added = res.ok === 1;
      if (!added) log(`ajout de ${host} refusé : ${JSON.stringify(res)}`);
    } catch (e) {
      log(`ajout de ${host} : nouvel essai (${e.message})`);
    }
    if (!added) sleep(2000);
  }
  if (!added) throw new Error(`impossible d'ajouter ${host}`);
  log(`membre ${host} ajouté`);
}

log(`membres : ${rs.conf().members.map((m) => m.host).join(', ')}`);
