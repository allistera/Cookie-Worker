// Cookie events are stored as floating wall times. Keep the search on live,
// owner-scoped rows so edits, deleted subscriptions and ended series take
// effect without an embedding job or an index of unbounded occurrences.
// Google events are not stored in calendar_events; matching hits come from
// the same live Google listing GET /calendar-events uses.
import { addDays, validTimeZone, wallClock } from '../../../shared/availabilityTime.js';
import { expandEventsPage, parseRecurrenceRule } from '../../../shared/recurrence.js';
import { listGoogleEvents } from '../../cookie-web-calendar/src/googleCalendar.js';

const MATCH_CAP = 500;
// Same default window GET /calendar-events uses when the caller omits from/to.
const GOOGLE_PAST_DAYS = 365;
const GOOGLE_FUTURE_DAYS = 730;
const GOOGLE_MAX_RANGE_DAYS = GOOGLE_PAST_DAYS + GOOGLE_FUTURE_DAYS;

/** @param {unknown} zone @param {Date} [now] */
export function localNow(zone, now = new Date()) {
  return wallClock(typeof zone === 'string' && validTimeZone(zone) ? zone : 'UTC')(now).slice(
    0,
    16,
  );
}

/** @param {any} event */
function starts(event) {
  return event.date + 'T' + (event.allDay ? '00:00' : event.start);
}

/**
 * A repeating meeting gets its previous and next occurrence, not every
 * occurrence since creation. Clamp the window to the series and query
 * bounds before expanding, including a series that ended years ago.
 * @param {any} row @param {string} anchor
 */
function nearby(row, anchor) {
  if (!row.recurrenceRule) return [row];
  const rule = parseRecurrenceRule(row.recurrenceRule);
  if (!rule) return [];
  const { until, interval, freq } = rule;
  const centre = anchor < row.date ? row.date : until && anchor > until ? until : anchor;
  const gap =
    freq === 'YEARLY' ? 366 : freq === 'MONTHLY' ? 35 : freq === 'WEEKLY' ? 7 * interval : 1;
  const span = gap * (1 + (row.excludedDates?.length ?? 0));
  return expandEventsPage([row], undefined, {
    from: addDays(centre, -span),
    to: addDays(centre, span),
  }).events;
}

