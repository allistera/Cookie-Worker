// Ported from Cookie-Web's api/calendar-events.js (the event-CRUD half; the
// recurrence expansion lives in recurrence.js). Behaviorally identical —
// same queries, validation, migration-window fallbacks, and status codes;
// only the (req, res) mutation style becomes returning a Response.

import { allowRequest } from '../../../shared/rate-limit.js';
import {
  buildRecurrenceRule,
  expandEventsPage,
  parseRangeParams,
  validRepeatPattern,
  WEEKDAY_CODES,
} from '../../../shared/recurrence.js';
import { generateCalendarEventDraft } from './calendarAi.js';
import { validId } from '../../../shared/pagination.js';
import { validDate, validTime } from '../../../shared/availabilityTime.js';
import {
  createGoogleEvent,
  deleteGoogleEvent,
  isGoogleId,
  listGoogleEvents,
  updateGoogleEvent,
  validTimeZone,
} from './googleCalendar.js';

const MAX_TITLE = 200;
const MAX_LOCATION = 200;
const MAX_DESCRIPTION = 2000;
// Google allows descriptions far longer than Cookie's own rows do; an event
// edited here must round-trip without the dialog rejecting what Google holds.
const MAX_GOOGLE_DESCRIPTION = 8000;
const MAX_AI_EVENT_TEXT = 1000;
const AI_RATE_LIMIT = { limit: 10, windowMs: 60_000 };
// The schema CHECK only enforces duration > 0; this upper bound stops an
// absurd value (e.g. 2e9 minutes ≈ 3800 years) from rendering as a giant
// block in every client that trusts the stored duration.
const MAX_DURATION_MINUTES = 30 * 24 * 60;
const LEGACY_CALENDAR_NAMES = new Map([
  ['work', 'Work'],
  ['personal', 'Personal'],
  ['focus', 'Focus time'],
  ['birthdays', 'Birthdays'],
  ['holidays', 'Holidays'],
]);
const ALLOWED_TONES = new Set(['default', 'dark', 'conflict', 'accepted', 'suggested']);
const REPEAT_FREQUENCIES = new Set(['none', 'daily', 'weekly', 'monthly', 'yearly']);

/**
 * @param {any} body
 * @param {{maxDescription?: number}} [limits]
 */
function validEventFields(body, { maxDescription = MAX_DESCRIPTION } = {}) {
  const title = String(body.title ?? '').trim();
  const description = String(body.description ?? '').trim() || null;
  const location = String(body.location ?? '').trim() || null;
  const date = String(body.date ?? '');
  const start = String(body.start ?? '');
  const duration = Number.isFinite(body.duration) ? Math.trunc(body.duration) : 0;
  const calendar = String(body.calendar ?? '');
  const tone = body.tone === null || body.tone === undefined ? null : String(body.tone);
  const repeat = String(body.repeat ?? 'none');
  const repeatUntil = String(body.repeatUntil ?? '') || null;
  const buffers = [body.prepMinutes, body.travelBeforeMinutes, body.travelAfterMinutes];
  const repeatDaysRaw = Array.isArray(body.repeatDays) ? body.repeatDays : null;

  if (
    !title ||
    title.length > MAX_TITLE ||
    !validDate(date) ||
    !validTime(start) ||
    duration <= 0 ||
    duration > MAX_DURATION_MINUTES ||
    buffers.some(
      (value) => value !== undefined && (!Number.isInteger(value) || value < 0 || value > 720),
    ) ||
    !(validId(calendar) || LEGACY_CALENDAR_NAMES.has(calendar) || isGoogleId(calendar)) ||
    (tone !== null && !ALLOWED_TONES.has(tone)) ||
    (location && location.length > MAX_LOCATION) ||
    (description && description.length > maxDescription) ||
    !REPEAT_FREQUENCIES.has(repeat) ||
    !validRepeatPattern(repeat, body.repeatInterval, body.repeatMonthly) ||
    (repeatUntil && !validDate(repeatUntil)) ||
    (repeatDaysRaw &&
      (repeat !== 'weekly' ||
        repeatDaysRaw.length === 0 ||
        repeatDaysRaw.some((/** @type {string} */ day) => !WEEKDAY_CODES.includes(day))))
  ) {
    return null;
  }
  // Stored in a fixed week order regardless of the order the client sent, so
  // the recurrence_rule string stays stable/comparable across edits.
  const repeatDays = repeatDaysRaw
    ? WEEKDAY_CODES.filter((code) => repeatDaysRaw.includes(code))
    : null;
  const recurrenceRule = buildRecurrenceRule(
    repeat,
    repeat === 'none' ? null : repeatUntil,
    repeatDays,
    body.repeatInterval,
    body.repeatMonthly,
  );
  const allDay = body.allDay === true && start === '00:00' && duration % 1440 === 0;
  if ((allDay || isGoogleId(calendar) || isGoogleId(body.id)) && buffers.some(Boolean)) return null;
  return {
    // An older client omitting the fields on PATCH preserves the existing
    // values. Explicit zero removes a buffer. All-day events have none.
    prepMinutes: allDay ? 0 : (body.prepMinutes ?? null),
    travelBeforeMinutes: allDay ? 0 : (body.travelBeforeMinutes ?? null),
    travelAfterMinutes: allDay ? 0 : (body.travelAfterMinutes ?? null),
    title,
    description,
    location,
    date,
    start,
    duration,
    calendar,
    tone,
    recurrenceRule,
    allDay,
  };
}

