import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { insertUser } from '../../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../../test/database/index.js';
import { handleCommandPlan } from '../src/commandPlan.js';

describe.skipIf(!hasTestDatabase())('planning a command on PostgreSQL', () => {
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;
  beforeAll(async () => {
    db = await createMigratedDatabase('command plan');
    sql = postgres(db.url, { max: 1, onnotice: () => undefined });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });

  it('finds the tasks to move by text with LIKE wildcards in it', async () => {
    const owner = await insertUser(sql);
    await sql`INSERT INTO task_items (user_id, content, kind)
      VALUES (${owner}, 'Send q3_report', 'task'), (${owner}, 'Send q3 report', 'task')`;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          output_text: JSON.stringify({
            kind: 'move_tasks',
            summary: 'Move the report.',
            textFilter: 'q3_report',
            toDate: '2027-01-01',
          }),
        }),
      ),
    );
    const response = await handleCommandPlan(
      sql,
      owner,
      { instruction: 'Move q3_report to Friday', today: '2026-12-29' },
      { OPENAI_API_KEY: 'test-key' },
    );
    const { plan } = await response.json();
    expect(plan.tasks.map((/** @type {any} */ task) => task.content)).toEqual(['Send q3_report']);
  });

  it('does not propose a slot on an all-day event or the 1001st stored event', async () => {
    const owner = await insertUser(sql);
    const [calendar] = await sql`
      INSERT INTO calendars (user_id, name, color)
      VALUES (${owner}, 'Focus time', '#1a73e8') RETURNING id`;
    await sql`
      INSERT INTO calendar_events (user_id, title, event_date, start_time, duration_minutes, calendar, all_day)
      VALUES (${owner}, 'Bank holiday', '2027-01-04', '00:00', 1440, ${calendar.id}, true)`;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          output_text: JSON.stringify({
            kind: 'schedule_event',
            summary: 'Block an hour.',
            eventTitle: 'Focus block',
            durationMinutes: 60,
            windowStart: '2027-01-04',
            windowEnd: '2027-01-05',
            preferredTime: 'morning',
            calendarName: 'Focus time',
          }),
        }),
      ),
    );
    const holiday = await handleCommandPlan(
      sql,
      owner,
      { instruction: 'Block an hour next Monday morning', today: '2026-12-29' },
      { OPENAI_API_KEY: 'test-key' },
    );
    const holidayPlan = (await holiday.json()).plan;
    expect(holidayPlan.event?.date).not.toBe('2027-01-04');
    expect(holidayPlan.event).toMatchObject({ date: '2027-01-05', start: '09:00' });

    await sql`DELETE FROM calendar_events WHERE user_id = ${owner}`;
    const fillers = Array.from({ length: 1000 }, (_, index) => ({
      user_id: owner,
      title: `Filler ${index}`,
      event_date: '2027-01-04',
      start_time: '16:00',
      duration_minutes: 15,
      calendar: calendar.id,
      all_day: false,
    }));
    await sql`INSERT INTO calendar_events ${sql(fillers)}`;
    await sql`
      INSERT INTO calendar_events (user_id, title, event_date, start_time, duration_minutes, calendar, all_day)
      VALUES (${owner}, 'Offsite', '2027-01-04', '09:00', 480, ${calendar.id}, false)`;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          output_text: JSON.stringify({
            kind: 'schedule_event',
            summary: 'Block an hour.',
            eventTitle: 'Focus block',
            durationMinutes: 60,
            windowStart: '2027-01-04',
            windowEnd: '2027-01-04',
            preferredTime: 'morning',
            calendarName: 'Focus time',
          }),
        }),
      ),
    );
    const overflow = await handleCommandPlan(
      sql,
      owner,
      { instruction: 'Block an hour next Monday morning', today: '2026-12-29' },
      { OPENAI_API_KEY: 'test-key' },
    );
    const overflowPlan = (await overflow.json()).plan;
    expect(overflowPlan.event).toBeNull();
  });
});
