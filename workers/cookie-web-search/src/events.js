// Cookie events are stored as floating wall times. Keep the search on live,
// owner-scoped rows so edits, deleted subscriptions and ended series take
// effect without an embedding job or an index of unbounded occurrences.
import {
  addDays,
  validTimeZone,
  wallClock,
} from '../../cookie-web-calendar/src/availabilityTime.js';
import { expandEventsPage } from '../../cookie-web-calendar/src/recurrence.js';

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
  const until = row.recurrenceRule.split('UNTIL=')[1];
  const centre = anchor < row.date ? row.date : until && anchor > until ? until : anchor;
  const span = row.recurrenceRule.startsWith('YEARLY')
    ? 366
    : row.recurrenceRule.startsWith('MONTHLY')
      ? 31
      : 7;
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
  const terms = text.trim().split(/\s+/).filter(Boolean).join(' ');
  // Literal substrings, including % and _, with terms allowed to match
  // different fields. Bound the number of masters entering recurrence work.
  const rows = await sql`
    SELECT id, title, location, event_date AS date, start_time AS start,
           all_day AS "allDay", recurrence_rule AS "recurrenceRule"
    FROM calendar_events
    WHERE user_id = ${userId}
      AND event_date < ${before ?? '9999-12-31'}
      AND (recurrence_rule IS NOT NULL OR event_date >= ${after ?? '0001-01-01'})
      AND NOT EXISTS (
        SELECT FROM unnest(string_to_array(lower(${terms}), ' ')) AS words(term)
        WHERE strpos(lower(concat_ws(' ', title, location, description)), term) = 0
      )
    ORDER BY recurrence_rule IS NULL, abs(event_date::date - ${anchor}::date), id
    LIMIT 500`;
  const matches = [];
  for (const row of rows) {
    const candidates = nearby(row, anchor).filter(
      (event) => (!after || event.date >= after) && (!before || event.date < before),
    );
    const previous = candidates.findLast((event) => starts(event) <= now);
    const next = candidates.find((event) => starts(event) > now);
    if (direction !== 'future' && previous) matches.push(previous);
    if (direction !== 'past' && next) matches.push(next);
  }
  // Compare as wall times, without interpreting a stored date as a UTC
  // instant or subjecting it to a second browser time zone conversion.
  const distance = (/** @type {any} */ event) =>
    Math.abs(Date.parse(starts(event) + 'Z') - Date.parse(now + 'Z'));
  return matches
    .sort((a, b) => distance(a) - distance(b) || a.id.localeCompare(b.id))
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
  'a an the when where what which who was were is are i my me we our do did does have had has will am can could would you please tell show give find search list for to at of on in with about from go get going see saw visit last latest most recent previous past next upcoming future time date scheduled booked calendar appointments appointment meetings meeting events event schedule today tomorrow yesterday s'.split(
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
