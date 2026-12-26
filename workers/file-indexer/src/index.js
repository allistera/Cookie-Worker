import { createSql, endSql } from '../../../shared/db.js';
import { engines } from './assets.js';
import { extract } from './extract.js';
import { processBatch } from './jobs.js';

// Document images live under `documents/` and are never indexed.
const NON_INDEXABLE_PREFIXES = ['documents/'];
// Workers write R2 bytes before inserting the database row, so an event can
// arrive slightly before the `file_search_items` row commits.
const COMMIT_RACE_RETRY_SECONDS = 15;
const CONTINUATION_DELAY_SECONDS = 1;

/** @param {unknown} body */
export function isIndexableObjectEvent(body) {
  const key = /** @type {{object?: {key?: unknown}} | null | undefined} */ (body)?.object?.key;
  if (typeof key !== 'string' || !key) return true;
  return !NON_INDEXABLE_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/** @param {unknown} body */
function isContinuationEvent(body) {
  return (
    typeof body === 'object' &&
    body !== null &&
    /** @type {{continuation?: unknown}} */ (body).continuation === true
  );
}

/** @param {Env} env */
async function runBatch(env) {
  const sql = createSql(env.HYPERDRIVE.connectionString);
  let counts;
  try {
    counts = await processBatch(sql, env, (bytes, start, retry) =>
      extract(bytes, start, engines, retry),
    );
    if (counts.processed || counts.failed) console.log('File indexing batch', counts);
  } finally {
    await endSql(sql);
  }
  if (counts.needsContinuation && env.FILE_INDEX_QUEUE) {
    try {
      await env.FILE_INDEX_QUEUE.send(
        { continuation: true },
        { delaySeconds: CONTINUATION_DELAY_SECONDS },
      );
    } catch (error) {
      // The 15-minute cron safety sweep picks up any remaining pages.
      console.error('File indexing continuation enqueue failed', error);
    }
  }
  return counts;
}

export default {
  /** @param {ScheduledController} _event @param {Env} env */
  async scheduled(_event, env) {
    await runBatch(env);
  },

  /**
   * Event-driven trigger from R2 `object-create` notifications on `cookie-files`,
   * plus self-enqueued `{ continuation: true }` messages for multi-page or
   * early-yielded batches.
   *
   * @param {MessageBatch<unknown>} batch
   * @param {Env} env
   */
  async queue(batch, env) {
    const relevant = batch.messages.filter((message) => isIndexableObjectEvent(message.body));
    for (const message of batch.messages) {
      if (!relevant.includes(message)) message.ack();
    }
    if (relevant.length === 0) return;

    const onlyContinuations = relevant.every((message) => isContinuationEvent(message.body));
    try {
      const counts = await runBatch(env);
      const waitForCommit = !onlyContinuations && counts.processed === 0 && counts.failed === 0;
      for (const message of relevant) {
        if (waitForCommit && message.attempts <= 1 && !isContinuationEvent(message.body)) {
          message.retry({ delaySeconds: COMMIT_RACE_RETRY_SECONDS });
        } else {
          message.ack();
        }
      }
    } catch {
      for (const message of relevant) {
        if (message.attempts <= 1) message.retry({ delaySeconds: COMMIT_RACE_RETRY_SECONDS });
        else message.ack();
      }
    }
  },
};
