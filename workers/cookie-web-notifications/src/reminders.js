import { validId } from '../../../shared/pagination.js';
import { wallClockParts } from '../../../shared/wallClock.js';
import { validTimeZone } from '../../cookie-web-calendar/src/availabilityTime.js';
import { expandEventsPage } from '../../cookie-web-calendar/src/recurrence.js';
import { accessTokenFor, DELIVERY_CONCURRENCY, publishNtfy } from './ntfy.js';
import { pushInboxLocal } from './inboxHub.js';

const headers = { 'Cache-Control': 'no-store' };
const MINUTE = 60_000;
const WINDOW = 5;

/** @param {import('postgres').Sql} sql @param {string} userId @param {any} [body] */
export async function reminderSettings(sql, userId, body) {
  if (body !== undefined) {
    if (
      !body ||
      ![null, 5, 10, 15, 30, 60].includes(body.eventMinutes) ||
      typeof body.taskDue !== 'boolean' ||
      !validTimeZone(body.timeZone)
    ) {
      return Response.json({ error: 'Invalid reminder settings' }, { status: 400, headers });
    }
    await sql`INSERT INTO reminder_settings (user_id, event_minutes, task_due, time_zone)
      VALUES (${userId}, ${body.eventMinutes}, ${body.taskDue}, ${body.timeZone})
      ON CONFLICT (user_id) DO UPDATE SET event_minutes = EXCLUDED.event_minutes,
        task_due = EXCLUDED.task_due, time_zone = EXCLUDED.time_zone`;
  }
  const [row] = await sql`SELECT event_minutes AS "eventMinutes", task_due AS "taskDue",
     time_zone AS "timeZone" FROM reminder_settings WHERE user_id = ${userId}`;
  return Response.json(row ?? { eventMinutes: null, taskDue: false, timeZone: null }, { headers });
}

// Walk real minutes so a lead time can cross midnight or a DST change.
// The unique local occurrence key also collapses a repeated autumn hour.
/** @param {any[]} sources @param {number} now */
export function dueReminders(sources, now) {
  const windows = new Map();
  const due = [];
  for (const { excluded_dates: excludedDates, ...source } of sources) {
    const { time_zone: zone, lead_minutes: lead, local_time: time } = source;
    const key = `${zone}:${lead}`;
    if (!windows.has(key)) {
      const minutes = new Map();
      if (validTimeZone(zone)) {
        for (let i = 0; i < WINDOW; i++) {
          const at = (Math.floor(now / MINUTE) - i) * MINUTE;
          const parts = wallClockParts(at + lead * MINUTE, zone);
          minutes.set(`${parts.hour}:${parts.minute}`, {
            date: `${parts.year}-${parts.month}-${parts.day}`,
            expires: new Date(at + WINDOW * MINUTE).toISOString(),
          });
        }
      }
      windows.set(key, minutes);
    }
    const slot = windows.get(key).get(time);
    if (!slot) continue;
    const { date, expires } = slot;
    if (source.recurrence_rule) {
      const series = {
        id: source.source_id,
        date: source.source_date,
        start: time,
        recurrenceRule: source.recurrence_rule,
        excludedDates,
      };
      if (!expandEventsPage([series], new Date(now), { from: date, to: date }).events.length)
        continue;
    } else if (date !== source.source_date) continue;
    due.push({ ...source, occurrence_date: date, expires_at: expires });
  }
  return due;
}

/** @param {any} row */
function notification(row) {
  const task = row.kind === 'task';
  const id = row.recurrence_rule ? `${row.source_id}:${row.occurrence_date}` : row.source_id;
  return {
    title: task ? 'Task due' : `Event starts at ${row.local_time}`,
    body: row.title,
    path: task
      ? `/tasks?task=${id}`
      : `/calendar?date=${row.occurrence_date}&event=${encodeURIComponent(id)}`,
  };
}

/** @param {import('postgres').Sql} sql @param {string} userId @param {any} body */
export async function browserReminder(sql, userId, body) {
  if (
    !validId(body?.eventId || '') ||
    !['claim', 'ack'].includes(body.action) ||
    (body.action === 'ack' && !validId(body.claimToken || ''))
  ) {
    return Response.json({ error: 'Invalid reminder request' }, { status: 400, headers });
  }
  if (body.action === 'ack') {
    await sql`UPDATE reminder_events SET shown_at = now()
      WHERE event_id = ${body.eventId} AND user_id = ${userId} AND claim_token = ${body.claimToken}`;
  } else {
    const [row] = await sql`UPDATE reminder_events r
      SET claim_token = gen_random_uuid(), claimed_until = now() + interval '30 seconds'
      FROM active_reminders a WHERE a.event_id = r.event_id AND r.user_id = ${userId}
        AND r.event_id = ${body.eventId} AND r.shown_at IS NULL
        AND (r.claimed_until IS NULL OR r.claimed_until < now())
      RETURNING r.*, a.title`;
    if (row)
      return Response.json(
        { eventId: row.event_id, claimToken: row.claim_token, reminder: notification(row) },
        { headers },
      );
  }
  return new Response(null, { status: 204, headers });
}

