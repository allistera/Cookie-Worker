// What a database suite uses: its own database, cloned from the template the
// global setup migrated (test/database/globalSetup.js), so every suite tests
// the schema production has and suites can run at once.
//
//   const available = hasTestDatabase();
//   describe.skipIf(!available)('...', () => {
//     let db;
//     beforeAll(async () => { db = await createMigratedDatabase('my suite'); });
//     afterAll(() => db?.drop());
//     // connect with postgres(db.url)
//   });
import postgres from 'postgres';
import { inject } from 'vitest';
import {
  adminUrl,
  applyMigrations,
  bootstrapDatabase,
  databaseUrl,
  dropDatabase,
  uniqueDatabaseName,
} from './server.js';

/** @returns {string | undefined} */
function migratedTemplate() {
  return /** @type {string | undefined} */ (
    /** @type {(key: string) => unknown} */ (inject)('migratedTemplate')
  );
}

/** @returns {string} */
function runPrefix() {
  return /** @type {string} */ (/** @type {(key: string) => unknown} */ (inject)('testRunPrefix'));
}

/** True when the global setup built the migrated template (TEST_DATABASE_URL is set). */
export function hasTestDatabase() {
  return Boolean(migratedTemplate());
}

/**
 * @template T
 * @param {(admin: import('postgres').Sql) => Promise<T>} run
 */
async function withAdmin(run) {
  const admin = postgres(/** @type {string} */ (adminUrl()), { max: 1, onnotice: () => {} });
  try {
    return await run(admin);
  } finally {
    await admin.end();
  }
}

/**
 * @typedef {{ name: string, url: string, drop: () => Promise<void> }} TestDatabase
 */

/** @param {string} name @returns {TestDatabase} */
function handle(name) {
  return {
    name,
    url: databaseUrl(name),
    drop: () => withAdmin((admin) => dropDatabase(admin, name)),
  };
}

/**
 * A new database with every migration applied: a copy of the template.
 * @param {string} label names the database, for a reader of pg_stat_activity
 * @returns {Promise<TestDatabase>}
 */
export async function createMigratedDatabase(label) {
  const template = migratedTemplate();
  if (!template) throw new Error('No test database: set TEST_DATABASE_URL');
  const name = uniqueDatabaseName(runPrefix(), label);
  await withAdmin((admin) => admin.unsafe(`CREATE DATABASE ${name} TEMPLATE ${template}`));
  return handle(name);
}

/**
 * A new database migrated only up to, not including, `migration`, for a test
 * of what that migration does to rows written before it. `migrateRest()`
 * then applies it and everything after, with migrate.sh, as production did;
 * `migrateRest({ before })` stops short of `before`, and a later call goes on
 * from there. Slower than createMigratedDatabase: it runs the migrations itself.
 * @param {string} label
 * @param {string} migration a file name in migrations/, e.g. 0139_document_versions.sql
 * @returns {Promise<TestDatabase & { migrateRest: (options?: { before?: string }) => string }>}
 */
export async function createDatabaseBefore(label, migration) {
  if (!migratedTemplate()) throw new Error('No test database: set TEST_DATABASE_URL');
  const name = uniqueDatabaseName(runPrefix(), label);
  await withAdmin((admin) => admin.unsafe(`CREATE DATABASE ${name}`));
  await bootstrapDatabase(name);
  applyMigrations(name, { before: migration });
  return {
    ...handle(name),
    migrateRest: ({ before } = {}) => applyMigrations(name, { from: migration, before }),
  };
}