/** @param {string} from @param {string} to */
function daysBetween(from, to) {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/**
 * Google listing needs a finite inclusive range. Honour after/before when
 * present, otherwise the calendar default window, then clamp to the same
 * maximum span GET /calendar-events accepts.
 * @param {{now: string, after?: string, before?: string, direction?: 'past'|'future', anchor: string}} query
 */
function googleSearchRange({ now, after, before, direction, anchor }) {
  const today = now.slice(0, 10);
  let from = after ?? (direction === 'future' ? today : addDays(today, -GOOGLE_PAST_DAYS));
  let to = before
    ? addDays(before, -1)
    : direction === 'past'
      ? today
      : addDays(today, GOOGLE_FUTURE_DAYS);
  if (direction === 'future' && from < today) from = today;
  if (direction === 'past' && to > today) to = today;
  if (from > to) return { range: null, truncated: false };
  let truncated = false;
  if (daysBetween(from, to) > GOOGLE_MAX_RANGE_DAYS) {
    truncated = true;
    const half = Math.floor(GOOGLE_MAX_RANGE_DAYS / 2);
    from = addDays(anchor, -half);
    to = addDays(from, GOOGLE_MAX_RANGE_DAYS);
  }
  return { range: { from, to }, truncated };
}

/** @param {any} event @param {string[]} words */
function matchesTerms(event, words) {
  if (!words.length || (words.length === 1 && words[0] === '')) return true;
  const haystack =
    `${event.title ?? ''} ${event.location ?? ''} ${event.description ?? ''}`.toLowerCase();
  return words.every((term) => haystack.includes(term.toLowerCase()));
}

/**
 * @typedef {{text: string, now: string, after?: string, before?: string, direction?: 'past'|'future', timeZone?: string}} EventQuery
 * @param {import('postgres').Sql} sql @param {string} userId
 * @param {EventQuery} query
 * @param {import('../../cookie-web-calendar/src/googleCalendar.js').GoogleCalendarEnv} [env]
 * @param {{fetchImpl?: typeof fetch, now?: () => number}} [overrides]
 * @returns {Promise<{events: {type: 'event', id: string, title: string, date: string, start: string, allDay: boolean, location: string | null}[], truncated: boolean, googleError: string | null}>}
 */
export async function searchEvents(
  sql,
  userId,
  { text, now, after, before, direction, timeZone },
  env = {},
  overrides = {},
) {
  const today = now.slice(0, 10);
  const anchor =
    after && after > today ? after : before && before <= today ? addDays(before, -1) : today;
  // Preserve spaces inside quoted phrases. The separator cannot be part
  // of a search term, even when supplied by the caller.
  const terms = Array.from(
    text.replaceAll('\x1f', ' ').matchAll(/"([^"]+)"|(\S+)/g),
    (match) => match[1] ?? match[2],
  ).join('\x1f');
  const words = terms ? terms.split('\x1f') : [];
  const first = direction === 'future' ? today : (after ?? '0001-01-01');
  const end = direction === 'past' ? addDays(today, 1) : (before ?? '9999-12-31');
  // A series start is not a proxy for the distance to an occurrence.
  // Rank one-offs separately so even many old series cannot crowd out
  // a nearby appointment. Cap recurring series before expansion so a
  // broad search cannot load every matching series.
  const anchorTime = anchor === today ? now : anchor + (anchor < today ? 'T23:59' : 'T00:00');
  const zone = typeof timeZone === 'string' && validTimeZone(timeZone) ? timeZone : 'UTC';
  const googleWindow = googleSearchRange({ now, after, before, direction, anchor });
  const googlePromise = googleWindow.range
    ? listGoogleEvents(sql, userId, googleWindow.range, zone, env, {
        ...overrides,
        q: words.filter(Boolean).join(' ') || undefined,
      })
    : Promise.resolve({ events: [], error: null, truncated: false });
  const rows = await sql`
    WITH matching AS (
      SELECT id, title, location, event_date AS date, start_time AS start,
             (all_day OR (start_time = '00:00' AND duration_minutes >= 1440)) AS "allDay",
             recurrence_rule AS "recurrenceRule",excluded_dates AS "excludedDates"
      FROM calendar_events
      WHERE user_id = ${userId}
        AND event_date < ${end}
        AND (recurrence_rule IS NOT NULL OR event_date >= ${first})
        AND NOT EXISTS (
          SELECT FROM unnest(string_to_array(lower(${terms}), chr(31))) AS words(term)
          WHERE strpos(lower(concat_ws(' ', title, location, description)), term) = 0
        )
    )
    (SELECT * FROM matching WHERE "recurrenceRule" IS NOT NULL
     ORDER BY id LIMIT ${MATCH_CAP + 1})
    UNION ALL
    (SELECT * FROM matching WHERE "recurrenceRule" IS NULL
       AND (${direction ?? 'both'} = 'both' OR
          (CASE WHEN "allDay" THEN date < ${today} ELSE date || 'T' || start <= ${now} END)
          = ${direction === 'past'})
     ORDER BY abs(extract(epoch FROM (date::date + start::time - ${anchorTime}::timestamp))), id
     LIMIT ${MATCH_CAP + 1})`;
  const google = await googlePromise;
  const recurringRows = rows.filter((row) => row.recurrenceRule);
  const oneOffRows = rows.filter((row) => !row.recurrenceRule);
  let truncated =
    recurringRows.length > MATCH_CAP ||
    oneOffRows.length > MATCH_CAP ||
    google.truncated ||
    googleWindow.truncated;
  const nativeRows = [...recurringRows.slice(0, MATCH_CAP), ...oneOffRows.slice(0, MATCH_CAP)];
  const matches = [];
  // An all-day event stays current through its entire local date.
  const past = (/** @type {any} */ event) =>
    event.allDay ? event.date < today : starts(event) <= now;
  for (const row of nativeRows) {
    const candidates = nearby(row, anchor).filter(
      (event) => (!after || event.date >= after) && (!before || event.date < before),
    );
    const previous = candidates.findLast(past);
    const next = candidates.find((event) => !past(event));
    if (direction !== 'future' && previous) matches.push(previous);
    if (direction !== 'past' && next) matches.push(next);
  }
  /** @type {Map<string, any[]>} */
  const googleSeries = new Map();
  for (const event of google.events) {
    if (!matchesTerms(event, words)) continue;
    if ((after && event.date < after) || (before && event.date >= before)) continue;
    const key =
      event.recurring && event.googleRecurringEventId
        ? `google:${event.googleCalendarId}:${event.googleRecurringEventId}`
        : event.id;
    const group = googleSeries.get(key);
    if (group) group.push(event);
    else googleSeries.set(key, [event]);
  }
  for (const group of googleSeries.values()) {
    const candidates = group
      .slice()
      .sort((a, b) => starts(a).localeCompare(starts(b)) || a.id.localeCompare(b.id));
    const previous = candidates.findLast(past);
    const next = candidates.find((event) => !past(event));
    if (direction !== 'future' && previous) matches.push(previous);
    if (direction !== 'past' && next) matches.push(next);
  }
  // Compare as wall times, without interpreting a stored date as a UTC
  // instant or subjecting it to a second browser time zone conversion.
  const distance = (/** @type {any} */ event) =>
    Math.abs(Date.parse(starts(event) + 'Z') - Date.parse(now + 'Z'));
  const ranked = matches.sort((a, b) => distance(a) - distance(b) || a.id.localeCompare(b.id));
  if (ranked.length > MATCH_CAP) truncated = true;
  return {
    events: ranked.slice(0, MATCH_CAP).map(({ id, title, date, start, allDay, location }) => ({
      type: 'event',
      id,
      title,
      date,
      start,
      allDay,
      location,
    })),
    truncated,
    googleError: google.error,
  };
}

