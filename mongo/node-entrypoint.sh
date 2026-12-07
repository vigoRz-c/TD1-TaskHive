#!/bin/bash
# ------------------------------------------------------------------
# Point d'entrée des nœuds mongod (serveurs de configuration et shards).
#
# Lance mongod avec les options passées par compose.yml, puis, sur le
# premier nœud de chaque replica set (RS_INIT=true), initialise le
# replica set avec init-replicaset.js. Tout est idempotent : au
# redémarrage, un replica set déjà configuré n'est pas modifié.
# ------------------------------------------------------------------
set -euo pipefail

PORT="${MONGO_PORT:?MONGO_PORT manquant}"

mongod "$@" --port "$PORT" &
MONGOD_PID=$!

# Arrêt propre : docker compose stop envoie SIGTERM au script, on le relaie à mongod
trap 'kill -TERM "$MONGOD_PID" 2>/dev/null; wait "$MONGOD_PID"' TERM INT

if [ "${RS_INIT:-false}" = "true" ]; then
  until mongosh --port "$PORT" --quiet --eval 'db.adminCommand({ ping: 1 }).ok' >/dev/null 2>&1; do
    sleep 1
  done
  mongosh --port "$PORT" --quiet /scripts/init-replicaset.js \
    || echo "[init-rs] ERREUR : initialisation du replica set ${RS_NAME:-?} incomplète" >&2
fi

wait "$MONGOD_PID"
