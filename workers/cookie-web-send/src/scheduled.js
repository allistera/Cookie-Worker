// Ported from Cookie-Web's api/send.js — the scheduled-send half ("Send
// Later"): queueing, listing, cancelling, and the flush job the
// scheduled-send-flusher cron drives. Behaviorally identical; only the
// (req, res) mutation style becomes returning a Response.

import { retryWithBackoff } from '../../../shared/retry.js';
import { isTransientDbError } from '../../../shared/transient-db.js';
import { DeliveryError, findDelivery, stopUnconfirmedDelivery } from './deliveryLedger.js';
import {
  buildReadReceiptUrl,
  claimOutboundEmailQuota,
  deliverMail,
  parseRecipients,
  refundOutboundEmailQuota,
  resumeDelivery,
  storeSentMessage,
} from './outbound.js';

const MAX_PENDING_SCHEDULED_SENDS = 50;
// A scheduled send needs enough lead time that it can't fire before the
// composer has even finished closing — matches ScheduleMenu's own minimum.
const MIN_SCHEDULE_LEAD_MS = 60_000;
const FLUSH_BATCH_SIZE = 20;
// Workers cap the subrequests one invocation may make (50 on the free plan),
// and the flush route's invocation also carries its waitUntil legs: the
// out-of-office pass (up to AUTO_REPLY_SEND_LIMIT provider calls), the
// Meilisearch sync, and a Hyperdrive connection per SQL client. So deliveries
// are claimed against a rough budget of outbound calls rather than a row
// count: each row costs one provider call plus one Blob read per attachment.
// A batch of plain rows still fills FLUSH_BATCH_SIZE; a forward-heavy one
// claims fewer rows and leaves the rest for the next tick. The first row is
// always claimed, whatever it costs, so a large forward cannot starve.
const FLUSH_DELIVERY_SUBREQUEST_BUDGET = 20;
// Delivery plus the orphaned-upload sweep's Blob deletes stay under this; the
// sweep only gets what the batch left over.
const FLUSH_SUBREQUEST_BUDGET = 30;
const FLUSH_CONCURRENCY = 4;
const ATTACHMENT_FLUSH_CONCURRENCY = 1;
const SCHEDULED_SEND_LEASE_MINUTES = 15;
// After this many failed delivery attempts a scheduled send stops retrying
// and is surfaced to the user as failed, rather than silently retried on
// every flush forever.
const MAX_SCHEDULED_SEND_ATTEMPTS = 5;
// Resolved scheduled_sends rows and expired read receipts otherwise
// accumulate forever; the flush job is the only periodic cron trigger this
// app has, so it doubles as the sweep for both.
const RESOLVED_STATE_RETENTION_DAYS = 30;
// An upload the composer never sent is only reclaimable once it is old enough
// that no in-progress compose could still be holding it.
const ORPHAN_UPLOAD_RETENTION_HOURS = 24;
const ORPHAN_UPLOAD_SWEEP_LIMIT = 10;
const FLUSH_CLAIM_ATTEMPTS = 3;
const FLUSH_CLAIM_BASE_DELAY_MS = 500;
// deliverMail already tried to store the sent copy once; these are the
// further tries before the row is recorded as sent without one.
const SENT_COPY_REPAIR_ATTEMPTS = 2;
const SENT_COPY_REPAIR_BASE_DELAY_MS = 250;
const TRANSIENT_DB_ERROR_CODES = new Set([
  'CONNECT_TIMEOUT',
  '08006',
  '08001',
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
]);

// A future ISO timestamp at least MIN_SCHEDULE_LEAD_MS out; anything else
// (missing, unparsable, in the past, or too soon) is rejected. Exported for
// testing.
/** @param {unknown} sendAt */
export function parseScheduledFor(sendAt) {
  const timestamp = Date.parse(String(sendAt ?? ''));
  if (Number.isNaN(timestamp) || timestamp < Date.now() + MIN_SCHEDULE_LEAD_MS) return null;
  return new Date(timestamp).toISOString();
}

/** @param {unknown} value */
function normalizedTimestamp(value) {
  const timestamp = Date.parse(String(value ?? ''));
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : String(value ?? '');
}

/**
 * Match the original intent without revalidating resources or time relative to
 * now: a receipt must remain readable after its upload or reply is deleted.
 * @param {{recipients: string[], cc?: string[], bcc?: string[], subject: string, text: string, html: string | null, replyToMessageId: string | null, scheduledFor: unknown, attachmentIds?: string[], followUpAt?: unknown}} send
 */
