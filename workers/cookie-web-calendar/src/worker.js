import { createApiWorker } from '../../../shared/apiWorker.js';
import { createSql, endSql } from '../../../shared/db.js';
import { createRouter } from '../../../shared/router.js';
import {
  createEvent,
  deleteEvent,
  interpretEvent,
  listEvents,
  updateEvent,
} from './calendarEvents.js';
import {
  claimSyncQuota,
  createCalendar,
  deleteCalendar,
  listCalendars,
  updateCalendar,
  setDefaultCalendar,
  setWorkingHours,
  syncCalendar,
} from './calendars.js';
import { captureHandledException, createSentryOptions } from './sentry.js';
import { CALLBACK_PATH } from './googleAuth.js';
import {
  authorizeGoogle,
  disconnectGoogle,
  finishGoogleAuthorization,
  getGoogleStatus,
  handleGoogleCallback,
  updateGoogleCalendarColor,
  updateGoogleSelection,
} from './googleConnection.js';

import { configureOpenAi } from '../../../shared/openai.js';
import { calendarAvailability } from './calendarAvailability.js';
import { FEED_PATH, manageCalendarFeeds, readCalendarFeed } from './calendarFeeds.js';
import { retryWithBackoff } from '../../../shared/retry.js';
import { isTransientDbError } from '../../../shared/transient-db.js';

/**
 * @typedef {{
 *   url: URL,
 *   request: Request,
 *   sql: import('postgres').Sql,
 *   userId: string,
 *   env: import('./sentry.js').CalendarEnv,
 *   ctx: ExecutionContext,
 * }} CalendarContext
 */

/**
 * GET/POST/PATCH/DELETE /calendar-events and /calendars — Cookie-Web's
 * api/calendar-events.js and its ?resource=calendars sub-handler, each as its
 * own clean route. POST /calendar-events with action=interpret is the AI
 * natural-language path; POST /calendars with action=sync is a manual
 * subscription re-sync, and PATCH /calendars with defaultCalendarId saves
 * the calendar new events go to. /google-calendar manages the Google Calendar
 * connection Settings offers (status, authorize, calendar selection,
 * disconnect); Google's own redirect lands on CALLBACK_PATH, handled
 * before auth in fetch() below. Every write reads its JSON body first, a
 * DELETE's included.
 */
const router = createRouter(
  /** @type {import('../../../shared/router.js').RouteTable<CalendarContext>} */ ({
    'POST /calendar-availability': async ({ sql, userId, env, body }) =>
      calendarAvailability(sql, userId, await body(), env),

    'GET /calendar-events': ({ sql, userId, url, env }) => listEvents(sql, userId, url, env),
    'POST /calendar-events': async ({ sql, userId, env, body: readBody }) => {
      const body = await readBody();
      if (body.action === 'interpret') return interpretEvent(sql, userId, body, env);
      return createEvent(sql, userId, body, env);
    },
    'PATCH /calendar-events': async ({ sql, userId, env, body }) =>
      updateEvent(sql, userId, await body(), env),
    'DELETE /calendar-events': async ({ sql, userId, env, body }) =>
      deleteEvent(sql, userId, await body(), env),

    'GET /calendars': ({ sql, userId, url, env, ctx }) =>
      listCalendars(sql, userId, env, {
        defer: (task) => deferWithSql(task, env, ctx),
        timeZone: url.searchParams.get('timeZone'),
      }),
    'POST /calendars': async ({ sql, userId, env, body: readBody }) => {
      const body = await readBody();
      if (body.action === 'sync') {
        return (await claimSyncQuota(sql, userId)) ?? syncCalendar(sql, userId, body, env);
      }
      if (body.subscriptionUrl) {
        return (await claimSyncQuota(sql, userId)) ?? createCalendar(sql, userId, body, env);
      }
      return createCalendar(sql, userId, body, env);
    },
    'PATCH /calendars': async ({ sql, userId, env, body: readBody }) => {
      const body = await readBody();
      // A JSON primitive body has no keys to look in; updateCalendar's own
      // validation turns it into a 400 like before.
      if (body !== null && typeof body === 'object') {
        if ('defaultCalendarId' in body) return setDefaultCalendar(sql, userId, body, env);
        if ('workingHours' in body) return setWorkingHours(sql, userId, body);
      }
      return updateCalendar(sql, userId, body);
    },
    'DELETE /calendars': async ({ sql, userId, body }) => deleteCalendar(sql, userId, await body()),

    'GET /google-calendar': ({ sql, userId, env }) => getGoogleStatus(sql, userId, env),
    'POST /google-calendar': async ({ sql, userId, url, env, body: readBody }) => {
      const body = await readBody();
      if (body.action === 'authorize') return authorizeGoogle(sql, userId, body, url, env);
      if (body.action === 'complete') return finishGoogleAuthorization(sql, userId, body, env);
      return Response.json({ error: 'Unsupported action' }, { status: 400 });
    },
    'PATCH /google-calendar': async ({ sql, userId, env, body: readBody }) => {
      const body = await readBody();
      // One calendar's colour in Cookie, or which calendars show.
      const setsColor = body !== null && typeof body === 'object' && 'calendarId' in body;
      return setsColor
        ? updateGoogleCalendarColor(sql, userId, body, env)
        : updateGoogleSelection(sql, userId, body, env);
    },
    'DELETE /google-calendar': async ({ sql, userId, env, body }) => {
      await body();
      return disconnectGoogle(sql, userId, env);
    },
  }),
);

