import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMigratedDatabase, hasTestDatabase } from '../../test/database/index.js';
import { MIGRATION_FILES, applyMigrations } from '../../test/database/server.js';

// The global setup (test/database/globalSetup.js) ran migrations/migrate.sh
// over every migration, 0001 to the newest, on a database holding only what
// Supabase provides; a migration that failed would have failed the run. This
// checks what that run left behind, on a copy of it.
describe.skipIf(!hasTestDatabase())('the full migration chain', () => {
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;

  beforeAll(async () => {
    db = await createMigratedDatabase('migration chain');
    sql = postgres(db.url, { max: 1, onnotice: () => {} });
  });
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });

  it('applied every migration file, one at a time, in filename order', async () => {
    const rows = await sql`SELECT filename FROM schema_migrations ORDER BY applied_at, filename`;
    expect(rows.map((row) => row.filename)).toEqual(MIGRATION_FILES);
  });

  // One psql call per file, so it is slow where psql runs through docker.
  it('has nothing left to apply on a second run', { timeout: 120_000 }, () => {
    const out = applyMigrations(db.name);
    expect(out).toContain(`done: 0 applied, ${MIGRATION_FILES.length} skipped`);
  });

  it('took the Supabase-only branches, against the Supabase stand-ins', async () => {
    // 0105 adds the Realtime policy only where auth.jwt() and realtime.messages exist.
    const policies = await sql`
      SELECT policyname FROM pg_policies WHERE schemaname = 'realtime' AND tablename = 'messages'`;
    expect(policies.map((row) => row.policyname)).toContain('cookie_inbox_broadcast_receive');
    const [vector] = await sql`
      SELECT n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
      WHERE e.extname = 'vector'`;
    expect(vector.nspname).toBe('extensions');
  });
});
