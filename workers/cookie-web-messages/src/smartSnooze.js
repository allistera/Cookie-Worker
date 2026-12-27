import { validId } from '../../../shared/pagination.js';
import { validDate, validTimeZone } from '../../cookie-web-calendar/src/availabilityTime.js';
import { expandEventsPage } from '../../cookie-web-calendar/src/recurrence.js';

const invalid = () => Response.json({ error: 'Invalid snooze condition.' }, { status: 400 });
const unavailable = () =>
  Response.json({ error: 'Choose an open task or a meeting that has not ended.' }, { status: 409 });

// Include undated tasks and sub-tasks. Surface commitments from this email
// before the other open tasks, and let the caller narrow a long list.
export async function snoozeTasks(sql, userId, params) {
  const id = params.get('message');
  const query = (params.get('q') ?? '').trim();
  if (!validId(id) || query.length > 160) return invalid();
  const tasks = await sql`
    SELECT t.id, t.content AS title, t.due_date::text AS "dueDate",
           coalesce(c.message_id = ${id}, false) AS related
    FROM task_items t LEFT JOIN commitments c ON c.id = t.source_commitment_id AND c.user_id=t.user_id
    WHERE t.user_id = ${userId} AND t.kind='task' AND t.completed_at IS NULL
      AND strpos(lower(t.content), lower(${query})) > 0
    ORDER BY related DESC, t.due_date NULLS LAST, t.updated_at DESC, t.id LIMIT 50`;
  return Response.json({ tasks }, { headers: { 'Cache-Control': 'private, no-store' } });
}

/** @param {import('postgres').Sql} sql */
export async function smartSnooze(sql, userId, body, onChanged) {
  const { id, smart_snooze: condition } = body;
  if (
    !validId(id) ||
    Object.keys(body).length !== 2 ||
    (condition !== null && typeof condition?.target !== 'string')
  ) {
    return invalid();
  }
  const { kind, target, timeZone } = condition ?? {};
  const result = await sql.begin(async (tx) => {
    /** @type {string | null} */
    let until = '9999-01-01T00:00:00.000Z';
    let snooze;
    // Lock the source before the message so a concurrent completion or
    // calendar edit either precedes validation or sees the new wait.
    if (condition === null) {
      // Return immediately, using the same clock as the inbox predicate.
      until = null;
      snooze = null;
    } else if (kind === 'reply') {
      const address = target.trim().toLowerCase();
      if (address.length > 320 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address)) return invalid();
      // The same lock as inbound thread assignment.
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${userId}, 0))`;
      snooze = { kind, target: address };
    } else if (kind === 'task') {
      if (!validId(target)) return invalid();
      const [task] = await tx`SELECT id, content FROM task_items
        WHERE user_id=${userId} AND id=${target} AND kind='task' AND completed_at IS NULL FOR SHARE`;
      if (!task) return unavailable();
      snooze = { kind, target: task.id, title: task.content };
    } else if (kind === 'event') {
      const [eventId, day, ...extra] = target.split(':');
      if (
        !validId(eventId) ||
        extra.length ||
        (day !== undefined && !validDate(day)) ||
        !validTimeZone(timeZone)
      )
        return invalid();
      const [event] = await tx`SELECT id, title, event_date AS date, start_time AS start,
        duration_minutes AS duration, recurrence_rule AS "recurrenceRule", excluded_dates AS "excludedDates"
        FROM calendar_events WHERE user_id=${userId} AND id=${eventId} AND NOT all_day FOR SHARE`;
      if (!event || Boolean(event.recurrenceRule) !== Boolean(day)) return unavailable();
      if (
        day &&
        expandEventsPage([event], undefined, { from: day, to: day }).events[0]?.id !==
          target.toLowerCase()
      )
        return unavailable();
      let end;
      try {
        [end] = await tx`SELECT snooze_event_end(${day ?? event.date}, ${event.start},
          ${event.duration}, ${timeZone}) AS instant`;
      } catch (error) {
        if (/** @type {{code?: string}} */ (error)?.code === '22023') return invalid();
        throw error;
      }
      if (!end || end.instant.getTime() <= Date.now()) return unavailable();
      until = end.instant.toISOString();
      snooze = { kind, target: target.toLowerCase(), title: event.title, timeZone };
    } else return invalid();

    const [message] =
      await tx`UPDATE messages m SET scheduled_for=coalesce(${until}::timestamptz, now()),
        smart_snooze=${
          snooze === null
            ? tx`NULL`
            : kind === 'reply'
              ? tx`${tx.json(snooze)}::jsonb || jsonb_build_object('since', clock_timestamp())`
              : tx`${tx.json(snooze)}::jsonb`
        }, search_indexed_at=NULL
      FROM message_ai ai WHERE m.id=${id} AND m.user_id=${userId}
        AND NOT m.is_sent AND NOT m.is_archived AND NOT m.is_deleted AND m.screening_status='allowed'
        AND (${condition !== null} OR m.scheduled_for > now())
        AND ai.message_id=m.id AND ai.status='completed' AND ai.spam_verdict IS DISTINCT FROM 'spam'
      RETURNING m.id, m.is_unread, m.is_starred, m.is_archived, m.is_deleted, m.scheduled_for, m.smart_snooze`;
    if (!message) return Response.json({ error: 'Message not found' }, { status: 404 });
    return Response.json({ message });
  });
  if (result.ok) onChanged?.(id);
  return result;
}
