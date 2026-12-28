// Direct push notifications triggered by automations or Cookie MCP tools.
// Delivers through ntfy (when the owner has enabled an ntfy subscription in
// Settings) and/or the owner's browser (via a short-lived claim/ack queue and
// content-free WebSocket pings on InboxHub).

import { validId } from '../../../shared/pagination.js';
import { pushInboxLocal, pushInboxLocalCount } from './inboxHub.js';
import { accessTokenFor, NtfyPublishError, publishNtfy } from './ntfy.js';

const NO_STORE = { 'Cache-Control': 'no-store' };
const MAX_TITLE_LENGTH = 200;
const MAX_BODY_LENGTH = 1000;
const MAX_PATH_LENGTH = 500;
const CHANNELS = new Set(['both', 'ntfy', 'browser']);
const DEFAULT_TITLE = 'Cookie';
const DEFAULT_PATH = '/automations';

/** @param {string} message @param {number} [status] */
function refuse(message, status = 400) {
  return Response.json({ error: message }, { status, headers: NO_STORE });
}

/** @param {unknown} value */
function cleanPath(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_PATH;
  if (typeof value !== 'string') return null;
  const trimmed = value.replaceAll('\0', '').trim();
  if (!trimmed) return DEFAULT_PATH;
  if (trimmed.length > MAX_PATH_LENGTH || !trimmed.startsWith('/') || trimmed.startsWith('//')) {
    return null;
  }
  return trimmed;
}

/**
 * Sends a push notification for `userId` through ntfy and/or the browser.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} input
 * @param {{ntfy: {baseUrl: string, tokenKey?: string}, env?: any, fetchImpl?: typeof fetch}} options
 */
export async function sendPushNotification(sql, userId, input, options) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return refuse('Expected a JSON object');
  }
  const rawBody = input.body ?? input.message;
  const bodyText = typeof rawBody === 'string' ? rawBody.replaceAll('\0', '').trim() : '';
  if (!bodyText || bodyText.length > MAX_BODY_LENGTH) {
    return refuse(`body must be 1 to ${MAX_BODY_LENGTH} characters`);
  }
  let title = DEFAULT_TITLE;
  if (input.title !== undefined && input.title !== null && input.title !== '') {
    if (typeof input.title !== 'string') return refuse('title must be a string');
    const trimmedTitle = input.title.replaceAll('\0', '').trim();
    if (trimmedTitle.length > MAX_TITLE_LENGTH) {
      return refuse(`title must be at most ${MAX_TITLE_LENGTH} characters`);
    }
    if (trimmedTitle) title = trimmedTitle;
  }
  const path = cleanPath(input.path);
  if (!path) return refuse('path must be a relative Cookie path starting with /');

  const channel = input.channel === undefined ? 'both' : String(input.channel);
  if (!CHANNELS.has(channel)) {
    return refuse('channel must be one of both, ntfy, or browser');
  }

  const wantsNtfy = channel === 'both' || channel === 'ntfy';
  const wantsBrowser = channel === 'both' || channel === 'browser';

  /** @type {{attempted: boolean, sent: boolean, reason?: string, error?: string}} */
  let ntfyResult = { attempted: false, sent: false };
  /** @type {{queued: boolean, deliveredTabs: number, eventId?: string}} */
  let browserResult = { queued: false, deliveredTabs: 0 };

  if (wantsNtfy) {
    const [subscription] = await sql`
      SELECT server_url, topic, enabled, access_token_encrypted
      FROM ntfy_subscriptions
      WHERE user_id = ${userId} AND enabled
    `;
    if (!subscription) {
      if (channel === 'ntfy') {
        return refuse('ntfy notifications are not enabled in Settings.', 409);
      }
      ntfyResult = { attempted: false, sent: false, reason: 'not_enabled' };
    } else {
      try {
        const accessToken = await accessTokenFor(
          subscription.access_token_encrypted,
          options.ntfy.tokenKey,
        );
        await publishNtfy(
          {
            topic: String(subscription.topic),
            accessToken,
            messageId: crypto.randomUUID(),
            title,
            bodyText,
            clickPath: path,
            tags: 'bell',
          },
          {
            baseUrl: String(subscription.server_url || options.ntfy.baseUrl),
            fetchImpl: options.fetchImpl,
            maxAttempts: 2,
          },
        );
        ntfyResult = { attempted: true, sent: true };
      } catch (error) {
        const errorText =
          error instanceof NtfyPublishError
            ? `ntfy responded ${error.status}`
            : 'ntfy delivery failed';
        if (channel === 'ntfy') {
          const status =
            error instanceof NtfyPublishError && (error.status === 429 || error.status >= 500)
              ? 503
              : 502;
          return refuse(`Could not deliver push notification via ntfy (${errorText}).`, status);
        }
        ntfyResult = { attempted: true, sent: false, error: errorText };
      }
    }
  }

  if (wantsBrowser) {
    const [inserted] = await sql`
      INSERT INTO automation_push_events (user_id, title, body, path)
      VALUES (${userId}, ${title}, ${bodyText}, ${path})
      RETURNING event_id AS "eventId"
    `;
    const eventId = String(inserted.eventId);
    const deliveredTabs = await pushInboxLocalCount(options.env, userId, {
      op: 'PUSH',
      event_id: eventId,
    });
    browserResult = { queued: true, deliveredTabs, eventId };
  }

  return Response.json(
    {
      sent: ntfyResult.sent || browserResult.queued,
      ntfy: ntfyResult,
      browser: browserResult,
    },
    { headers: NO_STORE },
  );
}