// A calendar id in the request body must actually belong to the caller —
// otherwise any authenticated user could file events under another user's
// calendar id (or a nonexistent one). Migration 0024 installs the composite FK
// that makes this ownership check authoritative in the database and closes
// resolve-then-write races.
/**
 * @param {import('postgres').Sql | import('postgres').TransactionSql} sql
 * @param {string} userId
 * @param {string} calendarId
 */
async function resolveCalendarId(sql, userId, calendarId) {
  const legacyName = LEGACY_CALENDAR_NAMES.get(calendarId) ?? null;
  const [row] = await sql`
    SELECT c.id, c.subscription_url AS "subscriptionUrl"
    FROM calendars c
    WHERE c.user_id = ${userId}
      AND (c.id::text = ${calendarId} OR c.name = ${legacyName})
    LIMIT 1
  `;
  return row ? { id: row.id, subscriptionUrl: row.subscriptionUrl } : null;
}

// The range filter keeps recurring masters unconditionally: a series row's
// event_date is its start, not its span, so a years-old weekly series must
// still reach expandEvents, which clips its occurrences to the range. A
// missing range binds the full date domain, preserving return-everything
// behavior for callers that don't window (the pre-range wire contract).
const RANGE_MIN = '0001-01-01';
const RANGE_MAX = '9999-12-31';

/**
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {{from: string, to: string} | null} range
 * @param {string | null} calendar
 */
async function fetchNormalizedEvents(sql, userId, range, calendar) {
  const calendarId = calendar && validId(calendar) ? calendar : null;
  const legacyName = calendar && !calendarId ? (LEGACY_CALENDAR_NAMES.get(calendar) ?? null) : null;
  if (calendar && !calendarId && !legacyName) return [];
  return sql`
    SELECT ce.id, ce.title, ce.description, ce.location, ce.event_date AS date,
           ce.start_time AS start, ce.duration_minutes AS duration,
           ce.prep_minutes AS "prepMinutes", ce.travel_before_minutes AS "travelBeforeMinutes",
           ce.travel_after_minutes AS "travelAfterMinutes",
           c.id::text AS calendar, ce.tone,
           ce.excluded_dates AS "excludedDates", ce.recurrence_rule AS "recurrenceRule",
           -- Only infer date-only imports for subscription rows written
           -- before sync could store the flag. Later timed imports can
           -- span whole days and still predate subscription UID tracking.
           (ce.all_day OR (c.subscription_url IS NOT NULL AND ce.subscription_uid IS NULL
             AND ce.created_at < COALESCE((SELECT applied_at FROM public.schema_migrations
               WHERE filename = '0027_all_day_events.sql'), '-infinity'::timestamptz)
             AND ce.start_time = '00:00' AND ce.duration_minutes % 1440 = 0)) AS "allDay",
           ce.is_auto_scheduled AS "autoScheduled"
    FROM calendar_events ce
    JOIN calendars c
      ON c.user_id = ce.user_id
     AND c.id = ce.calendar
    WHERE ce.user_id = ${userId}
      AND (ce.recurrence_rule IS NOT NULL
           OR ce.event_date BETWEEN ${range?.from ?? RANGE_MIN} AND ${range?.to ?? RANGE_MAX})
      AND (${calendarId}::uuid IS NULL OR ce.calendar = ${calendarId}::uuid)
      AND (${legacyName}::text IS NULL OR c.name = ${legacyName})
    ORDER BY ce.event_date, ce.start_time
  `;
}

