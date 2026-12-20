#!/usr/bin/env bash
# Runs the test suite with the database suites switched on, the way CI does:
# one disposable pgvector/pgvector:pg17 server, TEST_DATABASE_URL pointing at
# it, and the Vitest global setup applying every migration to a template
# database that each suite clones. Arguments go to vitest, e.g.
#   scripts/test-database.sh migrations/__tests__/document-versions.test.js
#
# The container is started if it is not running and left running for the next
# run, and runs from several worktrees can share it at once: each run creates
# and drops only its own databases. Remove it with
# `docker rm -f cookie-test-postgres` when no run is using it. If psql is not
# installed, migrate.sh uses the container's.
set -euo pipefail

CONTAINER="${TEST_DATABASE_CONTAINER:-cookie-test-postgres}"
PORT="${TEST_DATABASE_PORT:-54329}"
IMAGE=pgvector/pgvector:pg17
PASSWORD=test-only

cd "$(dirname "$0")/.."

running() { [ -n "$(docker ps -q --filter "name=^${CONTAINER}$")" ]; }
# Runs in other worktrees share the container (each uses its own databases).
# Two that start together may both try to create it: the loser's `docker run`
# fails on the name, which is fine once the winner's container is up.
if ! running; then
  # Postgres listens on the same port inside the container as on the host, so
  # one URL works for both (see the psql fallback below).
  docker start "$CONTAINER" >/dev/null 2>&1 ||
    docker run -d --name "$CONTAINER" -e POSTGRES_PASSWORD="$PASSWORD" \
      -p "127.0.0.1:${PORT}:${PORT}" "$IMAGE" -p "$PORT" >/dev/null 2>&1 ||
    true
fi
for _ in $(seq 1 60); do
  running && docker exec "$CONTAINER" pg_isready -q -h 127.0.0.1 -p "$PORT" -U postgres && break
  sleep 1
done
docker exec "$CONTAINER" pg_isready -q -h 127.0.0.1 -p "$PORT" -U postgres

if ! command -v psql >/dev/null; then
  shim="$(mktemp -d)"
  trap 'rm -rf "$shim"' EXIT
  printf '#!/usr/bin/env bash\nexec docker exec -i %q psql "$@"\n' "$CONTAINER" >"$shim/psql"
  chmod +x "$shim/psql"
  export PATH="$shim:$PATH"
fi

export TEST_DATABASE_URL="postgres://postgres:${PASSWORD}@127.0.0.1:${PORT}/postgres"
npx vitest run "$@"
