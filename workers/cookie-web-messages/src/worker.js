import { withApplicationMetrics } from '../../../shared/applicationMetrics.js';
import { withSqlMetrics } from '../../../shared/sqlMetrics.js';
import { withResponseMetrics } from '../../../shared/responseMetrics.js';
import { withHealthCheck } from '../../../shared/health.js';
import { withRequestMetrics } from '../../../shared/performance.js';
import * as Sentry from '@sentry/cloudflare';
import { get, getDownloadUrl, issueSignedToken, presignUrl } from '@vercel/blob';
import { createSql, withUserSql } from '../../../shared/db.js';
import { preflightResponse, withCors } from '../../../shared/cors.js';
import { bodyErrorResponse, readJsonBody } from '../../../shared/read-body.js';
import { invitationSender } from '../../../shared/calendarInvitation.js';
import { getContacts } from './contacts.js';
import { getContactInsights, patchContactInsights } from './contactInsights.js';
import { handleCommitments } from './commitments.js';
import { handlePrivateNotes } from './privateNotes.js';
import { getSubscriptions } from './subscriptions.js';
import { getAttachmentLibrary } from './attachmentLibrary.js';
import {
  getAttachment,
  getAttachmentContent,
  getCalendarInvite,
  getMessage,
  getMessageExpiry,
  patchMessage,
  postMessage,
} from './messages.js';
import { attemptAiUnsubscribe } from './aiUnsubscribe.js';
import { syncMessageToMeili, syncMessagesToMeili } from '../../../shared/meiliSync.js';
import { sendEmail } from './resend.js';
import { requestPublicHttps } from '../../../shared/safe-https.js';
import { captureHandledException, createSentryOptions } from './sentry.js';

import { configureOpenAi } from '../../../shared/openai.js';

/**
 * Best-effort push of one just-changed message to Meilisearch, so an archive,
 * star, read, trash, snooze or label edit is reflected in search immediately
 * rather than waiting for the drift sweep to notice search_indexed_at is NULL.
 *
 * This runs on its OWN client, deliberately: `fetch` below closes the
 * request-scoped `sql` in its `finally` as soon as the route returns, so a
 * waitUntil still holding that connection would race the teardown and query a
 * closing client. syncMessageToMeili never throws, but the client is still
 * closed in a `finally` so a failure can't leak the connection either.
 *
 * syncMessageToMeili swallows its own failures; the outer catch only covers a
 * connection that could not be opened at all (createSql throws synchronously on
 * an invalid connection string), which must stay silent as far as the mail
 * mutation is concerned rather than surfacing as an unhandled rejection.
 *
 * @param {import('./sentry.js').MessagesEnv} env
 * @param {ExecutionContext} ctx
 * @param {string} messageId
 */
function reindexMessage(env, ctx, messageId) {
  ctx.waitUntil(
    (async () => {
      const syncSql = createSql(env.HYPERDRIVE.connectionString);
      try {
        await syncMessageToMeili(syncSql, env, messageId);
      } finally {
        await syncSql.end({ timeout: 2 }).catch(() => undefined);
      }
    })().catch((err) => {
      console.error('failed to index message for search:', /** @type {Error} */ (err).message);
    }),
  );
}

function reindexMessages(env, ctx, messageIds) {
  ctx.waitUntil(
    (async () => {
      const syncSql = createSql(env.HYPERDRIVE.connectionString);
      try {
        await syncMessagesToMeili(syncSql, env, messageIds);
      } finally {
        await syncSql.end({ timeout: 2 }).catch(() => undefined);
      }
    })().catch((err) => console.error('failed to index messages for search:', err.message)),
  );
}

/**
 * Routes GET/POST/PATCH /messages, /messages/attachment and
 * /messages/contacts — the same resources Cookie-Web's api/messages.js and
 * api/_lib/contacts.js served, previously reached only via
 * api/messages.js?resource=(attachment|contacts) to stay under Vercel
 * Hobby's 12-function cap. This Worker has no such limit, so each is its own
 * clean path. (The former /messages/thread-body text-only route went away
 * with the reader's threaded view, which expands conversation messages
 * through GET /messages?id= like any other message.) GET
 * /messages/subscriptions, the senders the mailbox is subscribed to, was
 * added here later (subscriptions.js), and so was GET /messages/attachments,
 * every file the mailbox received or sent (attachmentLibrary.js).
 * /messages/notes holds the owner's private notes (privateNotes.js).
 *
 * @param {URL} url
 * @param {Request} request
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {import('./sentry.js').MessagesEnv} env
 * @param {ExecutionContext} ctx
 */