// The optional calendar filter matches the same normalized id the rows
// report as `calendar`, and runs in SQL so it applies before expansion: a
// busy calendar can no longer spend the shared occurrence cap (and set
// `truncated`) on behalf of the one the caller asked for. It is a plain
// nullable parameter rather than a nested sql`` fragment, keeping one query
// per call for createMockSql's FIFO queue.
/**
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {{from: string, to: string} | null} [range]
 * @param {string | null} [calendar]
 */
export async function fetchEvents(sql, userId, range = null, calendar = null) {
  return fetchNormalizedEvents(sql, userId, range, calendar);
}

const READ_ONLY_ERROR = 'This calendar is read-only — its events sync automatically.';

/**
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {string} eventId
 */
async function isEventInSubscribedCalendar(sql, userId, eventId) {
  const [row] = await sql`
    SELECT c.subscription_url IS NOT NULL AS "isSubscribed"
    FROM calendar_events ce
    LEFT JOIN calendars c ON c.id = ce.calendar
    WHERE ce.id = ${eventId} AND ce.user_id = ${userId}
  `;
  return row?.isSubscribed ?? false;
}

/**
 * Stored events plus, when a Google account is connected, the same window of
 * its selected Google calendars (googleCalendar.js). `timeZone` (IANA, default
 * UTC) is the zone Google wall-clock times are expressed in — stored rows are
 * zone-less text already. A Google failure keeps the stored events and
 * reports `googleError` instead of failing the request.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {URL} url
 * @param {import('./sentry.js').CalendarEnv} [env]
 */
export async function listEvents(sql, userId, url, env = /** @type {any} */ ({})) {
  const { range, error } = parseRangeParams(url.searchParams);
  if (error || !range) {
    return Response.json({ error: 'from and to must be a valid YYYY-MM-DD pair' }, { status: 400 });
  }
  const timeZone = validTimeZone(url.searchParams.get('timeZone'));
  if (!timeZone) {
    return Response.json({ error: 'timeZone must be a valid IANA time zone' }, { status: 400 });
  }
  // Optional: a calendar id (or legacy slug) as the rows report it. It is
  // only ever a bound parameter, so an unknown value just matches nothing.
  // A Google calendar id filters to that calendar alone.
  const calendar = url.searchParams.get('calendar') || null;
  // Started first on purpose. The client has one connection and runs
  // statements in the order they are issued, so Google's connection lookup
  // goes ahead of the events read, and the requests to Google it unblocks are
  // in flight while that read runs rather than after it. It never throws.
  const googleEvents =
    calendar && !isGoogleId(calendar)
      ? { events: [], error: null, truncated: false }
      : listGoogleEvents(sql, userId, range, timeZone, env, { calendar });
  const [events, google] = await Promise.all([
    isGoogleId(calendar) ? [] : fetchEvents(sql, userId, range, calendar),
    googleEvents,
  ]);
  const { events: expanded, truncated } = expandEventsPage(events, new Date(), range);
  const merged = google.events.length
    ? [...expanded, ...google.events].sort(
        (a, b) => a.date.localeCompare(b.date) || a.start.localeCompare(b.start),
      )
    : expanded;
  return Response.json({
    events: merged,
    truncated: truncated || google.truncated,
    ...(google.error ? { googleError: google.error } : {}),
  });
}

/**
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 * @param {import('./sentry.js').CalendarEnv} [env]
 */