/**
 * Claims or acknowledges a queued browser push notification (same two-step
 * 30-second lease as `/reminder-event` and `/notification-event`).
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 */
export async function handlePushEvent(sql, userId, body) {
  if (
    !validId(body?.eventId || '') ||
    !['claim', 'ack'].includes(body?.action) ||
    (body.action === 'ack' && !validId(body?.claimToken || ''))
  ) {
    return refuse('Invalid push notification event request');
  }

  if (body.action === 'ack') {
    await sql`
      UPDATE automation_push_events
      SET shown_at = now()
      WHERE event_id = ${body.eventId}
        AND user_id = ${userId}
        AND claim_token = ${body.claimToken}
    `;
    return new Response(null, { status: 204, headers: NO_STORE });
  }

  const [row] = await sql`
    UPDATE automation_push_events
    SET claim_token = gen_random_uuid(),
        claimed_until = now() + interval '30 seconds'
    WHERE event_id = ${body.eventId}
      AND user_id = ${userId}
      AND shown_at IS NULL
      AND expires_at > now()
      AND (claimed_until IS NULL OR claimed_until < now())
    RETURNING event_id, claim_token, title, body, path
  `;
  if (!row) return new Response(null, { status: 204, headers: NO_STORE });
  return Response.json(
    {
      eventId: row.event_id,
      claimToken: row.claim_token,
      notification: {
        title: row.title,
        body: row.body,
        path: row.path,
      },
    },
    { headers: NO_STORE },
  );
}

/**
 * Prunes expired automation push rows and re-pings open browser tabs for any
 * unshown, unexpired, unleased push events during the 1-minute cron tick.
 *
 * @param {import('postgres').Sql} sql
 * @param {any} env
 */
export async function deliverAutomationPushes(sql, env) {
  await sql`DELETE FROM automation_push_events WHERE expires_at < now() - interval '1 day'`;
  if (!env?.INBOX_HUB) return;
  const rows = await sql`
    SELECT user_id, event_id
    FROM automation_push_events
    WHERE shown_at IS NULL
      AND expires_at > now()
      AND (claimed_until IS NULL OR claimed_until < now())
    ORDER BY created_at ASC
    LIMIT 200
  `;
  if (rows.length > 0) {
    await Promise.allSettled(
      rows.map((row) => pushInboxLocal(env, row.user_id, { op: 'PUSH', event_id: row.event_id })),
    );
  }
}
