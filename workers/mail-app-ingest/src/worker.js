import { withApplicationMetrics } from '../../../shared/applicationMetrics.js';
import { withSqlMetrics } from '../../../shared/sqlMetrics.js';
import * as Sentry from '@sentry/cloudflare';
import { enrichmentRecord, handleAiRetryBatch, queueAiRetry } from './aiRetryQueue.js';
import { deleteUploadedAttachments, uploadAttachments } from './attachments.js';
import {
  AI_MODEL,
  enrichMessage,
  isBlockedRegionError,
  MAX_ENRICHMENT_ATTEMPTS,
} from './enrich.js';
import { syncMessageToMeili } from '../../../shared/meiliSync.js';
import { pushInboxPing } from '../../../shared/inboxPush.js';
import { MimePartLimitError, parseEmail } from './parse.js';
import {
  sweepSearchDrift,
  sweepWorkspaceSearchDrift,
  WORKSPACE_SWEEP_CRON,
} from './searchDriftSweep.js';
import { purgeExpiredSpam } from './spamRetentionSweep.js';
import { purgeExpiredDrafts } from './draftRetentionSweep.js';
import { purgeExpiredMail } from './emailExpirySweep.js';
import { purgeExpiredNotificationEvents } from './notificationEventsSweep.js';
import { sweepStaleHeldTasks } from './heldTaskSweep.js';
import { runInboundHealthChecks } from './inboundHealth.js';
import { runDbHealthChecks } from './dbHealth.js';
import { createSql, endSql } from '../../../shared/db.js';
import { retryWithBackoff } from '../../../shared/retry.js';
import { setSpanAttributes } from '../../../shared/tracing.js';
import { isTransientDbError } from '../../../shared/transient-db.js';
import {
  captureHandledException,
  createSentryOptions,
  ingestSecrets,
  isTransientForwardError,
  redact,
} from './sentry.js';
import { attachmentsStored, emailAlreadyStored, storeEmail } from './store.js';

import { configureOpenAi } from '../../../shared/openai.js';
import { withResolvedSecrets } from '../../../shared/secrets.js';

const STORE_BUDGET_MS = 5000;
export const MAX_PARSE_BYTES = 10 * 1024 * 1024;
// Rows one recovery tick enriches, concurrently. Each still claims a slot of
// the shared inbound AI budget (exhaustion defers without spending an
// attempt), so this only bounds how fast a backlog drains, not what it costs.
export const RECOVERY_BATCH_SIZE = 10;
// One stable Sentry cron monitor per schedule. Sentry creates each monitor from
// its schedule on the first check-in, then reports a missed or failed run.
const SWEEPS_MONITOR = { slug: 'mail-app-ingest-sweeps', schedule: '*/15 * * * *' };
const WORKSPACE_SWEEP_MONITOR = {
  slug: 'mail-app-ingest-workspace-search-drift',
  schedule: WORKSPACE_SWEEP_CRON,
};

/**
 * @param {string} schedule
 * @returns {NonNullable<Parameters<typeof Sentry.withMonitor>[2]>}
 */
function monitorConfig(schedule) {
  return {
    schedule: { type: 'crontab', value: schedule },
    checkinMargin: 5,
    maxRuntime: 10,
    timezone: 'UTC',
  };
}