export async function createEvent(sql, userId, body, env = /** @type {any} */ ({})) {
  if (isGoogleId(body.calendar)) {
    const googleFields = validEventFields(body, { maxDescription: MAX_GOOGLE_DESCRIPTION });
    const timeZone = validTimeZone(body.timeZone);
    if (!googleFields || !timeZone) {
      return Response.json({ error: 'Invalid event fields' }, { status: 400 });
    }
    return createGoogleEvent(sql, userId, googleFields, timeZone, env);
  }
  return createNativeEvent(sql, userId, body);
}

/**
 * @param {import('postgres').Sql | import('postgres').TransactionSql} sql
 * @param {string} userId
 * @param {any} body
 */
async function createNativeEvent(sql, userId, body) {
  const fields = validEventFields(body);
  if (!fields) {
    return Response.json({ error: 'Invalid event fields' }, { status: 400 });
  }
  const calendar = await resolveCalendarId(sql, userId, fields.calendar);
  if (!calendar) {
    return Response.json({ error: 'Calendar not found' }, { status: 404 });
  }
  if (calendar.subscriptionUrl) {
    return Response.json({ error: READ_ONLY_ERROR }, { status: 403 });
  }

  // WHERE EXISTS keeps the graceful 404 (rather than an FK-violation error)
  // for the theoretical race where the user row is deleted between
  // verifyAccessToken and this insert, without re-deriving userId via email.
  const [event] = await sql`
    INSERT INTO calendar_events
      (user_id, title, description, location, event_date, start_time, duration_minutes, calendar, tone, recurrence_rule, all_day,
       prep_minutes, travel_before_minutes, travel_after_minutes)
    SELECT ${userId}, ${fields.title}, ${fields.description}, ${fields.location}, ${fields.date},
           ${fields.start}, ${fields.duration}, ${calendar.id}, ${fields.tone}, ${fields.recurrenceRule}, ${fields.allDay},
           ${fields.prepMinutes ?? 0}, ${fields.travelBeforeMinutes ?? 0}, ${fields.travelAfterMinutes ?? 0}
    WHERE EXISTS (SELECT 1 FROM users WHERE id = ${userId})
    RETURNING id, title, description, location, event_date AS date, start_time AS start,
              duration_minutes AS duration, calendar, tone, recurrence_rule AS "recurrenceRule", all_day AS "allDay",
              prep_minutes AS "prepMinutes", travel_before_minutes AS "travelBeforeMinutes",
              travel_after_minutes AS "travelAfterMinutes",
              is_auto_scheduled AS "autoScheduled"
  `;
  if (!event) {
    return Response.json({ error: 'User not found' }, { status: 404 });
  }
  return Response.json({ event }, { status: 201 });
}

/**
 * Lock the master so simultaneous moves cannot both detach the same slot.
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {string} occurrenceId
 * @param {any} [replacement]
 */
async function changeOccurrence(sql, userId, occurrenceId, replacement) {
  const [id, date, ...extra] = occurrenceId.split(':');
  if (
    !validId(id) ||
    !validDate(date) ||
    extra.length ||
    (replacement && (isGoogleId(replacement.calendar) || (replacement.repeat ?? 'none') !== 'none'))
  ) {
    return Response.json({ error: 'Invalid occurrence' }, { status: 400 });
  }
  return sql.begin(async (tx) => {
    const [master] = await tx`
      SELECT ce.id, ce.event_date AS date, ce.start_time AS start,
             ce.prep_minutes AS "prepMinutes", ce.travel_before_minutes AS "travelBeforeMinutes",
             ce.travel_after_minutes AS "travelAfterMinutes",
             ce.recurrence_rule AS "recurrenceRule", ce.excluded_dates AS "excludedDates",
             c.subscription_url IS NOT NULL AS "isSubscribed"
      FROM calendar_events ce JOIN calendars c ON c.id=ce.calendar AND c.user_id=ce.user_id
      WHERE ce.id=${id} AND ce.user_id=${userId} FOR UPDATE OF ce
    `;
    if (!master) return Response.json({ error: 'Event not found' }, { status: 404 });
    if (master.isSubscribed) return Response.json({ error: READ_ONLY_ERROR }, { status: 403 });
    const page = expandEventsPage([master], undefined, { from: date, to: date });
    if (page.events[0]?.id !== occurrenceId) {
      return Response.json({ error: 'This occurrence no longer exists.' }, { status: 409 });
    }
    const inherited = replacement?.allDay
      ? {}
      : {
          prepMinutes: master.prepMinutes,
          travelBeforeMinutes: master.travelBeforeMinutes,
          travelAfterMinutes: master.travelAfterMinutes,
        };
    const created = replacement
      ? await createNativeEvent(tx, userId, { ...inherited, ...replacement })
      : null;
    if (created && !created.ok) return created;
    await tx`UPDATE calendar_events SET excluded_dates=array_append(excluded_dates,${date}),updated_at=now()
      WHERE id=${id} AND user_id=${userId}`;
    return Response.json(created ? await created.json() : { ok: true });
  });
}

