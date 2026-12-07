#!/bin/bash
# ------------------------------------------------------------------
# Tests de la partie II : réplication, sharding et panne d'un Primary.
#
#   bash tests/tests.sh               les trois tests
#   bash tests/tests.sh panne         un seul test (replication | sharding | panne | routeur)
#
# À lancer depuis la racine du projet, cluster démarré (docker compose up -d --build).
# Prérequis : bash et curl (Linux, macOS ou Git Bash sous Windows).
# Les sorties sont aussi enregistrées dans tests/resultats/.
# ------------------------------------------------------------------
set -uo pipefail
cd "$(dirname "$0")/.."
OUT=tests/resultats
mkdir -p "$OUT"
API=http://localhost:3000

# mongosh dans le conteneur mongos1, authentifié en administrateur du cluster
mongo() {
  docker compose exec -T mongos1 bash -c \
    'mongosh --quiet -u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin "$@"' _ "$@"
}
now_ms() { date +%s%3N; }
stamp() { date +%H:%M:%S.%3N; }

test_replication() {
  echo "##### Test de réplication #####"
  mongo --file /dev/stdin < tests/replication.js
}

test_sharding() {
  echo "##### Test de sharding #####"
  mongo --file /dev/stdin < tests/sharding.js
}

test_panne() {
  echo "##### Test de panne : arrêt brutal du Primary du shard de kodexa #####"

  # 1. Shard qui contient kodexa, puis son Primary
  local shard primary victim
  shard=$(mongo --eval 'const t = db.getSiblingDB("taskhive"); const k = t.companies.findOne({ slug: "kodexa" });
    print(t.tasks.find({ companyId: k._id }).explain("queryPlanner").queryPlanner.winningPlan.shards[0].shardName)' | tr -d '\r')
  primary_of() {
    mongo --eval "const s = db.adminCommand({ listShards: 1 }).shards.find((x) => x._id === '$1');
      const h = s.host.split('/')[1].split(',')[0];
      const U = process.env.MONGO_INITDB_ROOT_USERNAME, P = encodeURIComponent(process.env.MONGO_INITDB_ROOT_PASSWORD);
      let p = '';
      for (const host of s.host.split('/')[1].split(',')) {
        try { p = new Mongo('mongodb://' + U + ':' + P + '@' + host + '/?authSource=admin&directConnection=true&serverSelectionTimeoutMS=1500').getDB('admin').runCommand({ hello: 1 }).primary || p; } catch (e) {}
        if (p) break;
      }
      print(p || 'aucun')" | tr -d '\r'
  }
  primary=$(primary_of "$shard")
  victim=${primary%%:*}
  echo "kodexa est stocké sur $shard ; Primary actuel : $primary (conteneur $victim)"

  # 2. Session utilisateur et projet de kodexa
  local token project
  token=$(curl -s -X POST "$API/api/auth/login" -H 'Content-Type: application/json' \
    -d '{"companySlug":"kodexa","email":"loic.restout@kodexa.test","password":"demo1234"}' | sed -E 's/.*"token":"([^"]+)".*/\1/')
  project=$(curl -s "$API/api/projects" -H "Authorization: Bearer $token" | sed -E 's/^\{"projects":\[\{"_id":"([0-9a-f]+)".*/\1/')
  echo "projet testé : $project"

  # 3. Trafic continu : une création de tâche puis une lecture toutes les 0,5 s pendant 40 s
  local log="$OUT/panne-trafic.log" start end
  : > "$log"
  (
    i=0; start=$(now_ms)
    while [ $(( $(now_ms) - start )) -lt 40000 ]; do
      i=$((i + 1)); t0=$(now_ms)
      w=$(curl -s -m 30 -o /dev/null -w '%{http_code}' -X POST "$API/api/projects/$project/tasks" \
        -H "Authorization: Bearer $token" -H 'Content-Type: application/json' -d "{\"title\":\"panne-test-$i\"}")
      t1=$(now_ms)
      r=$(curl -s -m 30 -o /dev/null -w '%{http_code}' "$API/api/projects/$project/tasks" -H "Authorization: Bearer $token")
      t2=$(now_ms)
      echo "$(stamp) requête $i  écriture=$w ($((t1 - t0)) ms)  lecture=$r ($((t2 - t1)) ms)" >> "$log"
      sleep 0.5
    done
  ) &
  local traffic=$!

  sleep 5
  echo "$(stamp) PANNE : docker compose kill $victim (arrêt brutal, SIGKILL)"
  local kill_at; kill_at=$(now_ms)
  docker compose kill "$victim" >/dev/null 2>&1

  # 4. Attente de l'élection d'un nouveau Primary
  local newp="aucun"
  while true; do
    newp=$(primary_of "$shard")
    if [ -n "$newp" ] && [ "$newp" != "aucun" ] && [ "$newp" != "$primary" ]; then break; fi
    [ $(( $(now_ms) - kill_at )) -gt 60000 ] && break
    sleep 0.5
  done
  echo "$(stamp) nouveau Primary de $shard : $newp (environ $(( ($(now_ms) - kill_at) / 1000 )) s après la panne)"

  wait "$traffic"
  echo; echo "--- trafic applicatif (extrait autour de la panne) ---"
  cat "$log"
  local total ok_w ok_r
  total=$(wc -l < "$log"); ok_w=$(grep -c 'écriture=201' "$log"); ok_r=$(grep -c 'lecture=200' "$log")
  echo "--- bilan : $total requêtes, écritures réussies $ok_w/$total, lectures réussies $ok_r/$total ---"

  # 5. Retour de l'ancien Primary : il revient en Secondary et rattrape les écritures manquées
  echo; echo "$(stamp) redémarrage de $victim"
  docker compose start "$victim" >/dev/null 2>&1
  for _ in $(seq 1 60); do
    [ "$(docker inspect -f '{{.State.Health.Status}}' "$(docker compose ps -q "$victim")")" = "healthy" ] && break
    sleep 2
  done
  mongo --eval "
    const U = process.env.MONGO_INITDB_ROOT_USERNAME, P = encodeURIComponent(process.env.MONGO_INITDB_ROOT_PASSWORD);
    const host = '$primary';
    const st = new Mongo('mongodb://' + U + ':' + P + '@' + host + '/?authSource=admin&directConnection=true').getDB('admin').runCommand({ replSetGetStatus: 1 });
    print('état de $shard après le retour de $victim :');
    for (const m of st.members) print('  ' + m.name.padEnd(12) + ' ' + m.stateStr);
    const t = db.getSiblingDB('taskhive');
    const k = t.companies.findOne({ slug: 'kodexa' });
    const viaMongos = t.tasks.countDocuments({ companyId: k._id, title: /^panne-test-/ });
    const local = new Mongo('mongodb://' + U + ':' + P + '@' + host + '/?authSource=admin&directConnection=true&readPreference=secondaryPreferred')
      .getDB('taskhive').tasks.countDocuments({ companyId: k._id, title: /^panne-test-/ });
    print('tâches créées pendant le test : ' + viaMongos + ' via mongos, ' + local + ' sur ' + host + ' (rattrapage terminé : ' + (viaMongos === local) + ')');
    const removed = t.tasks.deleteMany({ companyId: k._id, title: /^panne-test-/ }).deletedCount;
    t.activities.deleteMany({ companyId: k._id, 'details.title': /^panne-test-/ });
    print('nettoyage : ' + removed + ' tâches de test supprimées');
  " | tr -d '\r'
  echo "l'application n'a pas été redémarrée : $(docker inspect -f 'redémarrages={{.RestartCount}}, démarrée le {{.State.StartedAt}}' "$(docker compose ps -q app)")"
  echo "santé de l'application : $(curl -s "$API/health")"
}

test_routeur() {
  echo "##### Test de panne d'un routeur : arrêt brutal de mongos1 #####"
  local token
  token=$(curl -s -X POST "$API/api/auth/login" -H 'Content-Type: application/json' \
    -d '{"companySlug":"kodexa","email":"loic.restout@kodexa.test","password":"demo1234"}' | sed -E 's/.*"token":"([^"]+)".*/\1/')
  docker compose kill mongos1 >/dev/null 2>&1
  echo "$(stamp) PANNE : docker compose kill mongos1 (l'application passe par mongos2)"
  for i in $(seq 1 8); do
    echo "$(stamp) requête $i  lecture=$(curl -s -m 40 -o /dev/null -w '%{http_code} (%{time_total} s)' "$API/api/tasks/mine" -H "Authorization: Bearer $token")"
    sleep 1
  done
  docker compose start mongos1 >/dev/null 2>&1
  echo "$(stamp) mongos1 relancé"
}

run() { "test_$1" 2>&1 | tee "$OUT/$1.txt"; echo; }

case "${1:-tous}" in
  replication|sharding|panne|routeur) run "$1" ;;
  tous) run replication; run sharding; run panne; run routeur ;;
  *) echo "usage : bash tests/tests.sh [replication|sharding|panne|routeur]"; exit 1 ;;
esac
