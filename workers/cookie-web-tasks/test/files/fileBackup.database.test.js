import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMigratedDatabase, hasTestDatabase } from '../../../../test/database/index.js';
import { runFileBackup } from '../../src/files/fileBackup.js';
import { memoryBucket } from './memoryBucket.js';

describe.skipIf(!hasTestDatabase())('removing backup copies of deleted files', () => {
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;

  beforeAll(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    db = await createMigratedDatabase('file backup');
    sql = postgres(db.url, { max: 1, onnotice: () => undefined });
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await sql?.end();
    await db?.drop();
  });
  beforeEach(async () => {
    await sql`TRUNCATE object_cleanup_jobs`;
  });

  /** @param {string} storage @param {string} key @param {number | null} daysAgo */
  function cleanupJob(storage, key, daysAgo) {
    return sql`
      INSERT INTO object_cleanup_jobs (storage, object_key, deleted_at)
      VALUES (${storage}, ${key}, now() - make_interval(days => ${daysAgo}))`;
  }

  /** @param {Record<string, string>} files @param {Record<string, string>} copies */
  async function run(files, copies) {
    const backup = memoryBucket(copies);
    const report = vi.fn();
    await runFileBackup(
      {
        HYPERDRIVE: { connectionString: db.url },
        FILES: memoryBucket(files),
        BACKUP_FILES: backup,
      },
      report,
    );
    expect(report).not.toHaveBeenCalled();
    return Object.keys(backup.contents()).sort();
  }

  it('removes a copy only once Cookie deleted the file over a month ago', async () => {
    await cleanupJob('r2', 'user/old', 32);
    await cleanupJob('r2', 'user/recent', 30);
    await cleanupJob('r2', 'user/queued', null);

    expect(
      await run({}, { 'user/old': 'x', 'user/recent': 'x', 'user/queued': 'x', 'user/lost': 'x' }),
    ).toEqual(['user/lost', 'user/queued', 'user/recent']);
  });

  it('matches a file recorded under its old Vercel Blob address', async () => {
    await cleanupJob(
      'blob',
      'https://abc123.private.blob.vercel-storage.com/mail-attachments/one.pdf',
      40,
    );
    expect(await run({}, { 'mail-attachments/one.pdf': 'x' })).toEqual([]);
  });

  it('keeps the copy of a file that still exists', async () => {
    await cleanupJob('r2', 'user/live', 40);
    expect(await run({ 'user/live': 'x' }, { 'user/live': 'x' })).toEqual(['user/live']);
  });

  it('keeps every copy when the files themselves are lost', async () => {
    const copies = { 'user/a': 'x', 'documents/b': 'x', 'mail-attachments/c': 'x' };
    expect(await run({}, copies)).toEqual(Object.keys(copies).sort());
  });
});
