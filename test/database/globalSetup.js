// Vitest global setup for the database-backed suites. With TEST_DATABASE_URL
// set (a disposable loopback server; scripts/test-database.sh starts one), it
// builds one template database the way production was built: the Supabase
// stand-ins, then migrations/migrate.sh applying every migration, 0001 to the
// newest, in order. Each suite then clones the template (test/database/index.js),
// so suites test the real schema and can run in parallel.
//
// Without TEST_DATABASE_URL the database suites skip, except in CI, where a
// missing server is an error rather than a silent skip.
import process from 'node:process';
import postgres from 'postgres';
import {
  adminUrl,
  applyMigrations,
  bootstrapDatabase,
  dropTestDatabases,
  newRunPrefix,
  templateName,
} from './server.js';

/** @param {import('vitest/node').TestProject} project */
export default async function setup(project) {
  const url = adminUrl();
  if (!url) {
    if (process.env.CI) throw new Error('CI must set TEST_DATABASE_URL for the database suites');
    return;
  }

  // This run's own names, so runs sharing the server never touch each other.
  const runPrefix = newRunPrefix();
  const template = templateName(runPrefix);
  const admin = postgres(url, { max: 1, onnotice: () => {} });
  try {
    await dropTestDatabases(admin, runPrefix);
    await admin.unsafe(`CREATE DATABASE ${template}`);
  } finally {
    await admin.end();
  }
  await bootstrapDatabase(template);
  // Fails the whole run when any migration does not apply cleanly on top of
  // the ones before it.
  applyMigrations(template);
  project.provide('migratedTemplate', template);
  project.provide('testRunPrefix', runPrefix);

  return async () => {
    const cleanup = postgres(url, { max: 1, onnotice: () => {} });
    try {
      await dropTestDatabases(cleanup, runPrefix);
    } finally {
      await cleanup.end();
    }
  };
}
