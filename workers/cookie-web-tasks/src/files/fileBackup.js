import { createSql, endSql } from '../../../../shared/db.js';
import { storedFileKey } from '../../../../shared/storedFiles.js';

// Enough to finish the first backup in a few hourly runs while staying well
// inside one invocation's limits.
const MAX_COPIES_PER_RUN = 400;
const PARALLEL_COPIES = 3;
// A day longer than the backup bucket's 30-day lock, which refuses deletions,
// so a copy made just as its file was deleted is unlocked by then.
const KEEP_DELETED_DAYS = 31;
// The most keys R2 deletes in one call.
const DELETE_BATCH = 1000;

/**
 * @param {R2Bucket} bucket
 * @returns {Promise<Map<string, number>>} The size of every object, by key.
 */
async function listSizes(bucket) {
  const sizes = new Map();
  /** @type {string | undefined} */
  let cursor;
  do {
    const page = await bucket.list({ cursor });
    for (const object of page.objects) sizes.set(object.key, object.size);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return sizes;
}

/**
 * Copies files the backup does not hold yet. A copy is never overwritten: keys
 * are not reused, so one whose size differs means the file was damaged or
 * replaced, and the copy may be the good one. Those are only counted.
 *
 * @param {R2Bucket} files
 * @param {R2Bucket} backup
 * @param {(error: unknown) => void} report Called once a run, with the first failure.
 * @param {number} [limit]
 */
export async function copyMissingFiles(files, backup, report, limit = MAX_COPIES_PER_RUN) {
  const [live, copies] = await Promise.all([listSizes(files), listSizes(backup)]);
  const missing = [...live.keys()].filter((key) => !copies.has(key));
  const batch = missing.slice(0, limit);
  const summary = {
    copied: 0,
    waiting: missing.length - batch.length,
    failed: 0,
    differing: [...live].filter(([key, size]) => copies.has(key) && copies.get(key) !== size)
      .length,
  };
  const copyNext = async () => {
    for (let key = batch.shift(); key !== undefined; key = batch.shift()) {
      try {
        const object = await files.get(key);
        if (!object) continue;
        await backup.put(key, object.body, {
          httpMetadata: object.httpMetadata,
          customMetadata: object.customMetadata,
          md5: object.checksums.md5,
        });
        summary.copied++;
      } catch (error) {
        if (summary.failed++ === 0) report(error);
      }
    }
  };
  await Promise.all(Array.from({ length: PARALLEL_COPIES }, copyNext));
  return { summary, orphans: [...copies.keys()].filter((key) => !live.has(key)) };
}

/**
 * Which of these copies belong to files Cookie itself deleted long enough ago.
 * A file that went missing any other way has no completed cleanup job, so its
 * copy is kept.
 *
 * @param {import('postgres').Sql} sql
 * @param {string[]} orphans
 */
async function expiredCopies(sql, orphans) {
  const jobs = await sql`
    SELECT storage, object_key FROM object_cleanup_jobs
    WHERE deleted_at < now() - make_interval(days => ${KEEP_DELETED_DAYS})
  `;
  const deleted = new Set();
  for (const job of jobs) {
    if (job.storage === 'r2') {
      deleted.add(job.object_key);
      continue;
    }
    try {
      deleted.add(storedFileKey(job.object_key));
    } catch {
      // Not a file this bucket ever held.
    }
  }
  return orphans.filter((key) => deleted.has(key));
}

/**
 * Keeps a second copy of every stored file in the backup bucket.
 *
 * @param {{HYPERDRIVE: {connectionString: string}, FILES: R2Bucket, BACKUP_FILES: R2Bucket}} env
 * @param {(error: unknown) => void} report
 */
export async function runFileBackup(env, report) {
  const { summary, orphans } = await copyMissingFiles(env.FILES, env.BACKUP_FILES, report);
  let removed = 0;
  if (orphans.length > 0) {
    const sql = createSql(env.HYPERDRIVE.connectionString);
    try {
      const expired = await expiredCopies(sql, orphans);
      for (let start = 0; start < expired.length; start += DELETE_BATCH) {
        const keys = expired.slice(start, start + DELETE_BATCH);
        await env.BACKUP_FILES.delete(keys);
        removed += keys.length;
      }
    } finally {
      await endSql(sql);
    }
  }
  console.log(
    JSON.stringify({
      event: 'file_backup',
      ...summary,
      removed,
      only_in_backup: orphans.length - removed,
    }),
  );
}
