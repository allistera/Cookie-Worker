import { createSql, endSql } from '../../../shared/db.js';
import { MAX_ENRICHMENT_ATTEMPTS } from './enrich.js';
import { captureHandledException, redact } from './sentry.js';

// The first run normally takes seconds; by now it has finished or been cut off.
const FIRST_CHECK_DELAY_SECONDS = 60;
const RETRY_DELAY_SECONDS = 240;

/**
 * @typedef {{messageId: string, fromAddress: string, subject: string | null, bodyText: string | null}} EnrichmentRecord
 * @typedef {'done' | 'deferred' | 'failed'} EnrichmentOutcome
 */

/**
 * Asks for a second look at a stored message's AI sorting. Sent for every
 * message, because a first run that is cut off never gets to ask for one. Only
 * the id travels. Never rejects: the recovery cron covers a lost check.
 *
 * @param {import('./sentry.js').IngestEnv} env
 * @param {string} messageUuid
 * @returns {Promise<void>}
 */
export async function queueAiRetry(env, messageUuid) {
  if (!env.OPENAI_API_KEY) return;
  try {
    await env.AI_RETRY_QUEUE.send({ messageUuid }, { delaySeconds: FIRST_CHECK_DELAY_SECONDS });
  } catch (error) {
    console.log(JSON.stringify({ event: 'ai_retry_enqueue_failed', error: redact(error) }));
    captureHandledException('ai_retry_enqueue', error);
  }
}

/**
 * The enrichment input of a stored message.
 *
 * @param {Record<string, any>} row
 * @returns {EnrichmentRecord}
 */
export function enrichmentRecord(row) {
  return {
    messageId: row.message_id || `<${row.id}@recovery.cookie>`,
    fromAddress: row.from_address,
    subject: row.subject,
    bodyText: row.body_text,
  };
}

/**
 * Claims a message that still needs sorting. Stamping `updated_at` is the lease
 * the recovery cron uses too, so it passes over the row meanwhile. An overlap
 * is still safe: enrichMessage stands down when another run has completed.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} messageUuid
 * @returns {Promise<{state: 'claimed', record: EnrichmentRecord} | {state: 'finished'} | {state: 'busy'}>}
 */
export async function claimForRetry(sql, messageUuid) {
  return sql.begin(async (tx) => {
    const [row] = await tx`
      SELECT m.id, m.message_id, m.from_address, m.subject, m.body_text,
             ai.status, ai.enrichment_attempts,
             ai.updated_at < now() - interval '30 seconds' AS idle
      FROM message_ai ai
      JOIN messages m ON m.id = ai.message_id
      WHERE ai.message_id = ${messageUuid} AND NOT m.is_deleted
      FOR UPDATE OF ai
    `;
    if (
      !row ||
      !['pending', 'failed'].includes(row.status) ||
      row.enrichment_attempts >= MAX_ENRICHMENT_ATTEMPTS
    ) {
      return { state: /** @type {const} */ ('finished') };
    }
    if (!row.idle) return { state: /** @type {const} */ ('busy') };
    await tx`UPDATE message_ai SET updated_at = now() WHERE message_id = ${messageUuid}`;
    return { state: /** @type {const} */ ('claimed'), record: enrichmentRecord(row) };
  });
}

/**
 * Each message settles on its own, so one failure never redelivers the others.
 *
 * @param {MessageBatch<any>} batch
 * @param {import('./sentry.js').IngestEnv} env
 * @param {(env: import('./sentry.js').IngestEnv, record: EnrichmentRecord, messageUuid: string) => Promise<EnrichmentOutcome>} enrich
 * @returns {Promise<void>}
 */
export async function handleAiRetryBatch(batch, env, enrich) {
  await Promise.all(
    batch.messages.map(async (message) => {
      const outcome = await retrySorting(env, message.body?.messageUuid, enrich);
      console.log(JSON.stringify({ event: 'ai_retry', outcome, attempt: message.attempts }));
      // A spent daily budget ('deferred') will not be back within minutes, so
      // that message is left to the recovery cron.
      if (outcome === 'busy' || outcome === 'failed') {
        message.retry({ delaySeconds: RETRY_DELAY_SECONDS });
      } else {
        message.ack();
      }
    }),
  );
}

/**
 * @param {import('./sentry.js').IngestEnv} env
 * @param {unknown} messageUuid
 * @param {(env: import('./sentry.js').IngestEnv, record: EnrichmentRecord, messageUuid: string) => Promise<EnrichmentOutcome>} enrich
 * @returns {Promise<EnrichmentOutcome | 'finished' | 'busy' | 'invalid'>}
 */
async function retrySorting(env, messageUuid, enrich) {
  if (typeof messageUuid !== 'string') return 'invalid';
  try {
    const sql = createSql(env.HYPERDRIVE.connectionString);
    let claim;
    try {
      claim = await claimForRetry(sql, messageUuid);
    } finally {
      await endSql(sql);
    }
    return claim.state === 'claimed' ? await enrich(env, claim.record, messageUuid) : claim.state;
  } catch (error) {
    captureHandledException('ai_retry', error, [env.HYPERDRIVE.connectionString]);
    return 'failed';
  }
}
