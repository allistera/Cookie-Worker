// Suites migrate their own databases at once, on one server. Roles belong to
// the server, so 0112, which alters one, can meet another suite doing the same.
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabaseBefore, hasTestDatabase } from '../../test/database/index.js';

describe.skipIf(!hasTestDatabase())('migrating while another database alters the role', () => {
  /** @type {Awaited<ReturnType<typeof createDatabaseBefore>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let other;
  beforeAll(async () => {
    db = await createDatabaseBefore('parallel migrations', '0112_db_query_stats.sql');
    other = postgres(/** @type {string} */ (process.env.TEST_DATABASE_URL), { max: 2 });
  }, 180_000);
  afterAll(async () => {
    await other?.end();
    await db?.drop();
  });

  it('waits for it', async () => {
    // One script, so one transaction: migrateRest blocks this process until it
    // is done, so nothing here could commit it.
    const altering = other.unsafe(`
      ALTER ROLE CURRENT_USER SET log_min_duration_statement = '1000';
      SELECT pg_sleep(1.5) AS altering_role;
    `);
    altering.catch(() => {});
    await expect
      .poll(
        () => other`
          SELECT 1 FROM pg_stat_activity
          WHERE wait_event = 'PgSleep' AND query LIKE '%altering_role%'`,
        { timeout: 5000 },
      )
      .toHaveLength(1);

    expect(db.migrateRest({ before: '0113_calendar_invitations.sql' })).toContain('1 applied');
    await altering;
  }, 60_000);
});
