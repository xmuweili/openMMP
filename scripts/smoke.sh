#!/bin/sh
# Starts the whole stack from compose.yaml, sends an install, restarts, and reads
# it back. For CI and for checking a change to the package. Uses its own project
# name, so it never touches a real installation's data.
set -eu
cd "$(dirname "$0")/.."
export COMPOSE_PROJECT_NAME=openmmp-smoke DOMAIN=http://localhost POSTGRES_PASSWORD=smoke
compose() { docker compose --env-file /dev/null "$@"; }
finish() { code=$?; [ $code = 0 ] || compose logs --tail 50; compose down -v >/dev/null 2>&1; exit $code; }
trap finish EXIT

compose up -d --build --wait
out=$(compose exec -T server npm run -s create-app -w @openmmp/server -- --name Smoke --platform ios --store-id 1 --apple-provider 2)
key=$(echo "$out" | sed -n 's/^SDK key: *//p')
id=11111111-1111-4111-8111-111111111111
now=$(date -u +%Y-%m-%dT%H:%M:%SZ)
curl -fsS http://localhost/v1/batch -H "Authorization: Bearer $key" \
  -d "{\"sent_at\":\"$now\",\"items\":[{\"type\":\"install\",\"install_id\":\"$id\",\"first_open_at\":\"$now\"},{\"type\":\"event\",\"event_id\":\"$id\",\"install_id\":\"$id\",\"name\":\"session_start\",\"occurred_at\":\"$now\"}]}" | grep -q stored
curl -fsS http://localhost/openmmp.js | grep -q openmmp
compose restart server
compose up -d --wait
for _ in $(seq 20); do
  receipt=$(curl -fsS "http://localhost/v1/installs/$id/attribution" -H "Authorization: Bearer $key" || true)
  case $receipt in *'"decided"'*) compose exec -T server npm run -s doctor -w @openmmp/server; echo "smoke test passed: $receipt"; exit 0 ;; esac
  sleep 1
done
echo "no receipt: $receipt"; exit 1
