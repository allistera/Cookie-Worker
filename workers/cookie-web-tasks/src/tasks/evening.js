import { visibleMail } from '../../../../shared/commitments.js';
import { instantOf, wallClock } from '../../../cookie-web-calendar/src/googleCalendar.js';
import {
  addDays,
  validDate,
  validTimeZone,
} from '../../../cookie-web-calendar/src/availabilityTime.js';
import { isBlockedSql } from './taskDependencies.js';

// Read the owner's local day from the underlying records, independent of
// the morning digest's generation time, limits and rolling 24-hour window.
/** @param {import('postgres').Sql} sql @param {string} userId @param {URL} url */
export async function eveningReview(sql, userId, url) {
  const day = url.searchParams.get('date');
  const zone = url.searchParams.get('timeZone');
  if (!zone || !day || !validDate(day) || day.startsWith('0000') || !validTimeZone(zone)) {
    return Response.json({ error: 'Choose a valid date and time zone.' }, { status: 400 });
  }
  let review;
  try {
    [review] = await sql`
      WITH bounds AS (
        SELECT ${day}::date AS today, ${day}::date + 1 AS tomorrow,
          ${day}::date::timestamp AT TIME ZONE ${zone} AS starts,
          (${day}::date + 1)::timestamp AT TIME ZONE ${zone} AS ends
      ), promises AS (
        SELECT c.id, c.quote, c.due_on FROM commitments c
        JOIN messages m ON m.id=c.message_id LEFT JOIN message_ai ai ON ai.message_id=m.id
        WHERE c.user_id=${userId} AND c.status='open' AND ${visibleMail(sql, userId)}
      ), reminders AS (
        SELECT t.content AS title, t.due_date AS due FROM task_items t, bounds b
        WHERE t.user_id=${userId} AND t.kind='task' AND t.completed_at IS NULL
          AND t.due_date BETWEEN b.tomorrow AND b.today+7
        UNION ALL
        SELECT p.quote, p.due_on FROM promises p, bounds b
        WHERE p.due_on BETWEEN b.tomorrow AND b.today+7 AND NOT EXISTS (
          SELECT 1 FROM task_items t WHERE t.user_id=${userId} AND t.source_commitment_id=p.id AND t.completed_at IS NULL)
      )
      SELECT
        (SELECT count(*)::int FROM task_activity a WHERE a.user_id=${userId} AND a.action='completed'
          AND a.occurred_at >= b.starts AND a.occurred_at < b.ends AND a.occurred_at <= now()) AS completed,
        (SELECT count(*)::int FROM messages m LEFT JOIN message_ai ai ON ai.message_id=m.id
          WHERE ${visibleMail(sql, userId)} AND NOT m.is_sent AND m.is_archived
            AND m.archived_at >= b.starts AND m.archived_at < b.ends AND m.archived_at <= now()) AS cleared,
        (SELECT count(*)::int FROM promises) AS outstanding,
        (SELECT json_build_object('title',title,'date',due) FROM reminders
          ORDER BY (title ~* '(^|[^[:alnum:]])(bills?|invoices?|payments?|rent|renewals?|pay)([^[:alnum:]]|$)') DESC, due, title LIMIT 1) AS reminder,
        to_json(ARRAY(SELECT json_build_object('dueDate',t.due_date,'dueTime',to_char(t.due_time,'HH24:MI'),
          'durationMinutes',t.duration_minutes,'timeZone',t.time_zone) FROM task_items t
          WHERE t.user_id=${userId} AND t.completed_at IS NULL AND t.kind='task' AND t.due_time IS NOT NULL
            AND t.due_date BETWEEN b.today-2 AND b.tomorrow+2 ORDER BY t.due_date,t.due_time)) AS reserved,
        to_json(ARRAY(SELECT json_build_object('id',t.id,'content',t.content,'dueDate',t.due_date,
          'durationMinutes',t.duration_minutes)
          FROM task_items t WHERE t.user_id=${userId} AND t.completed_at IS NULL AND t.kind='task'
            AND t.due_date <= b.tomorrow AND t.due_time IS NULL AND t.recurrence IS NULL
            AND NOT ${isBlockedSql(sql)}
          ORDER BY t.priority, t.due_date, t.position, t.id LIMIT 50)) AS candidates
      FROM bounds b`;
  } catch (error) {
    if (/** @type {{code?:string}} */ (error)?.code !== '22023') throw error;
    return Response.json({ error: 'Unknown time zone.' }, { status: 400 });
  }
  // Task writes use Intl, which supports zones (including fixed offsets)
  // that PostgreSQL may reject or read with the opposite sign.
  const tomorrow = addDays(day, 1);
  const reserved = [];
  for (const task of review.reserved) {
    const { date, time } = wallClock(instantOf(task.dueDate, task.dueTime, task.timeZone), zone);
    // Estimates are capped at 1440 minutes. After conversion only tasks
    // starting today or tomorrow can occupy tomorrow's working day.
    if (date === day || date === tomorrow) {
      reserved.push({ dueDate: date, dueTime: time, durationMinutes: task.durationMinutes });
    }
  }
  return Response.json(
    { ...review, reserved },
    { headers: { 'Cache-Control': 'private, no-store' } },
  );
}