const worker = {
  /**
   * @param {ForwardableEmailMessage} message
   * @param {import('./sentry.js').IngestEnv} env
   * @param {ExecutionContext} ctx
   */
  async email(message, env, ctx) {
    configureOpenAi(env);
    const rawSize = message.rawSize ?? 0;
    if (rawSize > MAX_PARSE_BYTES) {
      console.log(JSON.stringify({ event: 'store_skipped_oversize', raw_size: rawSize }));
      setSpanAttributes({ 'cookie.ingest.outcome': 'skipped_oversize' });
      await forwardOriginal(message, env);
      return;
    }

    /** @type {Awaited<ReturnType<typeof parseEmail>>} */
    let record;
    /** @type {Promise<Awaited<ReturnType<typeof storeEmail>>> | null} */
    let storePromise = null;
    /** @type {import('postgres').Sql | null} */
    let sql = null;
    /** @type {Awaited<ReturnType<typeof storeEmail>> | null} */
    let storeResult = null;
    /** @type {Awaited<ReturnType<typeof uploadAttachments>> | null} */
    let uploaded = null;
    /** @type {string | null} */
    let ownerUserId = null;
    /** When true, a waitUntil task owns sql.end — main path must not end it. */
    let sqlOwnedByWaitUntil = false;

    try {
      record = await parseEmail(message);
    } catch (err) {
      // A boundary-line bomb is a permanent property of the message: storing
      // it would build an enormous MIME tree, and rethrowing would make the
      // MTA redeliver it forever. Treat it like the oversize case — skip
      // storage, forward once, accept.
      if (err instanceof MimePartLimitError) {
        console.log(
          JSON.stringify({
            event: 'store_skipped_mime_parts',
            boundary_lines: err.boundaryLines,
            raw_size: rawSize,
          }),
        );
        setSpanAttributes({ 'cookie.ingest.outcome': 'skipped_mime_parts' });
        await forwardOriginal(message, env);
        return;
      }
      // Any other parse failure is just as permanent: the same bytes break the
      // parser on every redelivery, so a retry only delays the bounce and the
      // mailbox never gets its copy. Report it, forward once, accept.
      console.log(
        JSON.stringify({
          event: 'store_skipped_parse_failed',
          error: err instanceof Error ? err.message : String(err),
          raw_size: rawSize,
        }),
      );
      setSpanAttributes({ 'cookie.ingest.outcome': 'skipped_parse_failed' });
      captureHandledException('parse', err, [], { raw_size: rawSize });
      await forwardOriginal(message, env);
      return;
    }

    try {
      sql = createSql(env.HYPERDRIVE.connectionString);
      // One read resolves the owner and checks for a duplicate; the store
      // below reuses the owner id rather than looking it up again.
      let owner;
      try {
        owner = await emailAlreadyStored(sql, record.messageId, env.OWNER_EMAIL);
      } catch (err) {
        // This first query opens the connection, and Hyperdrive sometimes
        // fails to reach the origin on that first try (Sentry COOKIE-WEB-9).
        // One more client delivers the message now instead of leaving it to
        // the sender's retry minutes later.
        if (!isTransientDbError(err)) throw err;
        console.log(JSON.stringify({ event: 'store_connection_retried' }));
        ctx.waitUntil(endSql(sql));
        sql = createSql(env.HYPERDRIVE.connectionString);
        owner = await emailAlreadyStored(sql, record.messageId, env.OWNER_EMAIL);
      }
      if (owner.alreadyStored) {
        storeResult = { outcome: 'duplicate', messageUuid: null };
      } else {
        ownerUserId = owner.userId;
        uploaded = await uploadAttachments(record.attachments, record.messageId, env.FILES);
        record.attachments = uploaded.attachments;
        for (const failure of uploaded.failures) {
          console.log(
            JSON.stringify({
              event: 'attachment_upload_failed',
              index: failure.index,
              message_id: record.messageId,
              error: redact(failure.error),
            }),
          );
          captureHandledException('attachment_upload', failure.error, [], {
            message_id: record.messageId,
            attachment_index: failure.index,
          });
        }
        storePromise = storeEmail(sql, record, owner.userId);
        storeResult = await withTimeout(storePromise, STORE_BUDGET_MS);
        if (storeResult.outcome === 'duplicate') {
          await discardUploadedAttachments(uploaded.attachments, env, record.messageId);
        }
      }
      console.log(
        JSON.stringify({
          event: 'stored',
          outcome: storeResult.outcome,
          message_id: record.messageId,
          raw_size: record.rawSize,
          attachments: record.attachments.length,
          attachments_skipped: uploaded?.skipped ?? 0,
          truncated: record.truncated,
        }),
      );
      // The trace's view of the same outcome: counts and flags, no identifiers.
      setSpanAttributes({
        'cookie.ingest.outcome': storeResult.outcome,
        'cookie.ingest.attachments': record.attachments.length,
        'cookie.ingest.attachments_skipped': uploaded?.skipped ?? 0,
        'cookie.ingest.truncated': record.truncated,
      });
    } catch (err) {
      console.log(
        JSON.stringify({
          event: 'store_failed',
          error: redact(err, env.HYPERDRIVE.connectionString),
          message_id: record?.messageId,
          raw_size: record?.rawSize ?? rawSize,
        }),
      );
      // A store that only ran past the budget keeps going in waitUntil below
      // and usually commits seconds later (Sentry COOKIE-WEB-Q: every event
      // was stored exactly once). Its outcome is what matters, so a timeout
      // reports only if that late store fails (store_late); the MTA retry
      // covers a store that never settles.
      const lateStore = Boolean(storePromise && record && isStoreTimeout(err) && sql);
      setSpanAttributes({ 'cookie.ingest.outcome': lateStore ? 'store_late' : 'store_failed' });
      if (!lateStore) {
        captureHandledException('store', err, [env.HYPERDRIVE.connectionString], {
          message_id: record?.messageId,
          raw_size: record?.rawSize ?? rawSize,
        });
      }
      // Only keep the store running past the budget; hard failures are already done.
      if (lateStore && storePromise && record && sql) {
        sqlOwnedByWaitUntil = true;
        const lateSql = sql;
        const lateRecord = record;
        const apiKey = env.OPENAI_API_KEY;
        const lateAttachments = uploaded?.attachments ?? [];
        const lateUserId = ownerUserId;
        const connectionString = env.HYPERDRIVE.connectionString;
        ctx.waitUntil(
          storePromise
            .then(async (lateResult) => {
              console.log(
                JSON.stringify({
                  event: 'stored_late',
                  outcome: lateResult.outcome,
                  message_id: lateRecord.messageId,
                }),
              );
              if (lateResult.outcome === 'duplicate') {
                await discardUploadedAttachments(lateAttachments, env, lateRecord.messageId);
              }
              if (lateResult.outcome === 'inserted' && lateResult.messageUuid) {
                await queueAiRetry(env, lateResult.messageUuid);
                // No task wait, as on the on-time path below.
                await Promise.allSettled([
                  syncMessageToMeili(lateSql, env, lateResult.messageUuid, {
                    waitForTask: false,
                  }),
                  pushStoredEmailPing(lateSql, env, lateUserId, lateResult.messageUuid),
                ]);
                if (apiKey) {
                  await runAiEnrichment(env, lateRecord, lateResult.messageUuid, 'email_late');
                }
              }
            })
            .catch(async (lateErr) => {
              captureHandledException('store_late', lateErr, [connectionString], {
                message_id: lateRecord.messageId,
              });
              await discardUnstoredAttachments(
                lateAttachments,
                env,
                lateUserId,
                lateRecord.messageId,
              );
            })
            .finally(() => endSql(lateSql)),
        );
      } else if (uploaded?.attachments.length) {
        ctx.waitUntil(
          discardUnstoredAttachments(uploaded.attachments, env, ownerUserId, record?.messageId),
        );
      }
      // Storage did not commit, as far as this delivery can tell. Accepting (and forwarding) would drop the
      // message from Cookie with no MTA retry. Idempotent store makes a
      // retry safe, including when a timed-out write later commits via
      // waitUntil.
      if (!storeResult) {
        if (sql && !sqlOwnedByWaitUntil) ctx.waitUntil(endSql(sql));
        throw err;
      }
    }

    if (
      sql &&
      !sqlOwnedByWaitUntil &&
      record &&
      storeResult?.outcome === 'inserted' &&
      storeResult.messageUuid
    ) {
      // Scheduled before forwarding: a transient forward error rethrows so
      // the MTA retries, and that retry finds the message already stored (a
      // duplicate) and would schedule neither step again.
      //
      // No OPENAI_API_KEY condition here: search indexing is not AI work, and
      // gating it on the classification credential meant a rotated or missing
      // key silently stopped all new mail from being searchable. That was
      // survivable when Meilisearch was one leg of a three-leg search; it is
      // the whole product now. runAiEnrichment guards the key itself.
      //
      // Classification stays after the sync rather than beside it, so an
      // unclassified document can never land in the index after the
      // classified one. The sync only waits for Meilisearch to accept the
      // document, not to finish indexing it: tasks run in enqueue order, so
      // the classified push still lands last, and polling here could eat up
      // to 20s of the waitUntil budget before classification even started.
      // It leaves the row unstamped; the classified sync (or the drift sweep)
      // stamps it. If the budget still runs out, the message_ai row stays
      // pending for the retry queue, and after it the recovery cron.
      sqlOwnedByWaitUntil = true;
      const ingestSql = sql;
      const enrichRecord = record;
      const messageUuid = storeResult.messageUuid;
      const storedUserId = ownerUserId;
      ctx.waitUntil(
        Promise.all([
          queueAiRetry(env, messageUuid),
          Promise.allSettled([
            syncMessageToMeili(ingestSql, env, messageUuid, { waitForTask: false }),
            pushStoredEmailPing(ingestSql, env, storedUserId, messageUuid),
          ])
            .then(() => endSql(ingestSql))
            .then(() => runAiEnrichment(env, enrichRecord, messageUuid, 'email')),
        ]),
      );
    }

    try {
      setSpanAttributes({
        'cookie.forward.outcome': await forwardOriginal(message, env, record?.messageId),
      });
    } catch (err) {
      // Transient forward errors propagate so the sending MTA retries
      // (idempotent storage makes the retry safe). Permanent errors would
      // retry forever and bounce, so once the message is safely stored we
      // accept it and only log the lost forward.
      setSpanAttributes({
        'cookie.forward.outcome': isTransientForwardError(err)
          ? 'failed_transient'
          : 'failed_permanent',
      });
      if (!storeResult || !isPermanentForwardError(err)) {
        // Transient errors are filtered out of Sentry (see createSentryOptions),
        // so this log line is their only trail.
        if (isTransientForwardError(err)) {
          console.log(
            JSON.stringify({
              event: 'forward_failed_transient',
              error: redact(err, env.HYPERDRIVE.connectionString),
              message_id: record?.messageId,
            }),
          );
        }
        if (sql && !sqlOwnedByWaitUntil) ctx.waitUntil(endSql(sql));
        throw err;
      }
      console.log(
        JSON.stringify({
          event: 'forward_failed_permanent',
          error: redact(err, env.HYPERDRIVE.connectionString),
          message_id: record?.messageId,
        }),
      );
      // A sender that failed authentication, or whose mail Gmail refused as
      // spam, is not something Cookie can fix, and the message is already
      // stored and classified above.
      if (!isSenderCausedForwardError(err)) {
        captureHandledException('forward', err, [env.HYPERDRIVE.connectionString], {
          message_id: record?.messageId,
          permanent: true,
        });
      }
    }

    if (sql && !sqlOwnedByWaitUntil) ctx.waitUntil(endSql(sql));
  },

  /**
   * Looks again at messages stored a minute or more ago and sorts any whose
   * first run did not finish.
   * @param {MessageBatch<any>} batch
   * @param {import('./sentry.js').IngestEnv} env
   */
  async queue(batch, env) {
    configureOpenAi(env);
    await handleAiRetryBatch(batch, env, (_env, record, messageUuid) =>
      runAiEnrichment(env, record, messageUuid, 'queue'),
    );
  },

  /**
   * Repairs interrupted best-effort enrichment without touching delivery.
   * @param {ScheduledController} controller
   * @param {import('./sentry.js').IngestEnv} env
   * @param {ExecutionContext} ctx
   */
  async scheduled(controller, env, ctx) {
    if (controller.cron === WORKSPACE_SWEEP_CRON) {
      await Sentry.withMonitor(
        WORKSPACE_SWEEP_MONITOR.slug,
        () => {
          const repair = sweepWorkspaceSearchDrift(env, { createSql });
          ctx.waitUntil(repair);
          return repair;
        },
        monitorConfig(WORKSPACE_SWEEP_MONITOR.schedule),
      );
      return;
    }
    configureOpenAi(env);
    await Sentry.withMonitor(
      SWEEPS_MONITOR.slug,
      async () => {
        // The sweeps run side by side so one failure cannot stop another, and the
        // handler awaits them all so the cron invocation lives until they finish
        // rather than ending at return with the work cut short.
        const sweeps = Promise.allSettled([
          recoverPendingEnrichment(env),
          sweepSearchDrift(env, { createSql }),
          purgeExpiredSpam(env, { createSql }),
          purgeExpiredDrafts(env, { createSql }),
          purgeExpiredMail(env, { createSql }),
          purgeExpiredNotificationEvents(env, { createSql }),
          sweepStaleHeldTasks(env, { createSql }),
        ]);
        ctx.waitUntil(sweeps);
        for (const result of await sweeps) {
          // Each sweep reports its own failures; this only catches one that escaped.
          if (result.status === 'rejected') {
            captureHandledException('scheduled', result.reason, ingestSecrets(env));
          }
        }
        // Only after the ingest sweeps, and neither throws: a failing health
        // check cannot change the outcome of the sweeps or the cron.
        await runInboundHealthChecks(env, { createSql });
        await runDbHealthChecks(env, { createSql });
      },
      monitorConfig(SWEEPS_MONITOR.schedule),
    );
  },
};

