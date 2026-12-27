import { wrapApiWorker } from '../../../shared/instrument.js';
import { authFailureResponse, verifyAccessToken } from '../../../shared/auth-jwt.js';
import { createSql, endSql, withUserSql } from '../../../shared/db.js';
import { preflightResponse, withCors } from '../../../shared/cors.js';
import { bodyErrorResponse, readJsonBody, withJsonBody } from '../../../shared/read-body.js';
import { methodNotAllowed, notFound } from '../../../shared/router.js';
import { readStoredFile } from '../../../shared/storedFiles.js';
import { timingSafeEqualStrings } from '../../../shared/auth.js';
import { syncMessageToMeili, syncMessagesToMeili } from '../../../shared/meiliSync.js';
import { pushInboxPing } from '../../../shared/inboxPush.js';
import { validId } from '../../../shared/pagination.js';
import {
  deliverMail,
  parseFollowUpAt,
  immediateSendIdempotencyKey,
  claimDailySendAllowance,
  claimOutboundEmailQuota,
  ownedReplyToMessageId,
  parseAttachmentIds,
  refundOutboundEmailQuota,
  resolveOwnedAttachments,
  reconcileOutboundDeliveries,
  resumeDelivery,
  validateOutboundMessage,
} from './outbound.js';
import {
  cancelScheduledSend,
  createScheduledSend,
  findScheduledSend,
  handleFlush,
  listScheduledSends,
  parseScheduledFor,
  scheduledSendRequestHash,
} from './scheduled.js';
import { handleAttachments } from './attachments.js';
import { handleFollowUp } from './followUp.js';
import { handleInvitationReply } from './invitationReply.js';
import { flushWithOutOfOffice, runOutOfOfficeInBackground } from './outOfOffice.js';
import { captureHandledException, createSentryOptions } from './sentry.js';
import { sendEmail, USER_SEND_PROVIDER_TIMEOUT_MS } from './emailProvider.js';
import { DeliveryError, findDelivery } from './deliveryLedger.js';
import { consumeSendConfirmation, createSendConfirmation } from './sendConfirmation.js';
import { sendErrorResponse } from './sendErrorContract.js';
import { internalCaller } from '../../../shared/internal-identity.js';

// Names the single ScheduledSendClock instance (see scheduledSendClock.js).
const SCHEDULED_SEND_CLOCK_NAME = 'scheduled-sends';

// Asks the clock to fire no later than `scheduledFor`. Best-effort: the
// flusher cron still delivers anything the alarm misses, so a failure here is
// logged and never fails the request that queued the send.
/**
 * @param {any} env
 * @param {Date | string | number} scheduledFor
 */