/** @param {import('postgres').Sql} sql @param {any} [env] */
async function broadcastReminders(sql, env) {
  // Repeat unacknowledged pings during the short catch-up window. No
  // calendar or task content leaves the authenticated API.
  const rows =
    await sql`SELECT realtime.send(jsonb_build_object('op','REMINDER','event_id',event_id),
    'inbox-changed', 'inbox:' || user_id::text, true), user_id, event_id
    FROM active_reminders WHERE shown_at IS NULL
      AND (claimed_until IS NULL OR claimed_until < now())`;
  if (env?.INBOX_HUB && rows.length > 0) {
    await Promise.allSettled(
      rows.map((row) =>
        pushInboxLocal(env, row.user_id, { op: 'REMINDER', event_id: row.event_id }),
      ),
    );
  }
}

/** @typedef {{tokenKey?: string, fetchImpl?: typeof fetch, env?: any}} PublishOptions */

/** @param {import('postgres').Sql} sql @param {PublishOptions} options */
async function publishReminders(sql, options) {
  const rows = await sql`SELECT a.event_id FROM active_reminders a
    JOIN ntfy_subscriptions s USING (user_id)
    WHERE s.enabled AND a.published_at IS NULL AND (a.ntfy_until IS NULL OR a.ntfy_until < now())
    ORDER BY a.ntfy_until NULLS FIRST, a.expires_at, a.event_id`;
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(DELIVERY_CONCURRENCY, rows.length) }, async () => {
      while (next < rows.length) {
        const id = rows[next++].event_id;
        // Claim immediately before the single bounded attempt, rechecking
        // both the live schedule and the current subscription. Retry next tick.
        const [row] =
          await sql`UPDATE reminder_events r SET ntfy_until = now() + interval '30 seconds'
        FROM active_reminders a JOIN ntfy_subscriptions s USING (user_id)
        WHERE r.event_id = ${id} AND a.event_id = r.event_id AND s.enabled
          AND r.published_at IS NULL AND (r.ntfy_until IS NULL OR r.ntfy_until < now())
        RETURNING r.*, a.title, s.topic, s.server_url, s.access_token_encrypted`;
        if (!row) continue;
        const alert = notification(row);
        try {
          await publishNtfy(
            {
              topic: row.topic,
              accessToken: await accessTokenFor(row.access_token_encrypted, options.tokenKey),
              messageId: id,
              title: alert.title,
              bodyText: alert.body,
              reminderPath: alert.path,
            },
            { baseUrl: row.server_url, fetchImpl: options.fetchImpl, maxAttempts: 1 },
          );
        } catch {
          // Leave the lease to expire. Never log a topic, token or title.
          continue;
        }
        await sql`UPDATE reminder_events SET published_at = now() WHERE event_id = ${id}`;
      }
    }),
  );
}

/** @param {import('postgres').Sql} sql @param {PublishOptions} [options] */
export async function deliverReminders(sql, options = {}) {
  // Retain expired keys through a repeated hour for deduplication.
  await sql`DELETE FROM reminder_events WHERE expires_at < now() - interval '1 day'`;
  const sources = await sql`SELECT user_id, kind, source_id, source_date, local_time,
    recurrence_rule, lead_minutes, time_zone,
    (SELECT e.excluded_dates FROM calendar_events e WHERE e.user_id=s.user_id AND s.kind='event' AND e.id=s.source_id) AS excluded_dates
    FROM reminder_sources s ORDER BY user_id, kind, source_id`;
  const due = dueReminders(sources, Date.now());
  // Refresh the schedule when a pending occurrence moves to another
  // reminder window. Keep both delivery receipts so edits cannot resend it.
  // Chunk inserts to stay below the Postgres bind parameter limit.
  for (let i = 0; i < due.length; i += 500) {
    await sql`INSERT INTO reminder_events ${sql(due.slice(i, i + 500))}
      ON CONFLICT (user_id, kind, source_id, occurrence_date, local_time, time_zone)
      DO UPDATE SET lead_minutes = EXCLUDED.lead_minutes, source_date = EXCLUDED.source_date,
        recurrence_rule = EXCLUDED.recurrence_rule, expires_at = EXCLUDED.expires_at
      WHERE (reminder_events.lead_minutes, reminder_events.source_date, reminder_events.recurrence_rule)
        IS DISTINCT FROM (EXCLUDED.lead_minutes, EXCLUDED.source_date, EXCLUDED.recurrence_rule)`;
  }
  const results = await Promise.allSettled([
    broadcastReminders(sql, options.env),
    publishReminders(sql, options),
  ]);
  for (const result of results) if (result.status === 'rejected') throw result.reason;
}