export async function scheduledSendRequestHash({
  recipients,
  cc = [],
  bcc = [],
  subject,
  text,
  html,
  replyToMessageId,
  scheduledFor,
  attachmentIds = [],
  followUpAt,
}) {
  /** @type {Record<string, unknown>} */
  const fields = {
    recipients,
    subject,
    text,
    html: html ?? null,
    replyToMessageId,
    scheduledFor: normalizedTimestamp(scheduledFor),
    // postgres returns UUIDs in lower case after attachment resolution.
    attachmentIds: attachmentIds.map((id) => id.toLowerCase()),
    followUpAt:
      followUpAt === null || followUpAt === undefined ? null : normalizedTimestamp(followUpAt),
  };
  // Named only when used: a request stored before these lines existed keeps
  // the hash its replay is checked against.
  if (cc.length) fields.cc = cc;
  if (bcc.length) fields.bcc = bcc;
  return [
    ...new Uint8Array(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(fields))),
    ),
  ]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * @param {import('postgres').Sql | import('postgres').TransactionSql} sql
 * @param {string} userId
 * @param {string} requestId
 * @param {string} requestHash
 */
export async function findScheduledSend(sql, userId, requestId, requestHash) {
  const [existing] = await sql`
    SELECT id, to_addresses AS "toAddresses", subject, scheduled_for AS "scheduledFor",
      follow_up_at AS "followUpAt", status, last_error AS "lastError",
      request_hash AS "requestHash"
    FROM scheduled_sends WHERE user_id = ${userId} AND request_id = ${requestId}
  `;
  if (!existing) return null;
  const { requestHash: existingHash, ...scheduledSend } = existing;
  if (existingHash !== requestHash) {
    throw Object.assign(new Error('Request id already used for a different scheduled email'), {
      code: 'IDEMPOTENCY_CONFLICT',
    });
  }
  return scheduledSend;
}

// Inserts a pending scheduled_sends row, capped at MAX_PENDING_SCHEDULED_SENDS
// per user so a runaway client can't queue unbounded future sends. Returns
// null if the cap is hit, or replayed: true for a concurrently created request.
/**
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {{recipients: string[], cc?: string[], bcc?: string[], subject: string, text: string, html: string | null, replyToMessageId: string | null, scheduledFor: string, attachments?: any[], followUpAt?: string | null, requestId?: string | null}} send
 */
