import { isCalendarDate } from '../../../../shared/text.js';

const json = (data, status = 200) =>
  Response.json(data, { status, headers: { 'Cache-Control': 'private, no-store' } });
const invalid = (error) => json({ error }, 400);
const missing = () => json({ error: 'Habit not found.' }, 404);
const changed = () => json({ error: 'This habit changed. Refresh habits and try again.' }, 409);

function localDay(timeZone) {
  if (typeof timeZone !== 'string' || !/^[A-Za-z]/.test(timeZone) || timeZone.length > 100)
    return null;
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
  } catch {
    return null;
  }
}

// ISO weekdays, Monday = 1. Treat the date as a calendar day even at DST boundaries.
function scheduled(schedule, date) {
  return schedule && !schedule.paused && schedule.days.includes(new Date(date).getUTCDay() || 7);
}

/** @param {import('postgres').Sql | import('postgres').TransactionSql} sql
 * @param {string} userId @param {string} [id] */
async function readHabits(sql, userId, id) {
  return sql`
    SELECT h.id, h.name, h.schedules, h.revision,
      COALESCE((SELECT jsonb_agg(to_char(c.day, 'YYYY-MM-DD') ORDER BY c.day)
        FROM task_habit_completions c WHERE c.habit_id = h.id), '[]'::jsonb) AS completions
    FROM task_habits h WHERE h.user_id = ${userId} AND (${id ?? null}::uuid IS NULL OR h.id = ${id ?? null})
    ORDER BY h.created_at, h.id`;
}

/** @param {import('postgres').Sql} sql @param {string} userId */
export async function listHabits(sql, userId) {
  return json({ habits: await readHabits(sql, userId) });
}

// Serialize schedule edits and check-ins, including simultaneous retries from
// different clients. Child rows are only touched after locking the owned habit.
/** @param {import('postgres').Sql} sql @param {string} userId @param {string} id
 * @param {any} revision
 * @param {(tx: import('postgres').TransactionSql, schedules: any[]) => Promise<Response | void>} mutate */
async function changeHabit(sql, userId, id, revision, mutate) {
  if (!Number.isInteger(revision) || revision < 1) return invalid('A habit revision is required.');
  return sql.begin(async (tx) => {
    const [row] = await tx`
      SELECT schedules, revision FROM task_habits WHERE id = ${id} AND user_id = ${userId} FOR UPDATE`;
    if (!row) return missing();
    if (row.revision !== revision) return changed();
    const failure = await mutate(tx, row.schedules);
    if (failure) return failure;
    const [habit] = await readHabits(tx, userId, id);
    return json({ habit });
  });
}

/** @param {import('postgres').Sql} sql @param {string} userId @param {any} body @param {string} [id] */
export async function saveHabit(sql, userId, body, id) {
  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 100) return invalid('Give the habit a name of up to 100 characters.');
  const { days, paused = false } = body;
  if (
    !Array.isArray(days) ||
    !days.length ||
    days.length > 7 ||
    new Set(days).size !== days.length ||
    !days.every((day) => Number.isInteger(day) && day >= 1 && day <= 7) ||
    typeof paused !== 'boolean'
  )
    return invalid('Choose the days of the week for this habit.');
  const today = localDay(body.timeZone);
  if (!today) return invalid('Invalid time zone.');
  const schedule = { from: today, days: [...days].sort((a, b) => a - b), paused };
  if (!id) {
    const start = body.startDate ?? today;
    if (!isCalendarDate(start) || start < '1000-01-01' || start > today)
      return invalid('Choose a start date of today or earlier.');
    const [habit] = await sql`
      INSERT INTO task_habits (user_id, name, schedules)
      VALUES (${userId}, ${name}, ${sql.json([{ ...schedule, from: start }])})
      RETURNING id, name, revision, schedules, '[]'::jsonb AS completions`;
    return json({ habit }, 201);
  }
  return changeHabit(sql, userId, id, body.revision, async (tx, schedules) => {
    if (schedules[0].from > today) return invalid('Cannot edit a schedule before it starts.');
    // Keep an existing check-in on its original schedule, even if the user
    // pauses after checking in or travels back across a date boundary.
    const [last] = await tx`
      SELECT to_char(day + 1, 'YYYY-MM-DD') AS next FROM task_habit_completions
      WHERE habit_id = ${id} AND day >= ${today} ORDER BY day DESC LIMIT 1`;
    schedule.from = last?.next ?? today;
    // Multiple edits today replace each other, preserving every earlier rule.
    const history = schedules.filter((entry) => entry.from < schedule.from);
    const previous = history.at(-1);
    if (previous?.paused !== paused || previous.days.join() !== schedule.days.join())
      history.push(schedule);
    await tx`UPDATE task_habits SET name = ${name}, schedules = ${tx.json(history)}, revision = revision + 1
      WHERE user_id = ${userId} AND id = ${id}`;
  });
}

/** @param {import('postgres').Sql} sql @param {string} userId @param {string} id @param {any} body */
export async function setHabitCompletion(sql, userId, id, body) {
  const today = localDay(body?.timeZone);
  if (!today) return invalid('Invalid time zone.');
  const { date, completed } = body;
  if (!isCalendarDate(date) || date > today || typeof completed !== 'boolean')
    return invalid('Choose a valid check-in for today or earlier.');
  return changeHabit(sql, userId, id, body.revision, async (tx, schedules) => {
    if (
      !scheduled(
        schedules.findLast((entry) => entry.from <= date),
        date,
      )
    )
      return invalid('This habit was not scheduled on that date.');
    if (completed) {
      await tx`INSERT INTO task_habit_completions (habit_id, day) VALUES (${id}, ${date})
        ON CONFLICT (habit_id, day) DO NOTHING`;
    } else {
      await tx`DELETE FROM task_habit_completions WHERE habit_id = ${id} AND day = ${date}`;
    }
  });
}

/** @param {import('postgres').Sql} sql @param {string} userId @param {string} id @param {any} body */
export async function deleteHabit(sql, userId, id, body) {
  if (!Number.isInteger(body?.revision) || body.revision < 1 || body.revision > 2147483647)
    return invalid('A habit revision is required.');
  const deleted = await sql`DELETE FROM task_habits WHERE user_id = ${userId}
    AND id = ${id} AND revision = ${body.revision} RETURNING id`;
  return deleted.length ? json({ ok: true }) : changed();
}
