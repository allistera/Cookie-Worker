#!/usr/bin/env bash
# Runs the test suite with the database suites switched on, the way CI does:
# one disposable pgvector/pgvector:pg17 server, TEST_DATABASE_URL pointing at
# it, and the Vitest global setup applying every migration to a template
# database that each suite clones. Arguments go to vitest, e.g.
#   scripts/test-database.sh migrations/__tests__/document-versions.test.js
#
# The container is started if it is not running and left running for the next
# run; remove it with `docker rm -f cookie-test-postgres`. If psql is not
# installed, migrate.sh uses the container's.
set -euo pipefail

CONTAINER="${TEST_DATABASE_CONTAINER:-cookie-test-postgres}"
PORT="${TEST_DATABASE_PORT:-54329}"
IMAGE=pgvector/pgvector:pg17
PASSWORD=test-only

cd "$(dirname "$0")/.."

if [ -z "$(docker ps -q --filter "name=^${CONTAINER}$")" ]; then
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  # Postgres listens on the same port inside the container as on the host, so
  # one URL works for both (see the psql fallback below).
  docker run -d --name "$CONTAINER" -e POSTGRES_PASSWORD="$PASSWORD" \
    -p "127.0.0.1:${PORT}:${PORT}" "$IMAGE" -p "$PORT" >/dev/null
fi
for _ in $(seq 1 30); do
  docker exec "$CONTAINER" pg_isready -q -h 127.0.0.1 -p "$PORT" -U postgres && break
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
