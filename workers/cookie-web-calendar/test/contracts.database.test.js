// GET /calendar-events, built from real rows (a single event, an all-day
// one and a weekly series), against the API contracts in shared/contracts.
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { insertUser } from '../../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../../test/database/index.js';
import { expectContractResponse } from '../../../shared/test/contracts.js';
import { createEvent, listEvents } from '../src/calendarEvents.js';

const USER = crypto.randomUUID();

describe.skipIf(!hasTestDatabase())('calendar Worker contracts on PostgreSQL', () => {
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;

  beforeAll(async () => {
    db = await createMigratedDatabase('calendar contracts');
    sql = postgres(db.url, { max: 1, onnotice: () => undefined });
    await insertUser(sql, { id: USER });
  });
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });

  it('GET /calendar-events: single events, all-day events and occurrences', async () => {
    const [calendar] = await sql`
      INSERT INTO calendars (user_id, name, color) VALUES (${USER}, 'Work', '#1a73e8') RETURNING id`;
    const event = (/** @type {Record<string, unknown>} */ fields) =>
      createEvent(sql, USER, {
        title: 'Standup',
        date: '2026-03-02',
        start: '09:00',
        duration: 15,
        calendar: calendar.id,
        ...fields,
      });
    expect((await event({ location: 'Room 1', tone: 'dark' })).status).toBe(201);
    expect((await event({ repeat: 'weekly', repeatDays: ['MO', 'WE'] })).status).toBe(201);
    await sql`INSERT INTO calendar_events
      (user_id, title, event_date, start_time, duration_minutes, calendar, all_day)
      VALUES (${USER}, 'Holiday', '2026-03-04', '00:00', 1440, ${calendar.id}, true)`;

    const url = new URL('https://calendar.example/calendar-events?from=2026-03-01&to=2026-03-14');
    const body = await expectContractResponse(
      'calendarEvents.list',
      await listEvents(sql, USER, url),
    );
    expect(body.events.length).toBeGreaterThan(4);
    expect(body.events).toContainEqual(expect.objectContaining({ seriesDate: '2026-03-02' }));
  });
});