export async function createScheduledSend(
  sql,
  userId,
  {
    recipients,
    cc = [],
    bcc = [],
    subject,
    text,
    html,
    replyToMessageId,
    scheduledFor,
    attachments = [],
    followUpAt,
    requestId = null,
  },
) {
  const requestHash = requestId
    ? await scheduledSendRequestHash({
        recipients,
        cc,
        bcc,
        subject,
        text,
        html,
        replyToMessageId,
        scheduledFor,
        attachmentIds: attachments.map((attachment) => attachment.id),
        followUpAt,
      })
    : null;
  // The count-then-insert cap is not safe under READ COMMITTED on its own:
  // two concurrent transactions can both snapshot count = MAX - 1 and both
  // insert. A per-user transaction-scoped advisory lock serializes schedule
  // attempts so the cap actually holds.
  return sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${userId}::text)::bigint)`;
    if (requestId && requestHash) {
      const existing = await findScheduledSend(tx, userId, requestId, requestHash);
      if (existing) return { ...existing, replayed: true };
    }
    const [row] = await tx`
      INSERT INTO scheduled_sends
        (user_id, to_addresses, subject, body_text, body_html, reply_to_message_id, scheduled_for, follow_up_at, request_id, request_hash)
      SELECT ${userId}, ${recipients.join(', ')}, ${subject}, ${text}, ${html ?? null},
             ${replyToMessageId}::uuid, ${scheduledFor}::timestamptz, ${followUpAt ?? null}::timestamptz, ${requestId}, ${requestHash}
      WHERE (
        SELECT count(*) FROM scheduled_sends s
        WHERE s.user_id = ${userId} AND s.status = 'pending'
      ) < ${MAX_PENDING_SCHEDULED_SENDS}
      RETURNING id, to_addresses AS "toAddresses", subject, scheduled_for AS "scheduledFor",
                follow_up_at AS "followUpAt", status, last_error AS "lastError"
    `;
    if (!row) return null;
    if (cc.length || bcc.length) {
      // A statement of its own, so mail without copies still schedules while
      // migration 0114 (which adds these columns) is on its way. Mail with
      // copies fails here until then and rolls back, rather than going out
      // later to fewer people than it was addressed to.
      await tx`
        UPDATE scheduled_sends
        SET cc_addresses = ${cc.join(', ')}, bcc_addresses = ${bcc.join(', ')}
        WHERE id = ${row.id}
      `;
    }
    if (attachments.length) {
      // One statement for the whole list; ORDINALITY keeps the given order.
      await tx`
        INSERT INTO scheduled_send_attachments
          (scheduled_send_id, attachment_id, outbound_attachment_id, position)
        SELECT ${row.id},
               CASE WHEN picked.source = 'upload' THEN NULL ELSE picked.id END,
               CASE WHEN picked.source = 'upload' THEN picked.id END,
               (picked.ord - 1)::smallint
        FROM unnest(
          ${attachments.map((attachment) => attachment.id)}::uuid[],
          ${attachments.map((attachment) => (attachment.source === 'upload' ? 'upload' : 'inbound'))}::text[]
        ) WITH ORDINALITY AS picked(id, source, ord)
      `;
    }
    return row;
  });
}

/**
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 */
export async function listScheduledSends(sql, userId) {
  return sql`
    SELECT s.id, s.to_addresses AS "toAddresses", s.subject, s.scheduled_for AS "scheduledFor",
           s.follow_up_at AS "followUpAt", s.status, s.last_error AS "lastError"
    FROM scheduled_sends s
    WHERE s.user_id = ${userId} AND s.status IN ('pending', 'failed', 'uncertain')
    ORDER BY s.scheduled_for ASC
  `;
}

/** @param {unknown} err */
function isUndefinedScheduledAttachmentsTable(err) {
  const error = /** @type {{code?: string, message?: string}} */ (err);
  // Either half of the join can be missing mid-rollout: scheduled_send_attachments
  // arrives with 0059, outbound_attachments with 0060.
  return (
    error?.code === '42P01' &&
    /scheduled_send_attachments|outbound_attachments/i.test(String(error.message ?? ''))
  );
}

/**
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {string} id
 */
async function cancelScheduledSendWithoutAttachments(sql, userId, id) {
  return sql.begin(async (tx) => {
    const [row] = await tx`
      SELECT s.id, s.to_addresses AS "toAddresses",
             COALESCE(to_jsonb(s) ->> 'cc_addresses', '') AS "ccAddresses",
             COALESCE(to_jsonb(s) ->> 'bcc_addresses', '') AS "bccAddresses", s.subject,
             s.body_text AS "text", s.body_html AS "html",
             s.follow_up_at AS "followUpAt", s.reply_to_message_id AS "replyToMessageId", '[]'::jsonb AS attachments
      FROM scheduled_sends s
      WHERE s.id = ${id} AND s.user_id = ${userId} AND s.status = 'pending'
        AND NOT EXISTS (
          SELECT 1 FROM outbound_deliveries d
          WHERE d.user_id = s.user_id AND d.source_key = 'scheduled-send/' || s.id::text
        )
      FOR UPDATE
    `;
    if (!row) return null;
    await tx`DELETE FROM scheduled_sends WHERE id = ${id}`;
    return row;
  });
}

// The Cc and Bcc lines are read through to_jsonb here and in the flush claim:
// a column the row does not have yet reads as NULL instead of failing the
// query, so this release also runs before migration 0114 adds them.
//
// Only a still-pending row can be canceled — one already claimed by the
// flush job (status 'sending') or already resolved ('sent'/'failed') is
// left alone. Returns the full content so the client can reopen it in the
// composer, mirroring undoPendingSend's immediate-send equivalent.
/**
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {string} id
 */
export async function cancelScheduledSend(sql, userId, id) {
  try {
    return await sql.begin(async (tx) => {
      const [row] = await tx`
        SELECT s.id, s.to_addresses AS "toAddresses",
               COALESCE(to_jsonb(s) ->> 'cc_addresses', '') AS "ccAddresses",
               COALESCE(to_jsonb(s) ->> 'bcc_addresses', '') AS "bccAddresses", s.subject,
               s.body_text AS "text", s.body_html AS "html",
               s.follow_up_at AS "followUpAt", s.reply_to_message_id AS "replyToMessageId",
               COALESCE((
                 SELECT jsonb_agg(jsonb_build_object(
                   'id', COALESCE(a.id, oa.id),
                   'filename', COALESCE(a.filename, oa.filename),
                   'content_type', COALESCE(a.content_type, oa.content_type),
                   'size_bytes', COALESCE(a.size_bytes, oa.size_bytes),
                   'downloadable', COALESCE(a.blob_url, oa.blob_url) IS NOT NULL
                 ) ORDER BY ssa.position)
                 FROM scheduled_send_attachments ssa
                 LEFT JOIN attachments a ON a.id = ssa.attachment_id
                 LEFT JOIN outbound_attachments oa ON oa.id = ssa.outbound_attachment_id
                 WHERE ssa.scheduled_send_id = s.id
               ), '[]'::jsonb) AS attachments
        FROM scheduled_sends s
        WHERE s.id = ${id} AND s.user_id = ${userId} AND s.status = 'pending'
          AND NOT EXISTS (
            SELECT 1 FROM outbound_deliveries d
            WHERE d.user_id = s.user_id AND d.source_key = 'scheduled-send/' || s.id::text
          )
        FOR UPDATE
      `;
      if (!row) return null;
      await tx`DELETE FROM scheduled_sends WHERE id = ${id}`;
      return row;
    });
  } catch (err) {
    if (!isUndefinedScheduledAttachmentsTable(err)) throw err;
    return cancelScheduledSendWithoutAttachments(sql, userId, id);
  }
}

// Atomically claims up to `limit` due rows so two overlapping flush calls
// (e.g. a slow run overlapping the next tick) never send the same row twice
// — FOR UPDATE SKIP LOCKED lets a concurrent call skip rows this one already
// has locked instead of blocking on them.
//
// Reclaiming an expired 'sending' lease counts as an attempt: the previous
// delivery never resolved the row (the isolate died mid-send, or the result
// could not be recorded), and without counting it a row that reliably kills
// its isolate would be reclaimed forever. `reclaimed` marks such a row in the
// delivery's logs; it is charged quota like any other (see
// deliverScheduledSend).
/**
 * @param {import('postgres').Sql} sql
 * @param {number} limit
 */
async function claimDueScheduledSends(sql, limit) {
  try {
    // Window functions cannot share a query level with FOR UPDATE, so the
    // running cost is summed over the locked rows one level up. Rows locked
    // here but over budget are simply not updated and stay due.
    return await sql`
      WITH ranked AS (
        SELECT id AS send_id, row_number() OVER (
          PARTITION BY user_id ORDER BY scheduled_for, id
        ) AS turn
        FROM scheduled_sends
        WHERE (status = 'pending' AND GREATEST(scheduled_for, retry_at) <= now())
           OR (status = 'sending'
               AND claimed_at < now() - make_interval(mins => ${SCHEDULED_SEND_LEASE_MINUTES}))
      ), locked AS (
        SELECT id, turn, scheduled_for, status = 'sending' AS reclaimed,
               1 + (SELECT count(*) FROM scheduled_send_attachments ssa
                    WHERE ssa.scheduled_send_id = scheduled_sends.id) AS cost
        FROM scheduled_sends JOIN ranked ON send_id = id
        WHERE (status = 'pending' AND GREATEST(scheduled_for, retry_at) <= now())
           OR (status = 'sending'
               AND claimed_at < now() - make_interval(mins => ${SCHEDULED_SEND_LEASE_MINUTES}))
        ORDER BY turn, scheduled_for, id
        LIMIT ${limit}
        FOR UPDATE OF scheduled_sends SKIP LOCKED
      ), costed AS (
        SELECT id, reclaimed, cost,
               sum(cost) OVER (ORDER BY turn, scheduled_for, id) AS running_cost
        FROM locked
      )
      UPDATE scheduled_sends s
      SET status = 'sending', claimed_at = now(),
          attempts = s.attempts + CASE WHEN s.status = 'sending' THEN 1 ELSE 0 END
      FROM costed due
      WHERE s.id = due.id
        AND (due.running_cost = due.cost OR due.running_cost <= ${FLUSH_DELIVERY_SUBREQUEST_BUDGET})
      RETURNING s.id, s.user_id, due.reclaimed, s.to_addresses AS "toAddresses",
                COALESCE(to_jsonb(s) ->> 'cc_addresses', '') AS "ccAddresses",
                COALESCE(to_jsonb(s) ->> 'bcc_addresses', '') AS "bccAddresses", s.subject,
                s.body_text AS "text", s.body_html AS "html",
                s.follow_up_at AS "followUpAt", s.reply_to_message_id AS "replyToMessageId", s.attempts,
                COALESCE((
                  SELECT jsonb_agg(jsonb_build_object(
                    'id', COALESCE(a.id, oa.id),
                    'filename', COALESCE(a.filename, oa.filename),
                    'content_type', COALESCE(a.content_type, oa.content_type),
                    'size_bytes', COALESCE(a.size_bytes, oa.size_bytes),
                    'blob_url', COALESCE(a.blob_url, oa.blob_url),
                    'source', CASE WHEN oa.id IS NOT NULL THEN 'upload' ELSE 'inbound' END
                  ) ORDER BY ssa.position)
                  FROM scheduled_send_attachments ssa
                  LEFT JOIN attachments a ON a.id = ssa.attachment_id
                  LEFT JOIN outbound_attachments oa ON oa.id = ssa.outbound_attachment_id
                  WHERE ssa.scheduled_send_id = s.id
                ), '[]'::jsonb) AS attachments
    `;
  } catch (err) {
    if (!isUndefinedScheduledAttachmentsTable(err)) throw err;
    return sql`
      UPDATE scheduled_sends s
      SET status = 'sending', claimed_at = now(),
          attempts = s.attempts + CASE WHEN s.status = 'sending' THEN 1 ELSE 0 END
      FROM (
        SELECT id, status = 'sending' AS reclaimed FROM scheduled_sends
        WHERE (status = 'pending' AND GREATEST(scheduled_for, retry_at) <= now())
           OR (status = 'sending'
               AND claimed_at < now() - make_interval(mins => ${SCHEDULED_SEND_LEASE_MINUTES}))
        ORDER BY scheduled_for
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      ) due
      WHERE s.id = due.id
      RETURNING s.id, s.user_id, due.reclaimed, s.to_addresses AS "toAddresses",
                COALESCE(to_jsonb(s) ->> 'cc_addresses', '') AS "ccAddresses",
                COALESCE(to_jsonb(s) ->> 'bcc_addresses', '') AS "bccAddresses", s.subject,
                s.body_text AS "text", s.body_html AS "html",
                s.follow_up_at AS "followUpAt", s.reply_to_message_id AS "replyToMessageId", s.attempts,
                '[]'::jsonb AS attachments
    `;
  }
}

/** @param {unknown} err */
function isTransientDbConnectionError(err) {
  const code = /** @type {{code?: string}} */ (err)?.code;
  const message = err instanceof Error ? err.message : String(err);
  return (
    TRANSIENT_DB_ERROR_CODES.has(/** @type {string} */ (code)) ||
    /CONNECT_TIMEOUT|Failed to connect to database|ENETUNREACH/i.test(message)
  );
}

/**
 * @param {import('postgres').Sql} sql
 * @param {number} limit
 */
async function claimDueScheduledSendsWithRetry(sql, limit) {
  return retryWithBackoff(() => claimDueScheduledSends(sql, limit), {
    attempts: FLUSH_CLAIM_ATTEMPTS,
    baseDelayMs: FLUSH_CLAIM_BASE_DELAY_MS,
    isRetryable: isTransientDbConnectionError,
  });
}

/**
 * @param {import('postgres').Sql} sql
 * @param {string} id
 * @param {string} error
 * @param {number | null} [attempts]
 */
async function markScheduledSendFailed(sql, id, error, attempts = null) {
  await sql`
    UPDATE scheduled_sends
    SET status = 'failed', last_error = ${error},
        attempts = COALESCE(${attempts}, attempts), claimed_at = NULL
    WHERE id = ${id}
  `;
}

// Delivers one claimed row. Never leaves a row claimed ('sending' status)
// without resolving it to 'pending' (retry), 'sent', or 'failed', unless the
// database refuses that last write. Reports the sent copy's id alongside the
// outcome, but only when this attempt is the one that inserted it, so
// handleFlush can index the batch in one go and a replay (an expired lease
// redelivered under the same idempotency key) indexes nothing new.
//
// Once the provider has accepted the mail the row is recorded as sent, even
// when the sent copy cannot be stored: leaving it leased would have the flush
// reclaim it, spend another attempt and quota slot on every lease expiry, and
// finally mark failed a message that went out. The copy is repaired in place
// instead (storeSentMessage is idempotent on the provider id), and a copy that
// still cannot be stored is noted in last_error with that id.
/**
 * @param {import('postgres').Sql} sql
 * @param {any} row
 * @param {import('./outbound.js').SendServices} services
 * @returns {Promise<{status: string, storedMessageUuid: string | null}>}
 */
export async function deliverScheduledSend(sql, row, services) {
  const prior = await findDelivery(sql, row.user_id, `scheduled-send/${row.id}`);
  if (prior?.provider_id) {
    const repaired = await resumeDelivery(sql, prior, services);
    await sql`UPDATE scheduled_sends SET status = 'sent',
      sent_at = coalesce(sent_at, ${prior.accepted_at}::timestamptz),
      sent_message_id = ${repaired.messageUuid}, claimed_at = NULL
      WHERE id = ${row.id} AND user_id = ${row.user_id}`;
    return { status: 'sent', storedMessageUuid: repaired.inserted ? repaired.messageUuid : null };
  }
  if (row.attempts >= MAX_SCHEDULED_SEND_ATTEMPTS) {
    // Only an expired lease reaches here: every earlier attempt ended without
    // resolving the row, so stop instead of re-sending it yet again.
    await stopUnconfirmedDelivery(sql, row.user_id, `scheduled-send/${row.id}`);
    await sql`UPDATE scheduled_sends SET status = 'uncertain', claimed_at = NULL,
      last_error = 'Delivery needs confirmation before retrying' WHERE id = ${row.id}`;
    return { status: 'unconfirmed', storedMessageUuid: null };
  }
  const [owner] = await sql`SELECT 1 AS "exists" FROM users WHERE id = ${row.user_id}`;
  if (!owner) {
    await markScheduledSendFailed(sql, row.id, 'Owning user no longer exists');
    return { status: 'failed', storedMessageUuid: null };
  }

  // A reclaimed lease claims a slot like any other attempt. Nothing records
  // whether the attempt that let its lease expire got as far as claiming one
  // (it may have died on the owner lookup, or after refunding a provider
  // failure), so skipping the claim would let such a row go out unmetered.
  // Nor can it double-charge a slot that still counts: the quota is a
  // per-minute window, and a lease only expires after
  // SCHEDULED_SEND_LEASE_MINUTES, so any earlier claim is in a window that
  // has already rolled over. A redelivery the provider deduplicates gives its
  // slot back below.
  const quota = await claimOutboundEmailQuota(sql, row.user_id);
  if (!quota.authorized) {
    await markScheduledSendFailed(sql, row.id, 'Mailbox access is not provisioned');
    return { status: 'failed', storedMessageUuid: null };
  }
  if (!quota.quota_claimed) {
    // Rate-limited, not the message's fault — leave it pending for the next
    // flush instead of spending a retry attempt.
    await sql`UPDATE scheduled_sends SET status = 'pending', claimed_at = NULL,
      retry_at = date_trunc('minute', now()) + interval '1 minute' WHERE id = ${row.id}`;
    return { status: 'retried', storedMessageUuid: null };
  }

  const recipients = parseRecipients(row.toAddresses);
  const message = {
    recipients,
    cc: parseRecipients(row.ccAddresses),
    bcc: parseRecipients(row.bccAddresses),
    subject: row.subject,
    text: row.text,
    html: row.html,
    replyToMessageId: row.replyToMessageId,
    attachments: row.attachments ?? [],
    followUpAt: row.followUpAt,
  };
  let delivered;
  try {
    delivered = await deliverMail(
      sql,
      row.user_id,
      {
        ...message,
        idempotencyKey: `scheduled-send/${row.id}`,
        // The receipt URL is part of the provider payload, so it must remain
        // stable when an expired lease retries with the same idempotency key.
        readReceiptToken: row.id,
      },
      services,
    );
  } catch (err) {
    if (err instanceof DeliveryError && err.code === 'DELIVERY_NOT_SENT') {
      // Stopped before the provider was called (an attachment could not be
      // read, or another attachment send held this isolate's payload slot):
      // the row goes back without spending an attempt or its quota slot.
      await refundOutboundEmailQuota(sql, row.user_id);
      await sql`UPDATE scheduled_sends SET status = 'pending', claimed_at = NULL,
        retry_at = now() + interval '15 minutes', last_error = ${err.message} WHERE id = ${row.id}`;
      return { status: 'retried', storedMessageUuid: null };
    }
    if (err instanceof DeliveryError) {
      const terminal = ['DELIVERY_UNCERTAIN', 'DELIVERY_CONFLICT'].includes(err.code);
      const rejected = err.code === 'DELIVERY_REJECTED';
      if (rejected) await refundOutboundEmailQuota(sql, row.user_id);
      await sql`UPDATE scheduled_sends
        SET status = ${terminal ? 'uncertain' : rejected ? 'failed' : 'pending'},
            retry_at = now() + interval '15 minutes',
            last_error = ${err.message}, claimed_at = NULL, attempts = attempts + 1
        WHERE id = ${row.id}`;
      return {
        status: terminal ? 'unconfirmed' : rejected ? 'failed' : 'retried',
        storedMessageUuid: null,
      };
    }
    const attempts = row.attempts + 1;
    const errorMessage = /** @type {Error} */ (err).message;
    console.error(`scheduled send ${row.id} delivery failed (attempt ${attempts}):`, errorMessage);
    // A failed bookkeeping write can follow an ambiguous provider result.
    // Keep its quota charge and let the ledger enforce the original deadline.
    if (attempts >= MAX_SCHEDULED_SEND_ATTEMPTS) {
      await stopUnconfirmedDelivery(sql, row.user_id, `scheduled-send/${row.id}`);
      await sql`UPDATE scheduled_sends SET status = 'uncertain', attempts = ${attempts},
        last_error = 'Delivery needs confirmation before retrying', claimed_at = NULL
        WHERE id = ${row.id}`;
      return { status: 'unconfirmed', storedMessageUuid: null };
    }
    await sql`
      UPDATE scheduled_sends
      SET status = 'pending', retry_at = now() + interval '15 minutes', attempts = ${attempts}, last_error = ${errorMessage}, claimed_at = NULL
      WHERE id = ${row.id}
    `;
    return { status: 'retried', storedMessageUuid: null };
  }

  let { messageUuid, inserted } = delivered;
  /** @type {string | null} */
  let note = null;
  if (!messageUuid) {
    try {
      ({ messageUuid, inserted } = await retryWithBackoff(
        () =>
          storeSentMessage(
            sql,
            row.user_id,
            {
              ...message,
              resendId: delivered.resendId,
              readReceiptToken: buildReadReceiptUrl(row.id) ? row.id : null,
            },
            services,
          ),
        {
          attempts: SENT_COPY_REPAIR_ATTEMPTS,
          baseDelayMs: SENT_COPY_REPAIR_BASE_DELAY_MS,
          isRetryable: isTransientDbError,
        },
      ));
    } catch (err) {
      console.error(
        `scheduled send ${row.id} delivered but its sent copy could not be stored:`,
        /** @type {Error} */ (err).message,
      );
      note = `Sent as provider message ${delivered.resendId}, but the sent copy could not be saved`;
    }
  }

  // The provider id already had a stored copy: an expired lease redelivered
  // mail that went out the first time, the provider sent nothing new under the
  // stable idempotency key, and the slot claimed above goes back.
  if (messageUuid && !inserted) await refundOutboundEmailQuota(sql, row.user_id);

  // Independent of how the bookkeeping below goes: the copy is in Postgres, so
  // it belongs in the index even if the row cannot be marked sent.
  const storedMessageUuid = inserted ? messageUuid : null;
  try {
    await sql`
      UPDATE scheduled_sends
      SET status = 'sent', sent_at = now(), sent_message_id = ${messageUuid ?? null},
          claimed_at = NULL, last_error = ${note}
      WHERE id = ${row.id}
    `;
    return { status: 'sent', storedMessageUuid };
  } catch (err) {
    // Delivery is irreversible and succeeded. Leave the row leased as
    // `sending`: a later flush can safely reclaim it because the provider call
    // uses the stable scheduled-send idempotency key, and a reclaim that finds
    // the stored copy stores no second one and returns its quota slot.
    console.error(
      `scheduled send ${row.id} delivered but could not be marked sent:`,
      /** @type {Error} */ (err).message,
    );
    return { status: 'unconfirmed', storedMessageUuid };
  }
}

/**
 * @template T, R
 * @param {T[]} items
 * @param {number} concurrency
 * @param {(item: T) => Promise<R>} operation
 */
async function mapWithConcurrency(items, concurrency, operation) {
  /** @type {R[]} */
  const results = Array.from({ length: items.length });
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await operation(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

// Best-effort; a sweep failure must never block the flush job's actual
// purpose of sending due mail.
/**
 * @param {import('postgres').Sql} sql
 * @param {import('./outbound.js').SendServices} services
 * @param {number} blobDeleteBudget Subrequests the delivery batch left over.
 */
async function sweepResolvedState(sql, services, blobDeleteBudget) {
  try {
    await sql`
      DELETE FROM scheduled_sends
      WHERE status IN ('sent', 'failed')
        AND COALESCE(sent_at, created_at) < now() - make_interval(days => ${RESOLVED_STATE_RETENTION_DAYS})
    `;
    await sql`DELETE FROM message_read_receipts WHERE expires_at < now()`;
  } catch (err) {
    console.error('resolved-state sweep failed:', /** @type {Error} */ (err).message);
  }
  await sweepOrphanedUploads(sql, services, Math.min(ORPHAN_UPLOAD_SWEEP_LIMIT, blobDeleteBudget));
}

// A composer upload the user never sent (draft abandoned, tab closed) keeps
// its bytes in Blob forever otherwise. This flush is the only periodic cron
// this product has, so it doubles as that sweep too.
//
// Three things put a row out of reach: a pending scheduled send still needs
// it; a saved draft still references it, and a draft can sit untouched for
// weeks past this window; and a sent copy may share the same blob_url, since
// storeSentMessage records it on the sent message's own attachments row —
// deleting those bytes would empty an attachment still readable in Sent.
//
// Each orphan can cost one Blob delete, so a heavy delivery batch shrinks the
// sweep (or skips it) to keep the invocation inside its subrequest budget;
// whatever is left waits for a lighter tick.
/**
 * @param {import('postgres').Sql} sql
 * @param {import('./outbound.js').SendServices} _services
 * @param {number} limit
 */
async function sweepOrphanedUploads(sql, _services, limit) {
  if (limit <= 0) return;
  try {
    await sql`
      DELETE FROM outbound_attachments oa
      WHERE oa.id IN (
        SELECT candidate.id
        FROM outbound_attachments candidate
        WHERE candidate.created_at
                < now() - make_interval(hours => ${ORPHAN_UPLOAD_RETENTION_HOURS})
          AND NOT EXISTS (
            SELECT 1 FROM scheduled_send_attachments ssa
            WHERE ssa.outbound_attachment_id = candidate.id
          )
          AND NOT EXISTS (
            SELECT 1 FROM draft_attachments da
            WHERE da.outbound_attachment_id = candidate.id
          )
          AND NOT EXISTS (
            SELECT 1 FROM outbound_delivery_uploads du
            WHERE du.outbound_attachment_id = candidate.id
          )
        ORDER BY candidate.created_at
        LIMIT ${limit}
      )
      RETURNING oa.blob_url,
                NOT EXISTS (
                  SELECT 1 FROM attachments a WHERE a.blob_url = oa.blob_url
                ) AS "blobUnreferenced"
    `;
    // Migration 0103 queues physical deletion transactionally. Its consumer
    // rechecks live references and retains failed jobs for another attempt.
  } catch (err) {
    console.error('orphaned-upload sweep failed:', /** @type {Error} */ (err).message);
  }
}

// POST /send/flush — called on a schedule by the scheduled-send-flusher
// Worker cron over a service binding (never by the browser app),
// bearer-authenticated with a shared secret because this route is also
// publicly routable. Claims and delivers due scheduled sends in small
// batches so one slow invocation doesn't run unbounded.
/**
 * @param {import('postgres').Sql} sql
 * @param {import('./outbound.js').SendServices} services
 */
// Claims every due row and delivers it. Shared by the flush route (the cron
// safety net) and the ScheduledSendClock alarm (exact-time delivery); only
// the route adds the housekeeping sweeps around it.
/**
 * @param {import('postgres').Sql} sql
 * @param {import('./outbound.js').SendServices} services
 */
export async function flushDueScheduledSends(sql, services) {
  return (await flushDueBatch(sql, services)).summary;
}

// deliverScheduledSend resolves its own provider and storage failures, but a
// database error on its bookkeeping (the owner check, the quota claim, a
// failed/pending write) would otherwise reject the whole batch and skip the
// indexing of rows that did go out. Every such throw happens before the
// provider accepted anything, so the row is released for a retry that counts
// as an attempt (bounding a row that always throws); if even that write fails
// the lease expires and the next flush reclaims it.
/**
 * @param {import('postgres').Sql} sql
 * @param {any} row
 * @param {import('./outbound.js').SendServices} services
 * @returns {Promise<{status: string, storedMessageUuid: string | null}>}
 */
async function deliverClaimedRow(sql, row, services) {
  try {
    return await deliverScheduledSend(sql, row, services);
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    console.error(
      `scheduled send ${row.id} could not be processed${row.reclaimed ? ' (reclaimed lease)' : ''}:`,
      errorMessage,
    );
    try {
      await sql`
        UPDATE scheduled_sends
        SET status = 'pending', retry_at = now() + interval '15 minutes', attempts = attempts + 1, last_error = ${errorMessage},
            claimed_at = NULL
        WHERE id = ${row.id} AND status = 'sending'
      `;
    } catch (releaseErr) {
      console.error(
        `scheduled send ${row.id} could not be released for retry:`,
        /** @type {Error} */ (releaseErr).message,
      );
    }
    return { status: 'retried', storedMessageUuid: null };
  }
}

/**
 * @param {import('postgres').Sql} sql
 * @param {import('./outbound.js').SendServices} services
 */
async function flushDueBatch(sql, services) {
  const claimed = await claimDueScheduledSendsWithRetry(sql, FLUSH_BATCH_SIZE);
  const attachmentRows = claimed.filter((row) => row.attachments?.length);
  const ordinaryRows = claimed.filter((row) => !row.attachments?.length);
  // Attachment payloads are buffered for the provider. Keep those rows
  // serial so several large forwards cannot exhaust the isolate's memory.
  const [ordinaryResults, attachmentResults] = await Promise.all([
    mapWithConcurrency(ordinaryRows, FLUSH_CONCURRENCY, (row) =>
      deliverClaimedRow(sql, row, services),
    ),
    mapWithConcurrency(attachmentRows, ATTACHMENT_FLUSH_CONCURRENCY, (row) =>
      deliverClaimedRow(sql, row, services),
    ),
  ]);
  const results = [...ordinaryResults, ...attachmentResults];
  // One sync for the whole batch, not one per delivered row: a full flush
  // would otherwise fire FLUSH_BATCH_SIZE separate Postgres/Meilisearch
  // round trips for what is a single addDocuments call.
  services.indexSentMessages(
    results.flatMap((result) => (result.storedMessageUuid ? [result.storedMessageUuid] : [])),
  );
  return {
    summary: {
      claimed: claimed.length,
      sent: results.filter((result) => result.status === 'sent').length,
      retried: results.filter((result) => result.status === 'retried').length,
      failed: results.filter((result) => result.status === 'failed').length,
      unconfirmed: results.filter((result) => result.status === 'unconfirmed').length,
    },
    // The same estimate the claim budgeted with: a provider call per row plus
    // a Blob read per attachment.
    subrequests: claimed.reduce((total, row) => total + 1 + (row.attachments?.length ?? 0), 0),
  };
}

export async function handleFlush(sql, services) {
  try {
    const { summary, subrequests } = await flushDueBatch(sql, services);
    await sweepResolvedState(sql, services, FLUSH_SUBREQUEST_BUDGET - subrequests);
    return Response.json(summary);
  } catch (err) {
    console.error('POST /send/flush failed:', err);
    return Response.json({ error: 'Flush failed' }, { status: 500 });
  }
}
