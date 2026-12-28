import { createApiWorker } from '../../../shared/apiWorker.js';
import { createSql } from '../../../shared/db.js';
import { createRouter } from '../../../shared/router.js';
import { readStoredFile } from '../../../shared/storedFiles.js';
import { invitationSender } from '../../../shared/calendarInvitation.js';
import { snoozeTasks } from './smartSnooze.js';
import { getContacts } from './contacts.js';
import { getContactInsights, patchContactInsights } from './contactInsights.js';
import {
  createContactDate,
  deleteContactDate,
  getPersonDetail,
  listPeople,
  updateContactDate,
  updateKeepInTouch,
} from './people.js';
import { handleCommitments } from './commitments.js';
import { listReadLater, removeReadLater, saveReadLater } from './readLater.js';
import {
  createFeed,
  deleteFeed,
  listFeedItems,
  listFeeds,
  refreshDueFeeds,
  updateFeed,
  updateFeedItem,
} from './feeds.js';
import { handlePrivateNotes } from './privateNotes.js';
import { getSubscriptions } from './subscriptions.js';
import { getAttachmentLibrary } from './attachmentLibrary.js';
import { getAttachmentContent } from './attachments.js';
import {
  getCalendarInvite,
  getMessage,
  getMessageExpiry,
  patchMessage,
  postMessage,
} from './messages.js';
import { attemptAiUnsubscribe } from './aiUnsubscribe.js';
import { syncMessageToMeili, syncMessagesToMeili } from '../../../shared/meiliSync.js';
import { pushInboxPing } from '../../../shared/inboxPush.js';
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
 * @typedef {{
 *   url: URL,
 *   request: Request,
 *   sql: import('postgres').Sql,
 *   userId: string,
 *   env: import('./sentry.js').MessagesEnv,
 *   ctx: ExecutionContext,
 * }} MessagesContext
 */

/**
 * A stored attachment's bytes, for the routes that read stored mail.
 *
 * @param {import('./sentry.js').MessagesEnv} env
 * @returns {(reference: string) => ReturnType<typeof readStoredFile>}
 */
const blobReader = (env) => (reference) => readStoredFile(env, reference);

/**
 * The search reindexing hooks a message write calls.
 *
 * @param {MessagesContext} context
 */
const reindexHooks = ({ env, ctx }) => ({
  onMessageChanged: (/** @type {string} */ messageId) => reindexMessage(env, ctx, messageId),
  onMessagesChanged: (/** @type {string[]} */ messageIds) => reindexMessages(env, ctx, messageIds),
});

/**
 * Best-effort inbox ping after a 2xx message mutation so other open tabs
 * refetch immediately.
 *
 * @param {MessagesContext} context
 * @param {Promise<Response>} responsePromise
 */
async function pingAfterUpdate(context, responsePromise) {
  const response = await responsePromise;
  if (response.ok) {
    context.ctx.waitUntil(pushInboxPing(context.env, context.userId, { op: 'UPDATE' }));
  }
  return response;
}

/**
 * GET/POST/PATCH /messages, /messages/attachment-content and /messages/contacts — the
 * same resources Cookie-Web's api/messages.js and api/_lib/contacts.js
 * served, previously reached only via
 * api/messages.js?resource=(attachment|contacts) to stay under Vercel
 * Hobby's 12-function cap. This Worker has no such limit, so each is its own
 * clean path. (The former /messages/thread-body text-only route went away
 * with the reader's threaded view, which expands conversation messages
 * through GET /messages?id= like any other message.) GET
 * /messages/subscriptions, the senders the mailbox is subscribed to, was
 * added here later (subscriptions.js), and so was GET /messages/attachments,
 * every file the mailbox received or sent (attachmentLibrary.js).
 * /messages/notes holds the owner's private notes (privateNotes.js) and
 * /messages/commitments the commitments found in mail (commitments.js); both
 * modules do their own method dispatch.
 */