async function route(url, request, sql, userId, env, ctx) {
  const segments = url.pathname.split('/').filter(Boolean);
  if (segments[0] !== 'messages' || segments.length > 2) {
    return Response.json({ error: 'Not Found' }, { status: 404 });
  }
  const sub = segments[1];
  if (
    sub &&
    ![
      'attachment',
      'attachment-content',
      'attachments',
      'contacts',
      'contact-insights',
      'calendar-invite',
      'expiry',
      'subscriptions',
      'commitments',
      'notes',
    ].includes(sub)
  ) {
    return Response.json({ error: 'Not Found' }, { status: 404 });
  }

  if (sub === 'commitments') {
    return handleCommitments(request, sql, userId, env.OPENAI_API_KEY);
  }

  if (sub === 'notes') {
    return handlePrivateNotes(request, sql, userId);
  }

  if (sub === 'contacts') {
    if (request.method !== 'GET')
      return Response.json(
        { error: 'Method not allowed' },
        { status: 405, headers: { Allow: 'GET' } },
      );
    return getContacts(sql, userId);
  }

  if (sub === 'subscriptions') {
    if (request.method !== 'GET')
      return Response.json(
        { error: 'Method not allowed' },
        { status: 405, headers: { Allow: 'GET' } },
      );
    return getSubscriptions(sql, userId);
  }

  if (sub === 'attachments') {
    if (request.method !== 'GET')
      return Response.json(
        { error: 'Method not allowed' },
        { status: 405, headers: { Allow: 'GET' } },
      );
    return getAttachmentLibrary(sql, userId, url);
  }

  if (sub === 'contact-insights' && !['GET', 'PATCH'].includes(request.method)) {
    return Response.json(
      { error: 'Method not allowed' },
      { status: 405, headers: { Allow: 'GET, PATCH' } },
    );
  }

  if (request.method !== 'GET' && request.method !== 'PATCH' && request.method !== 'POST') {
    return Response.json(
      { error: 'Method not allowed' },
      { status: 405, headers: { Allow: 'GET, POST, PATCH' } },
    );
  }

  if (sub === 'attachment') {
    if (request.method !== 'GET')
      return Response.json(
        { error: 'Method not allowed' },
        { status: 405, headers: { Allow: 'GET' } },
      );
    const id = url.searchParams.get('id');
    return getAttachment(sql, userId, id, {
      issueSignedToken,
      presignUrl,
      getDownloadUrl,
      token: env.BLOB_READ_WRITE_TOKEN,
    });
  }

  if (sub === 'attachment-content') {
    if (request.method !== 'GET')
      return Response.json(
        { error: 'Method not allowed' },
        { status: 405, headers: { Allow: 'GET' } },
      );
    return getAttachmentContent(sql, userId, url.searchParams.get('id'), (blobUrl) =>
      get(blobUrl, { access: 'private', token: env.BLOB_READ_WRITE_TOKEN }),
    );
  }

  if (sub === 'expiry') {
    if (request.method !== 'GET')
      return Response.json(
        { error: 'Method not allowed' },
        { status: 405, headers: { Allow: 'GET' } },
      );
    return getMessageExpiry(sql, userId, url.searchParams.get('id'));
  }

  if (sub === 'calendar-invite') {
    if (request.method !== 'GET')
      return Response.json(
        { error: 'Method not allowed' },
        { status: 405, headers: { Allow: 'GET' } },
      );
    return getCalendarInvite(sql, userId, url.searchParams.get('id'), {
      readBlob: (blobUrl) => get(blobUrl, { access: 'private', token: env.BLOB_READ_WRITE_TOKEN }),
      sender: invitationSender(env),
    });
  }

  if (sub === 'contact-insights' && request.method === 'GET') {
    return getContactInsights(sql, userId, url);
  }

  if (request.method === 'GET') {
    return getMessage(sql, userId, url.searchParams.get('id'), {
      deferCalendar: url.searchParams.get('calendar') === 'deferred',
      readBlob: (/** @type {string} */ blobUrl) =>
        get(blobUrl, { access: 'private', token: env.BLOB_READ_WRITE_TOKEN }),
    });
  }

  let body;
  try {
    body = await readJsonBody(request);
  } catch (error) {
    const errorResponse = bodyErrorResponse(error);
    if (errorResponse) return errorResponse;
    throw error;
  }

  const onMessageChanged = (/** @type {string} */ messageId) => reindexMessage(env, ctx, messageId);
  const onMessagesChanged = (/** @type {string[]} */ messageIds) =>
    reindexMessages(env, ctx, messageIds);

  if (sub === 'contact-insights') {
    return patchContactInsights(sql, userId, body);
  }

  if (request.method === 'POST') {
    return postMessage(sql, userId, body, {
      requestPublicHttps,
      resendApiKey: env.RESEND_API_KEY,
      emailFrom: env.EMAIL_FROM,
      sendEmail,
      // Without an OpenAI key the AI tier is absent and link-only senders
      // keep getting the manual fallback.
      aiUnsubscribe: env.OPENAI_API_KEY
        ? (/** @type {{url: string, recipientEmail: string | null}} */ target) =>
            attemptAiUnsubscribe(target, {
              apiKey: env.OPENAI_API_KEY,
              model: env.OPENAI_UNSUBSCRIBE_MODEL,
            })
        : undefined,
      onMessageChanged,
      onMessagesChanged,
    });
  }

  return patchMessage(sql, userId, body, { onMessageChanged, onMessagesChanged });
}

const worker = {
  /**
   * @param {Request} request
   * @param {import('./sentry.js').MessagesEnv} env
   * @param {ExecutionContext} ctx
   */
  async fetch(request, env, ctx) {
    configureOpenAi(env);
    const origin = request.headers.get('Origin');

    if (request.method === 'OPTIONS') {
      return preflightResponse(origin, env.ALLOWED_ORIGIN, env.SENTRY_ENVIRONMENT);
    }

    const url = new URL(request.url);
    try {
      // Reads and PATCH /messages are idempotent, so a dropped Hyperdrive
      // connection gets one more go on a fresh client (the PATCH body is
      // replayed from a clone taken up front). POST is not retried since it
      // sends mail and may have landed.
      const retryable = request.method === 'GET' || request.method === 'PATCH';
      const replay = request.method === 'PATCH' ? /** @type {Request} */ (request.clone()) : null;
      const response = await withUserSql(request, env, ctx, { retryable }, (sql, userId, attempt) =>
        route(url, attempt > 1 && replay ? replay : request, sql, userId, env, ctx),
      );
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
    }
  },
};

export default Sentry.withSentry(
  createSentryOptions,
  withApplicationMetrics(
    withSqlMetrics(
      withResponseMetrics(
        withRequestMetrics(withHealthCheck(worker), 'cookie-web-messages'),
        'cookie-web-messages',
      ),
      'cookie-web-messages',
    ),
    'cookie-web-messages',
  ),
);
