import { createApiWorker } from '../../../shared/apiWorker.js';
import { pushInboxPing } from '../../../shared/inboxPush.js';
import { createRouter } from '../../../shared/router.js';
import { getJournalEmails } from './journal.js';
import { handleList, handleState } from './emails.js';
import { getEmailExpiry, putEmailExpiry } from './emailExpiry.js';
import { getSpamRetention, putSpamRetention } from './spamRetention.js';
import { getComposePreferences, putComposePreferences } from './composePreferences.js';
import { getOutOfOffice, putOutOfOffice } from './outOfOffice.js';
import { getSenders, putSenders } from './senders.js';
import { captureHandledException, createSentryOptions } from './sentry.js';

/**
 * @typedef {{url: URL, request: Request, sql: import('postgres').Sql, userId: string, env: any, ctx: ExecutionContext}} EmailsContext
 * @typedef {import('../../../shared/router.js').RouteContext<EmailsContext>} Context
 */

/**
 * @param {(sql: import('postgres').Sql, userId: string, body: any) => Promise<Response>} put
 * @param {{maxBytes?: number}} [options]
 * @returns {(context: Context) => Promise<Response>}
 */
const withBody =
  (put, options) =>
  async ({ sql, userId, body }) =>
    put(sql, userId, await body(options));

/**
 * GET /emails and /emails/state, and GET/PUT of the mailbox settings under
 * /emails (spam-retention, expiry, compose-preferences, out-of-office,
 * senders) — the resources Cookie-Web's api/emails.js served, previously
 * reached as /api/emails and /api/emails?resource=state.
 */
const router = createRouter(
  /** @type {import('../../../shared/router.js').RouteTable<EmailsContext>} */ ({
    'GET /emails': ({ sql, userId, url }) => handleList(sql, userId, url),
    'GET /emails/journal': ({ sql, userId, url }) => getJournalEmails(sql, userId, url),
    'GET /emails/state': ({ sql, userId }) => handleState(sql, userId),
    'GET /emails/spam-retention': ({ sql, userId }) => getSpamRetention(sql, userId),
    'PUT /emails/spam-retention': withBody(putSpamRetention),
    'GET /emails/expiry': ({ sql, userId }) => getEmailExpiry(sql, userId),
    'PUT /emails/expiry': withBody(putEmailExpiry),
    'GET /emails/compose-preferences': ({ sql, userId }) => getComposePreferences(sql, userId),
    'PUT /emails/compose-preferences': withBody(putComposePreferences, { maxBytes: 512 * 1024 }),
    'GET /emails/out-of-office': ({ sql, userId }) => getOutOfOffice(sql, userId),
    'PUT /emails/out-of-office': withBody(putOutOfOffice),
    'GET /emails/senders': ({ sql, userId, url }) => getSenders(sql, userId, url),
    'PUT /emails/senders': async ({ sql, userId, body, env, ctx }) => {
      const response = await putSenders(sql, userId, await body());
      if (response.ok && env?.INBOX_PUSH) {
        const result = await response
          .clone()
          .json()
          .catch(() => null);
        if ((result?.updated ?? 0) > 0 || result?.restored) {
          ctx.waitUntil(pushInboxPing(env, userId, { op: 'UPDATE' }));
        }
      }
      return response;
    },
  }),
);

const { worker, Internal } = createApiWorker({
  service: 'cookie-web-emails',
  createSentryOptions,
  captureHandledException,
  // Reads are idempotent (GET /emails is the busiest one), so a dropped
  // Hyperdrive connection gets one more go on a fresh client. PUTs are not
  // retried.
  retryable: (request) => request.method === 'GET',
  route:
    ({ url, request, env, ctx }) =>
    (sql, userId) =>
      router.handle({ url, request, sql, userId, env, ctx }),
});

export { Internal };
export default worker;