/**
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 * @param {import('./sentry.js').CalendarEnv} [env]
 */
export async function updateEvent(sql, userId, body, env = /** @type {any} */ ({})) {
  if (isGoogleId(body.id)) {
    const googleFields = validEventFields(body, { maxDescription: MAX_GOOGLE_DESCRIPTION });
    const timeZone = validTimeZone(body.timeZone);
    if (!googleFields || !timeZone) {
      return Response.json({ error: 'id and valid event fields are required' }, { status: 400 });
    }
    return updateGoogleEvent(sql, userId, String(body.id), googleFields, timeZone, env);
  }
  if (typeof body.id === 'string' && body.id.includes(':'))
    return changeOccurrence(sql, userId, body.id, body);
  const id = validId(body.id) ? String(body.id) : null;
  const fields = id ? validEventFields(body) : null;
  if (!fields) {
    return Response.json({ error: 'id and valid event fields are required' }, { status: 400 });
  }
  if (isGoogleId(fields.calendar)) {
    return Response.json(
      { error: 'Only a Google Calendar event can move to a Google calendar.' },
      { status: 400 },
    );
  }
  // Resolve the target calendar and check whether the event's current calendar
  // is subscribed in one round trip (postgres.js serializes under max: 1).
  const legacyName = LEGACY_CALENDAR_NAMES.get(fields.calendar) ?? null;
  const targetUuid = validId(fields.calendar) ? fields.calendar : null;
  const [lookup] = await sql`
    SELECT
      (
        SELECT json_build_object('id', c.id, 'subscriptionUrl', c.subscription_url)
        FROM calendars c
        WHERE c.user_id = ${userId}
          AND ((${targetUuid}::uuid IS NOT NULL AND c.id = ${targetUuid}::uuid)
               OR c.name = ${legacyName})
        LIMIT 1
      ) AS calendar,
      EXISTS (
        SELECT 1
        FROM calendar_events ce
        JOIN calendars c ON c.user_id = ce.user_id AND c.id = ce.calendar
        WHERE ce.id = ${id} AND ce.user_id = ${userId} AND c.subscription_url IS NOT NULL
      ) AS "eventInSubscribedCalendar"
  `;
  const calendar = lookup?.calendar ?? null;
  const eventInSubscribedCalendar = Boolean(lookup?.eventInSubscribedCalendar);
  if (!calendar) {
    return Response.json({ error: 'Calendar not found' }, { status: 404 });
  }
  if (calendar.subscriptionUrl || eventInSubscribedCalendar) {
    return Response.json({ error: READ_ONLY_ERROR }, { status: 403 });
  }

  const [event] = await sql`
    UPDATE calendar_events ce
    SET title = ${fields.title},
        description = ${fields.description},
        location = ${fields.location},
        event_date = ${fields.date},
        start_time = ${fields.start},
        duration_minutes = ${fields.duration},
        calendar = ${calendar.id},
        tone = ${fields.tone},
        recurrence_rule = ${fields.recurrenceRule},
        excluded_dates = CASE WHEN ${fields.recurrenceRule}::text IS NULL THEN '{}'::text[] ELSE ce.excluded_dates END,
        all_day = ${fields.allDay},
        prep_minutes = COALESCE(${fields.prepMinutes}, ce.prep_minutes),
        travel_before_minutes = COALESCE(${fields.travelBeforeMinutes}, ce.travel_before_minutes),
        travel_after_minutes = COALESCE(${fields.travelAfterMinutes}, ce.travel_after_minutes),
        updated_at = now()
    WHERE ce.id = ${id} AND ce.user_id = ${userId}
    RETURNING ce.id, ce.title, ce.description, ce.location, ce.event_date AS date,
              ce.start_time AS start, ce.duration_minutes AS duration, ce.calendar, ce.tone,
              ce.recurrence_rule AS "recurrenceRule", ce.all_day AS "allDay",
              ce.prep_minutes AS "prepMinutes", ce.travel_before_minutes AS "travelBeforeMinutes",
              ce.travel_after_minutes AS "travelAfterMinutes",
              ce.is_auto_scheduled AS "autoScheduled"
  `;
  if (!event) {
    return Response.json({ error: 'Event not found' }, { status: 404 });
  }
  return Response.json({ event });
}