/**
 * /calendar-feeds is compared exactly and does its own method dispatch
 * (calendarFeeds.js); everything else is the table above.
 *
 * @param {CalendarContext} context
 */
function route(context) {
  if (context.url.pathname === '/calendar-feeds') {
    return manageCalendarFeeds(context.sql, context.userId, context.request);
  }
  return router.handle(context);
}

/**
 * Runs `task` after the response on a database client of its own, since the
 * request's client is ended once the response is sent. A failure is
 * reported, never surfaced to the request.
 *
 * @param {(sql: import('postgres').Sql) => Promise<void>} task
 * @param {import('./sentry.js').CalendarEnv} env
 * @param {ExecutionContext} ctx
 */
function deferWithSql(task, env, ctx) {
  ctx.waitUntil(
    (async () => {
      /** @type {import('postgres').Sql | undefined} */
      let sql;
      try {
        sql = createSql(env.HYPERDRIVE.connectionString);
        await task(sql);
      } catch (error) {
        captureHandledException('calendar-subscription-refresh', error, env);
      } finally {
        await endSql(sql);
      }
    })(),
  );
}

const { worker, Internal } = createApiWorker({
  service: 'cookie-web-calendar',
  createSentryOptions,
  captureHandledException,
  onRequest: (_request, env) => configureOpenAi(env),
  beforeAuth: async ({ url, request, env, ctx }) => {
    if (url.pathname === FEED_PATH) {
      let sql = createSql(env.HYPERDRIVE.connectionString);
      try {
        return await retryWithBackoff(
          async (attempt) => {
            if (attempt > 1) {
              ctx.waitUntil(endSql(sql));
              sql = createSql(env.HYPERDRIVE.connectionString);
            }
            return readCalendarFeed(sql, request, {
              waitUntil: (promise) => ctx.waitUntil(promise),
            });
          },
          {
            attempts: request.method === 'GET' || request.method === 'HEAD' ? 2 : 1,
            baseDelayMs: 100,
            isRetryable: isTransientDbError,
          },
        );
      } catch {
        // This request contains a bearer credential. Report only a fixed
        // failure label, never the exception or request URL.
        captureHandledException('calendar-feed', new Error('Calendar feed unavailable'), env);
        return new Response(null, { status: 503, headers: { 'Cache-Control': 'no-store' } });
      } finally {
        ctx.waitUntil(endSql(sql));
      }
    }
    // Google redirects the browser here after sign-in. A top-level
    // navigation carries no Auth0 bearer token, so this callback only
    // stages the code. Authenticated action=complete also requires the
    // original browser's verifier and the fresh callback handle.
    if (request.method === 'GET' && url.pathname === CALLBACK_PATH) {
      const sql = createSql(env.HYPERDRIVE.connectionString);
      try {
        return await handleGoogleCallback(sql, url, env);
      } finally {
        ctx.waitUntil(endSql(sql));
      }
    }
    return null;
  },
  // Reads (the default) are idempotent, so a dropped Hyperdrive connection
  // gets one more go on a fresh client. Writes (and the AI/sync POSTs) are not
  // retried.
  route:
    ({ url, request, env, ctx }) =>
    (sql, userId) =>
      route({ url, request, sql, userId, env, ctx }),
  errorMessage: (url) =>
    url.pathname === '/calendars'
      ? 'Calendars request failed'
      : url.pathname.startsWith('/google-calendar')
        ? 'Google Calendar request failed'
        : 'Calendar events request failed',
});

export { Internal };
export default worker;
