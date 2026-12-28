import { validId } from './pagination.js';

const INBOX_PING_OPS = new Set(['INSERT', 'UPDATE', 'DELETE', 'REMINDER', 'PUSH']);

/**
 * Validates and normalizes a content-free inbox ping payload to
 * `{ op, event_id? }`. Mirrors what Postgres `realtime.send` broadcasts so
 * Cookie-Web handles both sources identically during cutover.
 *
 * @param {any} payload
 * @returns {{ op: 'INSERT' | 'UPDATE' | 'DELETE' | 'REMINDER' | 'PUSH', event_id?: string } | null}
 */
export function normalizeInboxPayload(payload) {
  const op = payload?.op;
  if (!INBOX_PING_OPS.has(op)) return null;
  if (payload.event_id === undefined || payload.event_id === null) return { op };
  const eventId = String(payload.event_id);
  if (!validId(eventId)) return null;
  return { op, event_id: eventId };
}

/**
 * Best-effort push of a content-free inbox ping to `cookie-web-notifications`
 * over its `INBOX_PUSH` service binding (`InboxInternal` entrypoint). Never
 * throws: the database write has already committed, and the client's fallback
 * refresh recovers any missed ping.
 *
 * @param {any} env
 * @param {string | null | undefined} userId
 * @param {{ op: 'INSERT' | 'UPDATE' | 'DELETE' | 'REMINDER' | 'PUSH', event_id?: string | null }} payload
 * @returns {Promise<boolean>}
 */
export async function pushInboxPing(env, userId, payload) {
  if (!env?.INBOX_PUSH || !validId(userId)) return false;
  const normalized = normalizeInboxPayload(payload);
  if (!normalized) return false;
  try {
    await env.INBOX_PUSH.push(userId, normalized);
    return true;
  } catch (err) {
    console.log(
      JSON.stringify({
        event: 'inbox_push_failed',
        op: normalized.op,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return false;
  }
}