/**
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 * @param {import('./sentry.js').CalendarEnv} [env]
 */
export async function deleteEvent(sql, userId, body, env = /** @type {any} */ ({})) {
  if (isGoogleId(body.id)) return deleteGoogleEvent(sql, userId, String(body.id), env);
  if (typeof body.id === 'string' && body.id.includes(':'))
    return changeOccurrence(sql, userId, body.id);
  const id = validId(body.id) ? String(body.id) : null;
  if (!id) {
    return Response.json({ error: 'id is required' }, { status: 400 });
  }
  if (await isEventInSubscribedCalendar(sql, userId, id)) {
    return Response.json({ error: READ_ONLY_ERROR }, { status: 403 });
  }
  const rows = await sql`
    WITH removed AS (
      DELETE FROM calendar_events ce
      WHERE ce.id = ${id} AND ce.user_id = ${userId}
      RETURNING ce.*
    ),
    archived AS (
      INSERT INTO recycle_bin (user_id, item_type, original_id, title, subtitle, payload)
      SELECT
        r.user_id,
        'event',
        r.id,
        COALESCE(NULLIF(btrim(r.title), ''), 'Untitled event'),
        concat_ws(' · ', r.event_date, CASE WHEN r.all_day THEN 'All day' ELSE r.start_time END),
        to_jsonb(r)
      FROM removed r
    )
    SELECT id FROM removed
  `;
  if (rows.length === 0) {
    return Response.json({ error: 'Event not found' }, { status: 404 });
  }
  return Response.json({ ok: true });
}

/**
 * POST /calendar-events with action=interpret — natural language to a
 * reviewable event draft.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 * @param {{OPENAI_API_KEY?: string, OPENAI_CALENDAR_MODEL?: string, OPENAI_COMPOSE_MODEL?: string}} env
 * @param {{generator?: (input: {text: string, now: string, timeZone: string}, apiKey: string, fetchImpl?: any, env?: any) => Promise<any>, now?: () => Date}} [overrides]
 */
export async function interpretEvent(sql, userId, body, env, overrides = {}) {
  const generator = overrides.generator ?? generateCalendarEventDraft;
  const now = overrides.now ?? (() => new Date());
  const text = String(body.text ?? '').trim();
  const timeZone = validTimeZone(body.timeZone);
  if (!text || text.length > MAX_AI_EVENT_TEXT || !timeZone) {
    return Response.json({ error: 'text and a valid time zone are required' }, { status: 400 });
  }
  if (!env.OPENAI_API_KEY) {
    return Response.json({ error: 'AI calendar creation is not configured' }, { status: 503 });
  }

  let allowed;
  try {
    allowed = await allowRequest(sql, userId, 'ai', AI_RATE_LIMIT);
  } catch (error) {
    console.error(
      'POST /calendar-events AI quota enforcement failed:',
      /** @type {Error} */ (error).message,
    );
    return Response.json(
      { error: 'AI calendar creation is temporarily unavailable' },
      { status: 503 },
    );
  }
  if (!allowed) {
    return Response.json({ error: 'Too many AI requests, slow down' }, { status: 429 });
  }

  try {
    const result = await generator(
      { text, now: now().toISOString(), timeZone },
      env.OPENAI_API_KEY,
      fetch,
      env,
    );
    return Response.json(result);
  } catch (error) {
    console.error('POST /calendar-events AI interpretation failed:', error);
    return Response.json({ error: 'AI calendar creation failed' }, { status: 502 });
  }
}
