import { createApiWorker } from '../../../shared/apiWorker.js';
import { isAllowedOrigin } from '../../../shared/cors.js';
import { createSql, endSql } from '../../../shared/db.js';
import { createRouter } from '../../../shared/router.js';
import { generateWsTicket, isValidWsTicket, isValidWsUserId } from './inboxHub.js';
import { deliverAutomationPushes, handlePushEvent, sendPushNotification } from './push.js';
import { browserReminder, deliverReminders, reminderSettings } from './reminders.js';
import { handleNotificationEvent } from './notificationEvents.js';
import {
  DEFAULT_BASE_URL,
  deliverPendingNtfy,
  disableNtfySubscription,
  getNtfySubscription,
  NtfyPublishError,
  NtfySettingsError,
  saveNtfySubscription,
  sendNtfyTest,
} from './ntfy.js';
import { captureHandledException, createSentryOptions } from './sentry.js';

/**
 * @typedef {{
 *   url: URL,
 *   request: Request,
 *   sql: import('postgres').Sql,
 *   userId: string,
 *   env: import('./sentry.js').NotificationsEnv,
 *   ntfy: {baseUrl: string, tokenKey?: string},
 * }} NotificationsContext
 */

/**
 * POST /notification-event — the single endpoint Cookie-Web's
 * api/notification-event.js served — and the ntfy settings under /ntfy.
 * Paths are compared exactly: a trailing slash is a different, unknown path.
 */
const router = createRouter(
  /** @type {import('../../../shared/router.js').RouteTable<NotificationsContext>} */ ({
    'GET /reminders': ({ sql, userId }) => reminderSettings(sql, userId),
    'PUT /reminders': async ({ sql, userId, body }) =>
      reminderSettings(sql, userId, (await body()) ?? null),
    'POST /reminder-event': async ({ sql, userId, body }) =>
      browserReminder(sql, userId, await body()),
    'POST /ntfy/test': async ({ sql, userId, ntfy }) => {
      try {
        return Response.json(await sendNtfyTest(sql, userId, ntfy));
      } catch (error) {
        if (error instanceof Error && error.message === 'ntfy subscription is not enabled') {
          return Response.json({ error: 'ntfy notifications are not enabled' }, { status: 409 });
        }
        if (error instanceof NtfyPublishError) {
          const rateLimited = error.status === 429;
          const unavailable = error.status >= 500;
          const headers =
            (rateLimited || unavailable) && error.retryAfterSeconds !== null
              ? { 'Retry-After': String(error.retryAfterSeconds) }
              : undefined;
          return Response.json(
            rateLimited
              ? { error: 'ntfy_rate_limited', retryAfterSeconds: error.retryAfterSeconds }
              : { error: unavailable ? 'ntfy_unavailable' : 'ntfy_rejected' },
            { status: rateLimited || unavailable ? 503 : 502, headers },
          );
        }
        throw error;
      }
    },
    'GET /ntfy': async ({ sql, userId, ntfy }) =>
      Response.json(await getNtfySubscription(sql, userId, ntfy), {
        headers: { 'Cache-Control': 'no-store' },
      }),
    // PUT saves the server, topic and token Settings sent.
    'PUT /ntfy': async ({ sql, userId, ntfy, body: readBody }) => {
      const body = await readBody();
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return Response.json({ error: 'Expected a JSON object' }, { status: 400 });
      }
      try {
        return Response.json(await saveNtfySubscription(sql, userId, body, ntfy), {
          headers: { 'Cache-Control': 'no-store' },
        });
      } catch (error) {
        if (error instanceof NtfySettingsError) {
          const status =
            error.code === 'topic_taken' ? 409 : error.code === 'tokens_not_configured' ? 501 : 400;
          return Response.json({ error: error.code, message: error.message }, { status });
        }
        throw error;
      }
    },
    'DELETE /ntfy': async ({ sql, userId }) => {
      await disableNtfySubscription(sql, userId);
      return new Response(null, { status: 204 });
    },
    'POST /ws-ticket': async ({ userId, env }) => {
      if (!env.INBOX_HUB) {
        return Response.json({ error: 'Realtime is not configured' }, { status: 503 });
      }
      const ticket = generateWsTicket();
      const stored = await env.INBOX_HUB.getByName(userId).issueTicket(ticket);
      if (!stored) {
        return Response.json({ error: 'Failed to issue ticket' }, { status: 500 });
      }
      return Response.json({ ticket, userId }, { headers: { 'Cache-Control': 'no-store' } });
    },
    'POST /notification-event': async ({ sql, userId, body }) =>
      handleNotificationEvent(sql, userId, await body()),
    'POST /push': async ({ sql, userId, ntfy, env, body }) =>
      sendPushNotification(sql, userId, await body(), { ntfy, env }),
    'POST /push-event': async ({ sql, userId, body }) => handlePushEvent(sql, userId, await body()),
  }),
  { strict: true },
);

const { worker } = createApiWorker({
  service: 'cookie-web-notifications',
  createSentryOptions,
  captureHandledException,
  beforeAuth: async ({ url, request, env }) => {
    if (url.pathname !== '/ws') return null;
    if (request.method !== 'GET') {
      return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET' } });
    }
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Expected Upgrade: websocket', { status: 426 });
    }
    const origin = request.headers.get('Origin');
    if (origin && !isAllowedOrigin(origin, env.ALLOWED_ORIGIN, env.SENTRY_ENVIRONMENT)) {
      return new Response('Forbidden', { status: 403 });
    }
    const userId = url.searchParams.get('user');
    const ticket = url.searchParams.get('ticket');
    if (!isValidWsUserId(userId) || !isValidWsTicket(ticket)) {
      return new Response('Unauthorized', { status: 401 });
    }
    if (!env.INBOX_HUB) {
      return new Response('Realtime is not configured', { status: 503 });
    }
    const target = new URL('https://inbox-hub/ws');
    target.searchParams.set('ticket', ticket);
    return env.INBOX_HUB.getByName(userId).fetch(new Request(target, { headers: request.headers }));
  },
  // Reads (the default) are idempotent, so a dropped Hyperdrive connection
  // gets one more go on a fresh client. Writes are not retried.
  route:
    ({ url, request, env }) =>
    (sql, userId) =>
      router.handle({
        url,
        request,
        sql,
        userId,
        env,
        ntfy: {
          baseUrl: env.NTFY_BASE_URL || DEFAULT_BASE_URL,
          tokenKey: env.NTFY_TOKEN_ENCRYPTION_KEY,
        },
      }),
  handlers: {
    /** @param {ScheduledController} _controller @param {import('./sentry.js').NotificationsEnv} env @param {ExecutionContext} ctx */
    async scheduled(_controller, env, ctx) {
      const sql = createSql(env.HYPERDRIVE.connectionString);
      ctx.waitUntil(
        Promise.allSettled([
          deliverReminders(sql, { tokenKey: env.NTFY_TOKEN_ENCRYPTION_KEY, env }),
          deliverAutomationPushes(sql, env),
          deliverPendingNtfy(sql, {
            baseUrl: env.NTFY_BASE_URL || DEFAULT_BASE_URL,
            tokenKey: env.NTFY_TOKEN_ENCRYPTION_KEY,
          }),
        ])
          .then((results) => {
            for (const result of results) if (result.status === 'rejected') throw result.reason;
          })
          .finally(() => endSql(sql)),
      );
    },
  },
});

export default worker;
