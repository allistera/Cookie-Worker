import { createApiWorker } from '../../../shared/apiWorker.js';
import { bodyErrorResponse, readJsonBody } from '../../../shared/read-body.js';
import { handleList, handleState } from './emails.js';
import { getEmailExpiry, putEmailExpiry } from './emailExpiry.js';
import { getSpamRetention, putSpamRetention } from './spamRetention.js';
import { getComposePreferences, putComposePreferences } from './composePreferences.js';
import { getOutOfOffice, putOutOfOffice } from './outOfOffice.js';
import { getSenders, putSenders } from './senders.js';
import { captureHandledException, createSentryOptions } from './sentry.js';

/**
 * Routes GET /emails, /emails/state and GET/PUT /emails/spam-retention and /emails/expiry — the resources Cookie-Web's
 * api/emails.js served, previously reached as /api/emails and
 * /api/emails?resource=state.
 *
 * @param {URL} url
 * @param {Request} request
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 */
async function route(url, request, sql, userId) {
  const segments = url.pathname.split('/').filter(Boolean);
  const sub = segments.length === 2 ? segments[1] : null;
  const isState = sub === 'state';
  const isSpamRetention = sub === 'spam-retention';
  const isExpiry = sub === 'expiry';
  const isComposePreferences = sub === 'compose-preferences';
  const isOutOfOffice = sub === 'out-of-office';
  const isSenders = sub === 'senders';
  if (
    segments[0] !== 'emails' ||
    (segments.length > 1 &&
      !isState &&
      !isSpamRetention &&
      !isExpiry &&
      !isComposePreferences &&
      !isOutOfOffice &&
      !isSenders)
  ) {
    return Response.json({ error: 'Not Found' }, { status: 404 });
  }
  if (isSpamRetention || isExpiry || isComposePreferences || isOutOfOffice || isSenders) {
    if (request.method === 'GET')
      return isSenders
        ? getSenders(sql, userId, url)
        : isOutOfOffice
          ? getOutOfOffice(sql, userId)
          : isComposePreferences
            ? getComposePreferences(sql, userId)
            : isExpiry
              ? getEmailExpiry(sql, userId)
              : getSpamRetention(sql, userId);
    if (request.method !== 'PUT') {
      return Response.json(
        { error: 'Method not allowed' },
        { status: 405, headers: { Allow: 'GET, PUT' } },
      );
    }
    let body;
    try {
      body = await readJsonBody(
        request,
        isComposePreferences ? { maxBytes: 512 * 1024 } : undefined,
      );
    } catch (error) {
      const errorResponse = bodyErrorResponse(error);
      if (errorResponse) return errorResponse;
      throw error;
    }
    return isSenders
      ? putSenders(sql, userId, body)
      : isOutOfOffice
        ? putOutOfOffice(sql, userId, body)
        : isComposePreferences
          ? putComposePreferences(sql, userId, body)
          : isExpiry
            ? putEmailExpiry(sql, userId, body)
            : putSpamRetention(sql, userId, body);
  }
  if (request.method !== 'GET') {
    return Response.json(
      { error: 'Method not allowed' },
      { status: 405, headers: { Allow: 'GET' } },
    );
  }
  return isState ? handleState(sql, userId) : handleList(sql, userId, url);
}

const { worker, Internal } = createApiWorker({
  service: 'cookie-web-emails',
  createSentryOptions,
  captureHandledException,
  // Reads are idempotent (GET /emails is the busiest one), so a dropped
  // Hyperdrive connection gets one more go on a fresh client. PUTs are not
  // retried.
  retryable: (request) => request.method === 'GET',
  route:
    ({ url, request }) =>
    (sql, userId) =>
      route(url, request, sql, userId),
});

export { Internal };
export default worker;