async function armScheduledSendClock(env, scheduledFor) {
  if (!env.SCHEDULED_SEND_CLOCK) return;
  try {
    const clock = env.SCHEDULED_SEND_CLOCK.get(
      env.SCHEDULED_SEND_CLOCK.idFromName(SCHEDULED_SEND_CLOCK_NAME),
    );
    const response = await clock.fetch('https://scheduled-send-clock/arm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ at: new Date(scheduledFor).toISOString() }),
    });
    if (!response.ok) throw new Error(`clock responded ${response.status}`);
  } catch (err) {
    console.log(
      JSON.stringify({
        event: 'scheduled_send_arm_failed',
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }
}
// Outbound messages can include HTML bodies; keep Vercel's 4.5 MB cap for
// send, but use the shared helper for consistent JSON error handling.
const MAX_BODY_BYTES = 4.5 * 1024 * 1024;
const DAILY_LIMIT_ERROR = 'Daily email limit reached; try again later';

export { createSql };

/**
 * @param {import('postgres').Sql} sql
 * @param {import('./sentry.js').SendEnv} env
 * @param {string[]} messageUuids
 */
async function pushInboxForMessages(sql, env, messageUuids) {
  if (!env.INBOX_PUSH || !messageUuids.length) return;
  const rows = await sql`
    SELECT DISTINCT user_id FROM messages WHERE id = ANY(${messageUuids}::uuid[])
  `;
  await Promise.allSettled(rows.map((row) => pushInboxPing(env, row.user_id, { op: 'INSERT' })));
}

/**
 * Runs a best-effort search sync and inbox ping after the response has been
 * handed back.
 *
 * fetch closes the request-scoped client in its `finally` as soon as the route
 * returns, so anything that outlives the response has to own the connection it
 * runs on — hence a fresh client here, ended in a `finally` of its own. The
 * meiliSync and inboxPush helpers swallow their own failures; the outer catch
 * only covers a connection that could not be opened at all, which must still
 * stay silent as far as the send is concerned.
 *
 * @param {import('./sentry.js').SendEnv} env
 * @param {ExecutionContext} ctx
 * @param {(sql: import('postgres').Sql) => Promise<unknown>} sync
 * @param {string[]} messageUuids
 */
function indexAfterResponse(env, ctx, sync, messageUuids) {
  ctx.waitUntil(
    (async () => {
      const sql = createSql(env.HYPERDRIVE.connectionString);
      try {
        const [syncResult] = await Promise.allSettled([
          sync(sql),
          pushInboxForMessages(sql, env, messageUuids),
        ]);
        if (syncResult.status === 'rejected') throw syncResult.reason;
      } finally {
        await endSql(sql);
      }
    })().catch((err) => {
      console.error('failed to index sent mail for search:', /** @type {Error} */ (err).message);
    }),
  );
}

/**
 * Builds the per-request delivery seams.
 *
 * @param {import('./sentry.js').SendEnv} env
 * @param {ExecutionContext} ctx
 * @returns {import('./outbound.js').SendServices}
 */
export function createSendServices(env, ctx) {
  return {
    env,
    readBlob: (reference) => readStoredFile(env, reference),
    sendProvider: (payload) => sendEmail(env.EMAIL, payload, USER_SEND_PROVIDER_TIMEOUT_MS),
    indexSentMessage: (messageUuid) =>
      indexAfterResponse(env, ctx, (sql) => syncMessageToMeili(sql, env, messageUuid), [
        messageUuid,
      ]),
    // One flush stores up to FLUSH_BATCH_SIZE sent copies; index them in a
    // single round trip rather than one sync per delivered row.
    indexSentMessages: (messageUuids) => {
      if (!messageUuids.length) return;
      indexAfterResponse(
        env,
        ctx,
        (sql) => syncMessagesToMeili(sql, env, messageUuids),
        messageUuids,
      );
    },
    // Exact-time delivery for a newly queued send; runs after the response.
    armScheduledSendClock: (/** @type {string} */ scheduledFor) => {
      ctx.waitUntil(armScheduledSendClock(env, scheduledFor));
    },
  };
}

/** @param {unknown} error */
export function deliveryErrorResponse(error) {
  if (!(error instanceof DeliveryError)) return null;
  // Status and retry hint come from the send error contract, so a client's
  // rule for releasing a draft and the Worker's status cannot drift apart.
  return sendErrorResponse(error.code, error.message);
}

/** @param {import('./sentry.js').SendEnv} env */
function sendingConfigured(env) {
  return Boolean(env.EMAIL) && Boolean(String(env.EMAIL_FROM || '').trim());
}

/**
 * POST /send — send an email through Cloudflare as the app's mailbox address and
 * store the sent copy, or (given a future `sendAt`) queue it as a
 * scheduled_sends row for the flush job to deliver later. Immediate sending
 * always wins: a storage failure is logged and the response is still a
 * success.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {Request} request
 * @param {import('./outbound.js').SendServices} services
 */
async function handleSend(sql, userId, request, services) {
  if (!sendingConfigured(services.env)) {
    return Response.json({ error: 'Email sending is not configured' }, { status: 503 });
  }

  let body;
  try {
    body = await readJsonBody(request, { maxBytes: MAX_BODY_BYTES });
  } catch (error) {
    const errorResponse = bodyErrorResponse(error);
    if (errorResponse) return errorResponse;
    throw error;
  }

  const {
    to,
    cc: rawCc,
    bcc: rawBcc,
    subject,
    text,
    html,
    replyToMessageId,
    sendAt,
    requestId,
    followUpAt,
    attachmentIds: rawAttachmentIds,
  } = body;
  // Optional client-generated id for idempotency; bounded and restricted so
  // it can only widen the key space, never collide or smuggle content.
  const requestIdText = String(requestId ?? '');
  const clientRequestId = /^[A-Za-z0-9._:-]{1,128}$/.test(requestIdText) ? requestIdText : null;
  const validated = validateOutboundMessage({ to, cc: rawCc, bcc: rawBcc, subject, text, html });
  if (validated.error || !validated.recipients) {
    return Response.json({ error: validated.error }, { status: 400 });
  }
  const { recipients, cc, bcc, bodyHtml } = validated;
  const attachmentIds = parseAttachmentIds(rawAttachmentIds);
  if (attachmentIds === null) {
    return Response.json(
      { error: 'attachmentIds must be a unique list of valid ids' },
      { status: 400 },
    );
  }
  // An agent (the MCP server's service-binding identity) may only send or
  // schedule with a permit the owner created in Cookie, bound to this
  // requestId. Browser sessions never need one.
  if (internalCaller()) {
    const permit = await consumeSendConfirmation(sql, userId, body.confirmation, requestIdText);
    if (!permit.ok) {
      return Response.json({ error: permit.error, code: permit.code }, { status: permit.status });
    }
  }
  // Fixture ids from e2e/dev mode aren't UUIDs — ignore them rather than error.
  let replyTo = validId(replyToMessageId) ? String(replyToMessageId) : null;

  if (sendAt !== undefined) {
    try {
      // Check the authenticated owner's frozen intent before future-time or
      // resource validation. A replay can outlive its send time and uploads.
      if (clientRequestId) {
        const requestHash = await scheduledSendRequestHash({
          recipients,
          cc,
          bcc,
          subject,
          text,
          html: bodyHtml,
          replyToMessageId: replyTo,
          scheduledFor: sendAt,
          attachmentIds,
          followUpAt,
        });
        const previous = await findScheduledSend(sql, userId, clientRequestId, requestHash);
        if (previous) return Response.json({ scheduledSend: previous });
      }
      const scheduledFor = parseScheduledFor(sendAt);
      if (!scheduledFor) {
        return Response.json(
          { error: 'sendAt must be an ISO timestamp at least a minute out' },
          { status: 400 },
        );
      }
      const parsedFollowUpAt =
        followUpAt === null || followUpAt === undefined
          ? null
          : parseFollowUpAt(followUpAt, scheduledFor);
      if (followUpAt !== null && followUpAt !== undefined && !parsedFollowUpAt) {
        return Response.json(
          { error: 'followUpAt must be an ISO timestamp at least a minute after sendAt' },
          { status: 400 },
        );
      }
      const owned = await ownedReplyToMessageId(sql, userId, replyTo);
      if (owned.missing) {
        return Response.json({ error: 'Reply target not found' }, { status: 404 });
      }
      const resolved = await resolveOwnedAttachments(sql, userId, attachmentIds);
      if (resolved.missing) {
        return Response.json({ error: 'Attachment not found' }, { status: 404 });
      }
      if (resolved.invalid || resolved.tooLarge) {
        return Response.json({ error: 'Attachments exceed the allowed size' }, { status: 400 });
      }
      if (!(await claimDailySendAllowance(sql, userId))) {
        return Response.json({ error: DAILY_LIMIT_ERROR }, { status: 429 });
      }
      const result = await createScheduledSend(sql, userId, {
        recipients,
        cc,
        bcc,
        subject,
        text,
        html: bodyHtml,
        replyToMessageId: owned.replyTo ?? null,
        scheduledFor,
        attachments: resolved.attachments,
        followUpAt: parsedFollowUpAt,
        requestId: clientRequestId,
      });
      if (!result) {
        return Response.json({ error: 'Too many pending scheduled sends' }, { status: 429 });
      }
      const { replayed, ...scheduledSend } = result;
      if (!replayed) services.armScheduledSendClock?.(scheduledFor);
      return Response.json({ scheduledSend }, { status: replayed ? 200 : 201 });
    } catch (err) {
      if (/** @type {{code?: string}} */ (err).code === 'IDEMPOTENCY_CONFLICT')
        return sendErrorResponse(
          'DELIVERY_CONFLICT',
          'Request id already used for a different scheduled email',
        );
      console.error('POST /send (schedule) failed:', err);
      return Response.json({ error: 'Failed to schedule email' }, { status: 500 });
    }
  }

  let attachments;
  const immediateKey = await immediateSendIdempotencyKey(userId, {
    recipients,
    cc,
    bcc,
    subject,
    text,
    html: bodyHtml,
    replyToMessageId: replyTo,
    attachmentIds,
    requestId: clientRequestId,
  });
  // A receipt replay must survive upload cleanup or a reminder time passing.
  // New requests still undergo all ownership and quota checks below.
  try {
    const previous = await findDelivery(sql, userId, immediateKey, clientRequestId);
    if (previous) {
      const result = await resumeDelivery(sql, previous, services);
      if (result.inserted && result.messageUuid) services.indexSentMessage(result.messageUuid);
      return Response.json({
        id: result.providerId,
        messageId: result.messageUuid,
        sentCopyPending: result.sentCopyPending,
        followUpScheduled: previous.copy_payload.followUpAt
          ? Boolean(result.messageUuid)
          : undefined,
      });
    }
  } catch (error) {
    const response = deliveryErrorResponse(error);
    if (response) return response;
    throw error;
  }
  const parsedFollowUpAt =
    followUpAt === null || followUpAt === undefined ? null : parseFollowUpAt(followUpAt);
  if (followUpAt !== null && followUpAt !== undefined && !parsedFollowUpAt) {
    return Response.json(
      { error: 'followUpAt must be an ISO timestamp at least a minute out' },
      { status: 400 },
    );
  }
  try {
    const owned = await ownedReplyToMessageId(sql, userId, replyTo);
    if (owned.missing) {
      return Response.json({ error: 'Reply target not found' }, { status: 404 });
    }
    replyTo = owned.replyTo ?? null;
    const resolved = await resolveOwnedAttachments(sql, userId, attachmentIds);
    if (resolved.missing) {
      return Response.json({ error: 'Attachment not found' }, { status: 404 });
    }
    if (resolved.invalid || resolved.tooLarge) {
      return Response.json({ error: 'Attachments exceed the allowed size' }, { status: 400 });
    }
    attachments = resolved.attachments;
    const quota = await claimOutboundEmailQuota(sql, userId);
    if (!quota.authorized) {
      return Response.json({ error: 'Mailbox access is not provisioned' }, { status: 403 });
    }
    if (!quota.quota_claimed) {
      return Response.json(
        { error: 'Outbound email quota exceeded; try again shortly' },
        { status: 429 },
      );
    }
    if (!(await claimDailySendAllowance(sql, userId))) {
      await refundOutboundEmailQuota(sql, userId);
      return Response.json({ error: DAILY_LIMIT_ERROR }, { status: 429 });
    }
  } catch (err) {
    console.error('failed to enforce outbound email quota:', /** @type {Error} */ (err).message);
    return Response.json({ error: 'Email sending is temporarily unavailable' }, { status: 503 });
  }

  try {
    const { providerId, messageUuid, inserted, sentCopyPending } = await deliverMail(
      sql,
      userId,
      {
        recipients,
        cc,
        bcc,
        subject,
        text,
        html: bodyHtml,
        replyToMessageId: replyTo,
        followUpAt: parsedFollowUpAt,
        idempotencyKey: immediateKey,
        requestId: clientRequestId,
        attachments,
      },
      services,
    );
    // Off the response path on purpose: the sent copy is searchable within
    // seconds, and a Meilisearch outage only leaves search_indexed_at NULL for
    // the background drift sweep to repair.
    if (inserted && messageUuid) services.indexSentMessage(messageUuid);
    // The provider id already had a stored copy: this was a replay (a retried
    // request, or a double-click that lost the race) of a delivery the ledger
    // already held, so no new mail went out and the slot claimed above goes
    // back. A copy that failed to store leaves messageUuid null and keeps the
    // slot: that mail did go out.
    if (!inserted && messageUuid) await refundOutboundEmailQuota(sql, userId);
    return Response.json({
      id: providerId,
      messageId: messageUuid,
      sentCopyPending,
      followUpScheduled: parsedFollowUpAt ? Boolean(messageUuid) : undefined,
    });
  } catch (err) {
    const deliveryResponse = deliveryErrorResponse(err);
    if (deliveryResponse) {
      if (err instanceof DeliveryError && err.code === 'DELIVERY_REJECTED') {
        await refundOutboundEmailQuota(sql, userId);
      }
      return deliveryResponse;
    }
    console.error('Email send failed:', err);
    return Response.json({ error: 'Failed to send email' }, { status: 502 });
  }
}

/**
 * GET/DELETE /send/scheduled — list or cancel the authenticated user's own
 * pending (or recently failed) scheduled sends.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {Request} request
 */
async function handleScheduled(sql, userId, request) {
  if (request.method === 'GET') {
    const scheduledSends = await listScheduledSends(sql, userId);
    return Response.json({ scheduledSends });
  }
  if (request.method === 'DELETE') {
    return withJsonBody(request, async (body) => {
      const id = validId(body.id) ? String(body.id) : null;
      if (!id) {
        return Response.json({ error: 'id is required' }, { status: 400 });
      }
      const scheduledSend = await cancelScheduledSend(sql, userId, id);
      if (!scheduledSend) {
        return Response.json(
          { error: 'Scheduled send not found or already sent' },
          { status: 404 },
        );
      }
      return Response.json({ scheduledSend });
    });
  }
  return methodNotAllowed('GET, DELETE');
}

const worker = {
  /** @param {ScheduledController} _controller @param {any} env @param {ExecutionContext} ctx */
  async scheduled(_controller, env, ctx) {
    const sql = createSql(env.HYPERDRIVE.connectionString);
    try {
      await reconcileOutboundDeliveries(sql, createSendServices(env, ctx));
    } finally {
      await endSql(sql);
    }
  },
  /**
   * Routes POST /send, GET/DELETE /send/scheduled (was ?resource=scheduled),
   * POST /send/invitation-reply (invitationReply.js), POST /send/confirmation
   * (sendConfirmation.js) and POST /send/flush
   * (was ?resource=flush). The flush job authenticates
   * with its own bearer secret, not a user Auth0 token, so it is dispatched
   * before verifyAccessToken runs.
   *
   * @param {Request} request
   * @param {import('./sentry.js').SendEnv} env
   * @param {ExecutionContext} ctx
   */
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin');

    if (request.method === 'OPTIONS') {
      return preflightResponse(origin, env.ALLOWED_ORIGIN, env.SENTRY_ENVIRONMENT);
    }

    const url = new URL(request.url);
    const segments = url.pathname.split('/').filter(Boolean);
    // /send, /send/<resource>, and /send/attachments/<id>.
    const resource =
      segments[0] === 'send' &&
      (segments.length <= 2 || (segments[1] === 'attachments' && segments.length === 3))
        ? (segments[1] ?? 'send')
        : null;
    const services = createSendServices(env, ctx);
    if (resource === 'scheduled' && request.method === 'GET') {
      // Listing is a pure read, so a dropped Hyperdrive connection gets one
      // more go on a fresh client. Everything else here writes or sends
      // mail and stays on the single request client below, which is only
      // created after this branch so a listing opens one connection.
      let response;
      try {
        response = await withUserSql(request, env, ctx, { retryable: true }, (readSql, userId) =>
          handleScheduled(readSql, userId, request),
        );
      } catch (err) {
        console.error(`${request.method} /send failed:`, err);
        captureHandledException('send', err, env, {
          path: url.pathname,
          method: request.method,
        });
        response = Response.json({ error: 'Failed to send email' }, { status: 500 });
      }
      return withCors(response, origin, env.ALLOWED_ORIGIN, env.SENTRY_ENVIRONMENT);
    }
    if (
      !resource ||
      ![
        'send',
        'scheduled',
        'flush',
        'follow-up',
        'attachments',
        'invitation-reply',
        'confirmation',
      ].includes(resource)
    ) {
      return withCors(notFound(), origin, env.ALLOWED_ORIGIN, env.SENTRY_ENVIRONMENT);
    }
    if (resource === 'flush' && request.method !== 'POST') {
      return withCors(methodNotAllowed('POST'), origin, env.ALLOWED_ORIGIN, env.SENTRY_ENVIRONMENT);
    }
    const sql = createSql(env.HYPERDRIVE.connectionString);
    try {
      if (resource === 'flush') {
        const token = env.SCHEDULED_SEND_FLUSH_TOKEN;
        const authorized =
          Boolean(token) &&
          (await timingSafeEqualStrings(request.headers.get('Authorization'), `Bearer ${token}`));
        if (!authorized) {
          return Response.json({ error: 'Unauthorized' }, { status: 401 });
        }
        if (!sendingConfigured(env)) {
          return Response.json({ error: 'Email sending is not configured' }, { status: 503 });
        }
        return await flushWithOutOfOffice(
          sql,
          services,
          handleFlush,
          (promise) => ctx.waitUntil(promise),
          async () => {
            // Request cleanup closes `sql` when the scheduled response returns.
            // Automatic work must own a different client for its waitUntil leg.
            const automaticSql = createSql(env.HYPERDRIVE.connectionString);
            await runOutOfOfficeInBackground(automaticSql, services);
          },
        );
      }

      let userId;
      try {
        ({ userId } = await verifyAccessToken(request, env, sql));
      } catch (error) {
        return withCors(
          authFailureResponse(error),
          origin,
          env.ALLOWED_ORIGIN,
          env.SENTRY_ENVIRONMENT,
        );
      }

      let response;
      try {
        if (resource === 'confirmation') {
          // createSendConfirmation refuses the agent identity and is rate limited.
          response =
            request.method === 'POST'
              ? await createSendConfirmation(sql, userId)
              : methodNotAllowed('POST');
        } else if (resource === 'follow-up') {
          response = await handleFollowUp(sql, userId, request);
          if (response.ok) ctx.waitUntil(pushInboxPing(env, userId, { op: 'UPDATE' }));
        } else if (resource === 'invitation-reply') {
          response = sendingConfigured(env)
            ? await handleInvitationReply(sql, userId, request, services)
            : Response.json({ error: 'Email sending is not configured' }, { status: 503 });
        } else if (resource === 'attachments') {
          response = await handleAttachments(request, url, segments[2], sql, userId, services);
        } else if (resource === 'scheduled') {
          response = await handleScheduled(sql, userId, request);
        } else {
          if (request.method !== 'POST') {
            response = methodNotAllowed('POST');
          } else {
            response = await handleSend(sql, userId, request, services);
          }
        }
      } catch (err) {
        console.error(`${request.method} /send failed:`, err);
        captureHandledException('send', err, env, {
          path: url.pathname,
          method: request.method,
        });
        response = Response.json({ error: 'Failed to send email' }, { status: 500 });
      }
      return withCors(response, origin, env.ALLOWED_ORIGIN, env.SENTRY_ENVIRONMENT);
    } catch (error) {
      console.log(
        JSON.stringify({ event: 'request_failed', path: url.pathname, method: request.method }),
      );
      captureHandledException('fetch', error, env, { path: url.pathname, method: request.method });
      return withCors(
        Response.json({ error: 'Request failed' }, { status: 500 }),
        origin,
        env.ALLOWED_ORIGIN,
        env.SENTRY_ENVIRONMENT,
      );
    } finally {
      ctx.waitUntil(endSql(sql));
    }
  },
};

// Not createApiWorker: most routes here run on one request client rather than
// withUserSql, the flush job has its own bearer secret, and send failures carry
// their own error body. Only the instrumentation is shared.
export default wrapApiWorker('cookie-web-send', createSentryOptions, worker);