/**
 * AI is strictly best-effort and receives a fresh Hyperdrive client after the
 * ingest connection is closed. Failures never affect forwarding.
 *
 * `trigger` says which invocation is running the enrichment. OpenAI refuses
 * a call made while handling mail from a server in a region it does not
 * serve, whatever the Worker does about it; the failed row is left for the
 * retry queue, so on an email that refusal is a deferral to log, not an
 * error to report. The queue and the cron have no sender, so the same refusal
 * there is unexpected and is reported like any other failure.
 * @param {import('./sentry.js').IngestEnv} env
 * @param {any} record
 * @param {string} messageUuid
 * @param {'email' | 'email_late' | 'queue' | 'recovery'} trigger
 * @returns {Promise<import('./aiRetryQueue.js').EnrichmentOutcome>} 'deferred'
 *   when the daily AI budget is spent
 */
async function runAiEnrichment(env, record, messageUuid, trigger) {
  if (!env.OPENAI_API_KEY) return 'failed';
  const sql = createSql(env.HYPERDRIVE.connectionString);
  try {
    const { changed, deferred } = await enrichMessage(
      sql,
      record,
      messageUuid,
      env.OPENAI_API_KEY,
      env.AI_MODEL || AI_MODEL,
    );
    // Nothing indexed moved (already classified, user verdict, budget
    // deferral), so the document the ingest sync pushed is still current.
    if (changed) {
      await Promise.allSettled([
        syncMessageToMeili(sql, env, messageUuid),
        pushEnrichedEmailPing(sql, env, messageUuid),
      ]);
    }
    return deferred ? 'deferred' : 'done';
  } catch (err) {
    if ((trigger === 'email' || trigger === 'email_late') && isBlockedRegionError(err)) {
      console.log(
        JSON.stringify({
          event: 'ai_enrichment_deferred',
          reason: 'blocked_region',
          message_id: record.messageId,
        }),
      );
      return 'failed';
    }
    console.log(
      JSON.stringify({
        event: 'ai_enrichment_failed',
        error: redact(err, env.HYPERDRIVE.connectionString, env.OPENAI_API_KEY),
        message_id: record.messageId,
      }),
    );
    captureHandledException(
      'ai_enrichment',
      err,
      [env.HYPERDRIVE.connectionString, env.OPENAI_API_KEY],
      { message_id: record.messageId, late: trigger === 'email_late' },
    );
    return 'failed';
  } finally {
    await endSql(sql);
  }
}