// Keep the topic words of a question for a literal calendar lookup. Only
// an explicit scheduling request can issue a topic-free query.
const QUESTION_WORDS = new Set(
  'a an the when where what which who was were is are i my me we our do did does have had has will am can could would you please tell show give find search list for to at of on in with about from go get going see saw meet met visit visited attend attended happen happened take place last latest most recent previous past next upcoming future time date scheduled booked calendar appointments appointment meetings meeting events event schedule today tomorrow yesterday s'.split(
    ' ',
  ),
);

/** @param {string} question @param {string} now @returns {EventQuery|null} */
export function calendarQuestion(question, now) {
  const words = question.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const topic = words.filter((word) => !QUESTION_WORDS.has(word));
  if (
    !topic.length &&
    !/\b(calendar|schedule|appointments?|meetings?|events?|today|tomorrow|yesterday)\b/i.test(
      question,
    )
  )
    return null;
  const text = topic.join(' ');
  if (text.length > 500) return null;
  const relativeDay = question.match(/\b(today|tomorrow|yesterday)\b/i)?.[0].toLowerCase();
  if (relativeDay) {
    const after = addDays(
      now.slice(0, 10),
      relativeDay === 'tomorrow' ? 1 : relativeDay === 'yesterday' ? -1 : 0,
    );
    return { text, now, after, before: addDays(after, 1) };
  }
  if (/\b(next|upcoming|future|will)\b/i.test(question)) return { text, now, direction: 'future' };
  if (/\b(last|latest|recent|previous|past|did|was|were)\b/i.test(question))
    return { text, now, direction: 'past' };
  return { text, now };
}
