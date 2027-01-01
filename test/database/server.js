// The disposable test server behind the database suites: connection URLs,
// creating and dropping databases, the Supabase stand-ins, and migrate.sh.
// Shared by the global setup (test/database/globalSetup.js) and the suites'
// helpers (test/database/index.js).
//
// Worker test projects typecheck without Node's types (Workers lack these
// modules), and they reach this file through index.js, so it is not
// typechecked; its JSDoc still types what it exports.
// @ts-nocheck
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';

const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations/', import.meta.url));
const STAND_INS = fileURLToPath(new URL('./supabase-stand-ins.sql', import.meta.url));

// Several runs can share one server (parallel worktrees), so every database
// a run creates is named cookie_test_<started>_<random>_..., where <started>
// is the run's start in base-36 seconds. A run drops only its own databases,
// and sweeps another run's only once it is older than STALE_AFTER_SECONDS.
const PREFIX = 'cookie_test_';
const STALE_AFTER_SECONDS = 6 * 60 * 60;

// Roles and their settings belong to the server, and Postgres fails one of two
// transactions that change a role at once ("tuple concurrently updated").
// Locking their shared catalog makes the second wait. An advisory lock, such as
// migrate.sh's, would not: it holds only within one database.
const LOCK_ROLES = 'LOCK TABLE pg_catalog.pg_db_role_setting IN SHARE ROW EXCLUSIVE MODE;';
const CHANGES_ROLES = /^(?!\s*--).*\b(CREATE|ALTER|DROP)\s+ROLE\b/im;

/** A new run's prefix, e.g. cookie_test_tg1x2c_k3f9_. */
export function newRunPrefix() {
  const started = Math.floor(Date.now() / 1000).toString(36);
  return `${PREFIX}${started}_${Math.random().toString(36).slice(2, 6)}_`;
}

/** @param {string} runPrefix */
export function templateName(runPrefix) {
  return `${runPrefix}migrated`;
}

/** Migration files in the order migrate.sh applies them (its `[0-9]*.sql` glob). */
export const MIGRATION_FILES = readdirSync(MIGRATIONS_DIR)
  .filter((name) => /^[0-9].*\.sql$/.test(name))
  .sort();

/**
 * The maintenance connection from TEST_DATABASE_URL, refused unless it points
 * at a loopback server: the harness drops and creates databases on it.
 * @returns {string | undefined}
 */
export function adminUrl() {
  const raw = process.env.TEST_DATABASE_URL;
  if (!raw) return undefined;
  const url = new URL(raw);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('TEST_DATABASE_URL must point at a disposable loopback Postgres server');
  }
  return raw;
}

/** @param {string} database */
export function databaseUrl(database) {
  const url = new URL(/** @type {string} */ (adminUrl()));
  url.pathname = `/${database}`;
  return url.toString();
}

/**
 * @param {string} runPrefix
 * @param {string} label
 */
export function uniqueDatabaseName(runPrefix, label) {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .slice(0, 24);
  return `${runPrefix}${slug}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * @param {import('postgres').Sql} admin
 * @param {string} database
 */
export async function dropDatabase(admin, database) {
  await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
}

/**
 * Drops this run's databases, and those of runs that started more than
 * STALE_AFTER_SECONDS ago (interrupted ones). Never another live run's.
 * @param {import('postgres').Sql} admin
 * @param {string} runPrefix
 */
export async function dropTestDatabases(admin, runPrefix) {
  const rows = await admin`SELECT datname FROM pg_database WHERE starts_with(datname, ${PREFIX})`;
  const now = Date.now() / 1000;
  for (const { datname } of rows) {
    const started = parseInt(datname.slice(PREFIX.length).split('_')[0], 36);
    const stale = Number.isFinite(started) && now - started > STALE_AFTER_SECONDS;
    if (datname.startsWith(runPrefix) || stale) await dropDatabase(admin, datname);
  }
}

/**
 * Creates in `database` what Supabase provides before migration 0001.
 * @param {string} database
 */
export async function bootstrapDatabase(database) {
  const sql = postgres(databaseUrl(database), { max: 1, onnotice: () => {} });
  try {
    await sql.begin(async (tx) => {
      await tx.unsafe(LOCK_ROLES);
      await tx.unsafe(readFileSync(STAND_INS, 'utf8'));
    });
  } finally {
    await sql.end();
  }
}

/**
 * Runs migrations/migrate.sh against `database`, from a copy of the directory:
 * every migration, or only those before `before` or from `from` onwards. In the
 * copy, one that changes a role first waits for other databases doing so.
 * @param {string} database
 * @param {{ before?: string, from?: string }} [options]
 */
export function applyMigrations(database, { before, from } = {}) {
  for (const name of [before, from]) {
    if (name && !MIGRATION_FILES.includes(name)) throw new Error(`No migration named ${name}`);
  }
  const dir = mkdtempSync(join(tmpdir(), 'cookie-migrations-'));
  try {
    copyFileSync(join(MIGRATIONS_DIR, 'migrate.sh'), join(dir, 'migrate.sh'));
    for (const name of MIGRATION_FILES) {
      if ((before && name >= before) || (from && name < from)) continue;
      const body = readFileSync(join(MIGRATIONS_DIR, name), 'utf8');
      // On the first line, so an error still names the right one.
      writeFileSync(join(dir, name), CHANGES_ROLES.test(body) ? `${LOCK_ROLES} ${body}` : body);
    }
    return execFileSync('bash', [join(dir, 'migrate.sh')], {
      // The migrations' NOTICEs (IF NOT EXISTS skips) are noise here.
      env: {
        ...process.env,
        DATABASE_URL: databaseUrl(database),
        PGOPTIONS: '-c client_min_messages=warning',
      },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