const router = createRouter(
  /** @type {import('../../../shared/router.js').RouteTable<MessagesContext>} */ ({
    '* /messages/commitments': ({ request, sql, userId, env }) =>
      handleCommitments(request, sql, userId, env.OPENAI_API_KEY),
    'GET /messages/read-later': ({ sql, userId, url }) =>
      listReadLater(sql, userId, url.searchParams),
    'POST /messages/read-later': async ({ sql, userId, body }) =>
      saveReadLater(sql, userId, await body()),
    'DELETE /messages/read-later': ({ sql, userId, url }) =>
      removeReadLater(sql, userId, url.searchParams.get('id')),
    'GET /messages/feeds': ({ sql, userId }) => listFeeds(sql, userId),
    'POST /messages/feeds': async ({ sql, userId, body }) => createFeed(sql, userId, await body()),
    'PATCH /messages/feeds': async ({ sql, userId, body }) => updateFeed(sql, userId, await body()),
    'DELETE /messages/feeds': ({ sql, userId, url }) =>
      deleteFeed(sql, userId, url.searchParams.get('id')),
    'GET /messages/feed-items': ({ sql, userId, url }) =>
      listFeedItems(sql, userId, url.searchParams),
    'PATCH /messages/feed-items': async ({ sql, userId, body }) =>
      updateFeedItem(sql, userId, await body()),
    '* /messages/notes': ({ request, sql, userId }) => handlePrivateNotes(request, sql, userId),
    'GET /messages/snooze-tasks': ({ sql, userId, url }) =>
      snoozeTasks(sql, userId, url.searchParams),
    'GET /messages/contacts': ({ sql, userId }) => getContacts(sql, userId),
    'GET /messages/subscriptions': ({ sql, userId }) => getSubscriptions(sql, userId),
    'GET /messages/attachments': ({ sql, userId, url }) => getAttachmentLibrary(sql, userId, url),
    'GET /messages/contact-insights': ({ sql, userId, url }) =>
      getContactInsights(sql, userId, url),
    'PATCH /messages/contact-insights': async ({ sql, userId, body }) =>
      patchContactInsights(sql, userId, await body()),
    'GET /messages/people': ({ sql, userId, url }) => listPeople(sql, userId, url),
    'GET /messages/people/detail': ({ sql, userId, url }) => getPersonDetail(sql, userId, url),
    'PATCH /messages/people/keep-in-touch': async ({ sql, userId, body }) =>
      updateKeepInTouch(sql, userId, await body()),
    'POST /messages/people/dates': async ({ sql, userId, body }) =>
      createContactDate(sql, userId, await body()),
    'PATCH /messages/people/dates': async ({ sql, userId, body }) =>
      updateContactDate(sql, userId, await body()),
    'DELETE /messages/people/dates': ({ sql, userId, url }) =>
      deleteContactDate(sql, userId, url.searchParams.get('id')),
    'GET /messages/attachment-content': ({ sql, userId, url, env }) =>
      getAttachmentContent(sql, userId, url.searchParams.get('id'), blobReader(env)),
    'GET /messages/expiry': ({ sql, userId, url }) =>
      getMessageExpiry(sql, userId, url.searchParams.get('id')),
    'GET /messages/calendar-invite': ({ sql, userId, url, env }) =>
      getCalendarInvite(sql, userId, url.searchParams.get('id'), {
        readBlob: blobReader(env),
        sender: invitationSender(env),
      }),
    'GET /messages': ({ sql, userId, url, env }) =>
      getMessage(sql, userId, url.searchParams.get('id'), {
        deferCalendar: url.searchParams.get('calendar') === 'deferred',
        readBlob: blobReader(env),
      }),
    'POST /messages': async (context) => {
      const { sql, userId, env } = context;
      return pingAfterUpdate(
        context,
        postMessage(sql, userId, await context.body(), {
          requestPublicHttps,
          emailFrom: env.EMAIL_FROM,
          // Unbound today, so a mailto unsubscribe is handed to the client.
          email: env.EMAIL,
          // Without an OpenAI key the AI tier is absent and link-only senders
          // keep getting the manual fallback.
          aiUnsubscribe: env.OPENAI_API_KEY
            ? (/** @type {{url: string, recipientEmail: string | null}} */ target) =>
                attemptAiUnsubscribe(target, {
                  apiKey: env.OPENAI_API_KEY,
                  model: env.OPENAI_UNSUBSCRIBE_MODEL,
                })
            : undefined,
          ...reindexHooks(context),
        }),
      );
    },
    'PATCH /messages': async (context) =>
      pingAfterUpdate(
        context,
        patchMessage(context.sql, context.userId, await context.body(), reindexHooks(context)),
      ),
  }),
);

const { worker, Internal } = createApiWorker({
  service: 'cookie-web-messages',
  createSentryOptions,
  captureHandledException,
  onRequest: (_request, env) => configureOpenAi(env),
  // Reads and PATCH /messages are idempotent, so a dropped Hyperdrive
  // connection gets one more go on a fresh client (the PATCH body is replayed
  // from a clone taken up front). POST is not retried since it sends mail and
  // may have landed.
  retryable: (request) => {
    if (request.method === 'GET') return true;
    if (request.method !== 'PATCH') return false;
    const pathname = new URL(request.url).pathname;
    return pathname !== '/messages/feeds' && pathname !== '/messages/people/keep-in-touch';
  },
  route: ({ url, request, env, ctx }) => {
    const replay = request.method === 'PATCH' ? /** @type {Request} */ (request.clone()) : null;
    return (sql, userId, attempt) =>
      router.handle({
        url,
        request: attempt > 1 && replay ? replay : request,
        sql,
        userId,
        env,
        ctx,
      });
  },
  handlers: {
    /**
     * Half-hourly cron: refreshes followed RSS/Atom feeds whose last fetch is
     * older than 30 minutes.
     *
     * @param {ScheduledController} _controller
     * @param {import('./sentry.js').MessagesEnv} env
     * @param {ExecutionContext} _ctx
     */
    async scheduled(_controller, env, _ctx) {
      try {
        await refreshDueFeeds(env);
      } catch (error) {
        captureHandledException('rss_feed_refresh', error, env);
      }
    },
  },
});

export { Internal };
export default worker;
