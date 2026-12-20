#!/usr/bin/env bash
# Prints, one per line in filename order, the migration files in this
# directory that $DATABASE_URL's schema_migrations table does not record yet:
# the files migrate.sh would apply. Prints nothing when none are pending.
#
# Read-only: one SELECT inside a READ ONLY transaction. The Deploy workflow
# runs it to refuse shipping Worker code ahead of its schema, and the Migrate
# Database workflow runs it to skip migrate.sh when there is nothing to do.
# A missing schema_migrations table is an error, not "nothing applied".
set -euo pipefail

: "${DATABASE_URL:?DATABASE_URL must be set}"

MIGRATIONS_DIR="$(cd "$(dirname "$0")" && pwd)"

# Same as migrate.sh: psql rejects the `?supa=` parameter Supabase appends to
# its pooler strings.
DB_URL="$(sed -E 's/([?&])supa=[^&]*&?/\1/; s/[?&]$//' <<<"$DATABASE_URL")"

applied="$(psql "$DB_URL" -v ON_ERROR_STOP=1 -q -tA --single-transaction \
  -c "SET TRANSACTION READ ONLY;" \
  -c "SELECT filename FROM schema_migrations;")"

# The same glob migrate.sh applies, so the two agree on what a migration is.
for file in "$MIGRATIONS_DIR"/[0-9]*.sql; do
  [ -e "$file" ] || continue
  name="$(basename "$file")"
  grep -qxF -- "$name" <<<"$applied" || echo "$name"
done