/**
 * Best-effort inbox ping for a newly stored message, carrying the
 * browser_notification_events id when the insert trigger (or a conditions
 * rule) created one.
 *
 * @param {import('postgres').Sql} sql
 * @param {import('./sentry.js').IngestEnv} env
 * @param {string | null} userId
 * @param {string} messageUuid
 */
async function pushStoredEmailPing(sql, env, userId, messageUuid) {
  if (!env.INBOX_PUSH || !userId) return;
  try {
    const [event] = await sql`
      SELECT event_id FROM browser_notification_events WHERE message_id = ${messageUuid} LIMIT 1
    `;
    await pushInboxPing(
      env,
      userId,
      event?.event_id ? { op: 'INSERT', event_id: event.event_id } : { op: 'INSERT' },
    );
  } catch (err) {
    console.log(
      JSON.stringify({
        event: 'inbox_push_lookup_failed',
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }
}

/**
 * Best-effort inbox ping after AI enrichment finishes. If an AI rule forced a
 * push notification event for a muted thread, sends `INSERT` with its
 * `event_id`; otherwise sends a plain `UPDATE`.
 *
 * @param {import('postgres').Sql} sql
 * @param {import('./sentry.js').IngestEnv} env
 * @param {string} messageUuid
 */
async function pushEnrichedEmailPing(sql, env, messageUuid) {
  if (!env.INBOX_PUSH) return;
  try {
    const [row] = await sql`
      SELECT m.user_id, b.event_id
      FROM messages m
      LEFT JOIN browser_notification_events b
        ON b.message_id = m.id AND b.force_notify
      WHERE m.id = ${messageUuid}
      LIMIT 1
    `;
    if (!row?.user_id) return;
    await pushInboxPing(
      env,
      row.user_id,
      row.event_id ? { op: 'INSERT', event_id: row.event_id } : { op: 'UPDATE' },
    );
  } catch (err) {
    console.log(
      JSON.stringify({
        event: 'inbox_push_lookup_failed',
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }
}

/**
 * After a failed store. The connection can drop once the email has committed,
 * so its files go only when the database confirms that no email holds them.
 * When it cannot say, they stay: an unused file costs less than a lost one.
 *
 * @param {{blob_url?: string | null}[]} attachments
 * @param {import('./sentry.js').IngestEnv} env
 * @param {string | null} userId
 * @param {string | undefined} messageId
 */
async function discardUnstoredAttachments(attachments, env, userId, messageId) {
  const keys = attachments.flatMap(({ blob_url: key }) => (key ? [key] : []));
  if (!keys.length || !userId) return;
  /** @type {import('postgres').Sql | null} */
  let sql = null;
  try {
    sql = createSql(env.HYPERDRIVE.connectionString);
    if (await attachmentsStored(sql, userId, keys)) return;
  } catch (error) {
    console.log(
      JSON.stringify({
        event: 'attachment_blobs_kept',
        count: keys.length,
        message_id: messageId,
        error: redact(error, env.HYPERDRIVE.connectionString),
      }),
    );
    return;
  } finally {
    if (sql) await endSql(sql);
  }
  await discardUploadedAttachments(attachments, env, messageId);
}

/**
 * @param {{blob_url?: string | null}[]} attachments
 * @param {import('./sentry.js').IngestEnv} env
 * @param {string | undefined} messageId
 */
async function discardUploadedAttachments(attachments, env, messageId) {
  try {
    const deleted = await deleteUploadedAttachments(attachments, env.FILES);
    if (deleted > 0) {
      console.log(
        JSON.stringify({
          event: 'attachment_blobs_deleted',
          count: deleted,
          message_id: messageId,
        }),
      );
    }
  } catch (error) {
    console.log(
      JSON.stringify({
        event: 'attachment_blob_cleanup_failed',
        message_id: messageId,
        error: redact(error),
      }),
    );
    captureHandledException('attachment_cleanup', error, [], {
      message_id: messageId,
    });
  }
}

/**
 * @param {import('./sentry.js').IngestEnv} env
 */
export async function recoverPendingEnrichment(env) {
  if (!env.OPENAI_API_KEY) return;
  let rows;
  try {
    rows = await retryWithBackoff(
      async () => {
        const sql = createSql(env.HYPERDRIVE.connectionString);
        try {
          return await sql.begin(async (tx) => {
            // 'completed' rows are never candidates: enrichMessage no-ops the
            // moment classification has completed (Meilisearch generates a
            // message's embedding itself once the message is indexed, so
            // there is no longer a post-classification step this sweep needs
            // to recover). A 'completed' branch here without real pending
            // work would just re-select and re-stamp the same rows forever
            // on this 15-minute cron.
            const candidates = await tx`
              SELECT m.id, m.message_id, m.from_address, m.subject, m.body_text
              FROM message_ai ai
              JOIN messages m ON m.id = ai.message_id
              JOIN users u ON u.id = m.user_id
              WHERE u.email = ${env.OWNER_EMAIL}
                AND NOT m.is_deleted
                AND ai.status IN ('pending', 'failed')
                -- A row that has failed MAX_ENRICHMENT_ATTEMPTS times stays
                -- failed rather than spending the shared AI budget forever.
                AND ai.enrichment_attempts < ${MAX_ENRICHMENT_ATTEMPTS}
                AND ai.updated_at < now() - interval '2 minutes'
              ORDER BY ai.updated_at
              LIMIT ${RECOVERY_BATCH_SIZE}
              FOR UPDATE OF ai SKIP LOCKED
            `;
            if (candidates.length > 0) {
              // Re-stamp updated_at while holding the row locks: this doubles as a
              // lease, so a concurrent cron's staleness filter (updated_at < now()
              // - 2 minutes) skips these rows instead of enriching them twice.
              // Writes downstream stay idempotent either way — the lease only
              // avoids duplicated OpenAI spend.
              await tx`
                UPDATE message_ai
                SET updated_at = now()
                WHERE message_id IN ${tx(candidates.map((row) => row.id))}
              `;
            }
            return candidates;
          });
        } finally {
          await endSql(sql);
        }
      },
      { attempts: 3, isRetryable: isTransientDbError },
    );
  } catch (err) {
    captureHandledException('ai_recovery', err, ingestSecrets(env));
    return;
  }
  if (!Array.isArray(rows)) return;
  await Promise.all(
    rows.map((row) => runAiEnrichment(env, enrichmentRecord(row), row.id, 'recovery')),
  );
  console.log(JSON.stringify({ event: 'ai_recovery_complete', attempted: rows.length }));
}

export default Sentry.withSentry(
  createSentryOptions,
  withApplicationMetrics(
    withSqlMetrics(withResolvedSecrets(worker), 'mail-app-ingest'),
    'mail-app-ingest',
  ),
);

/**
 * Gmail's auto-forwarding rewrites the envelope sender to
 * `<account>+caf_=<recipient local>=<recipient domain>@<account domain>`, so
 * a delivery carrying that sender for `mailbox` came out of that mailbox.
 *
 * The envelope sender is unauthenticated, and that is acceptable here: a
 * forged one only costs the mailbox its copy, never Cookie's stored one.
 *
 * @param {unknown} envelopeFrom
 * @param {unknown} mailbox
 */
export function isAutoForwardedFrom(envelopeFrom, mailbox) {
  const [local, domain] = String(mailbox ?? '')
    .toLowerCase()
    .split('@');
  if (!local || !domain) return false;
  const sender = String(envelopeFrom ?? '').toLowerCase();
  return sender.startsWith(`${local}+caf_=`) && sender.endsWith(`@${domain}`);
}

/**
 * Sends the original on to `FORWARD_TO`, except when that mailbox is where the
 * message was auto-forwarded from. It keeps its own copy, so sending the
 * message back adds nothing, and Gmail rate limits those copies (`421 4.7.28`)
 * like any other mail, which made the handler throw and Gmail redeliver a
 * message Cookie had already stored, for hours at a time.
 *
 * @param {ForwardableEmailMessage} message
 * @param {{FORWARD_TO: string}} env
 * @param {string} [messageId]
 * @returns {Promise<'forwarded' | 'skipped_auto_forwarded'>}
 */
async function forwardOriginal(message, env, messageId) {
  if (isAutoForwardedFrom(message.from, env.FORWARD_TO)) {
    console.log(JSON.stringify({ event: 'forward_skipped_auto_forwarded', message_id: messageId }));
    return 'skipped_auto_forwarded';
  }
  await message.forward(env.FORWARD_TO);
  return 'forwarded';
}

// Cloudflare refuses to forward mail whose sender failed SPF, DKIM, or DMARC.
const UNAUTHENTICATED_SENDER_ERROR = /non-authenticated emails cannot be forwarded/iu;

// Gmail refuses the forwarded copy of mail it judges to be spam with
// "550 5.7.1 ... this message is likely unsolicited mail". Its other 5.7.1
// refusals (a low-reputation sending domain or address) do not match: those
// point at Cookie's own forwarding path and stay reported.
const UNSOLICITED_MAIL_ERROR = /likely unsolicited mail/iu;

// Gmail's own DMARC refusal, "550 5.7.26 Unauthenticated email from <domain> is
// not accepted due to domain's DMARC policy", for mail Cloudflare let through.
const DMARC_REFUSAL_ERROR =
  /unauthenticated email from \S+ is not accepted due to domain's dmarc/iu;

const PERMANENT_FORWARD_ERRORS = [
  // Cloudflare includes the upstream SMTP result in this fixed wrapper.
  // A permanent 5xx refusal cannot be repaired by redelivering the same mail.
  /^could not send email:.*permanent error \(5\d\d\):/isu,
  UNAUTHENTICATED_SENDER_ERROR,
  /destination address (?:is )?not verified/iu,
];

/**
 * A permanent forward failure that is the sender's doing rather than a fault
 * in Cookie's configuration: logged, never reported (Sentry COOKIE-WEB-9 for
 * unauthenticated senders, COOKIE-WEB-1T for mail Gmail refused as spam,
 * COOKIE-WEB-1Z for mail Gmail refused under the sender's DMARC policy).
 *
 * @param {unknown} err
 */
function isSenderCausedForwardError(err) {
  const text = err instanceof Error ? err.message : String(err);
  return [UNAUTHENTICATED_SENDER_ERROR, UNSOLICITED_MAIL_ERROR, DMARC_REFUSAL_ERROR].some(
    (pattern) => pattern.test(text),
  );
}

/**
 * @param {unknown} err
 */
export function isPermanentForwardError(err) {
  const text = err instanceof Error ? err.message : String(err);
  return PERMANENT_FORWARD_ERRORS.some((pattern) => pattern.test(text));
}

/**
 * @param {unknown} err
 */
export function isStoreTimeout(err) {
  return err instanceof Error && err.message.startsWith('store timed out');
}

// Shared with cookie-web-messages, which retries reads on the same errors.
export { isTransientDbError };

/**
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @returns {Promise<T>}
 */
export function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => finish(reject, new Error(`store timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => finish(resolve, value),
      (error) => finish(reject, error),
    );
  });
}
