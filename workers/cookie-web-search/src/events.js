// Cookie events are stored as floating wall times. Keep the search on live,
// owner-scoped rows so edits, deleted subscriptions and ended series take
// effect without an embedding job or an index of unbounded occurrences.
import {
  addDays,
  validTimeZone,
  wallClock,
} from '../../cookie-web-calendar/src/availabilityTime.js';
import { expandEventsPage, parseRecurrenceRule } from '../../cookie-web-calendar/src/recurrence.js';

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

/**
 * @typedef {{text: string, now: string, after?: string, before?: string, direction?: 'past'|'future'}} EventQuery
 * @param {import('postgres').Sql} sql @param {string} userId
 * @param {EventQuery} query
 */
export async function searchEvents(sql, userId, { text, now, after, before, direction }) {
  const today = now.slice(0, 10);
  const anchor =
    after && after > today ? after : before && before <= today ? addDays(before, -1) : today;
  // Preserve spaces inside quoted phrases. The separator cannot be part
  // of a search term, even when supplied by the caller.
  const terms = Array.from(
    text.replaceAll('\x1f', ' ').matchAll(/"([^"]+)"|(\S+)/g),
    (match) => match[1] ?? match[2],
  ).join('\x1f');
  const first = direction === 'future' ? today : (after ?? '0001-01-01');
  const end = direction === 'past' ? addDays(today, 1) : (before ?? '9999-12-31');
  // A series start is not a proxy for the distance to an occurrence.
  // Rank one-offs separately so even many old series cannot crowd out
  // a nearby appointment. Only cap the combined list after expansion.
  const anchorTime = anchor === today ? now : anchor + (anchor < today ? 'T23:59' : 'T00:00');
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
    SELECT * FROM matching WHERE "recurrenceRule" IS NOT NULL
    UNION ALL
    (SELECT * FROM matching WHERE "recurrenceRule" IS NULL
       AND (${direction ?? 'both'} = 'both' OR
          (CASE WHEN "allDay" THEN date < ${today} ELSE date || 'T' || start <= ${now} END)
          = ${direction === 'past'})
     ORDER BY abs(extract(epoch FROM (date::date + start::time - ${anchorTime}::timestamp))), id
     LIMIT 500)`;
  const matches = [];
  for (const row of rows) {
    const candidates = nearby(row, anchor).filter(
      (event) => (!after || event.date >= after) && (!before || event.date < before),
    );
    // An all-day event stays current through its entire local date.
    const past = (/** @type {any} */ event) =>
      event.allDay ? event.date < today : starts(event) <= now;
    const previous = candidates.findLast(past);
    const next = candidates.find((event) => !past(event));
    if (direction !== 'future' && previous) matches.push(previous);
    if (direction !== 'past' && next) matches.push(next);
  }
  // Compare as wall times, without interpreting a stored date as a UTC
  // instant or subjecting it to a second browser time zone conversion.
  const distance = (/** @type {any} */ event) =>
    Math.abs(Date.parse(starts(event) + 'Z') - Date.parse(now + 'Z'));
  return matches
    .sort((a, b) => distance(a) - distance(b) || a.id.localeCompare(b.id))
    .slice(0, 500)
    .map(({ id, title, date, start, allDay, location }) => ({
      type: 'event',
      id,
      title,
      date,
      start,
      allDay,
      location,
    }));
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
