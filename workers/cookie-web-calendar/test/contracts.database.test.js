// GET /calendar-events, built from real rows (a single event, an all-day
// one and a weekly series), against the API contracts in shared/contracts.
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { insertUser } from '../../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../../test/database/index.js';
import { expectContractResponse } from '../../../shared/test/contracts.js';
import { listCalendars } from '../src/calendars.js';
import { createEvent, listEvents, updateEvent, deleteEvent } from '../src/calendarEvents.js';
import { manageCalendarFeeds, readCalendarFeed } from '../src/calendarFeeds.js';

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

  it('recognizes old subscribed holidays without reclassifying timed midnight visits', async () => {
    const [feed] = await sql`
      INSERT INTO calendars (user_id, name, color, subscription_url)
      VALUES (${USER}, 'Feed', '#1a73e8', 'https://example.org/calendar.ics') RETURNING id`;
    const [local] = await sql`
      INSERT INTO calendars (user_id, name, color) VALUES (${USER}, 'Visits', '#1a73e8') RETURNING id`;
    await sql`INSERT INTO calendar_events
      (user_id, calendar, title, event_date, start_time, duration_minutes, subscription_uid, created_at)
      VALUES
        (${USER}, ${feed.id}, 'Legacy holiday', '2026-06-02', '00:00', 1440, NULL, '2000-01-01'),
        (${USER}, ${feed.id}, 'Pre-UID visit', '2026-06-02', '00:00', 1440, NULL, now()),
        (${USER}, ${feed.id}, 'Imported visit', '2026-06-02', '00:00', 1440, '', now()),
        (${USER}, ${local.id}, 'Local visit', '2026-06-02', '00:00', 1440, NULL, '2000-01-01')`;
    const url = new URL('https://calendar.example/calendar-events?from=2026-06-02&to=2026-06-02');
    const { events } = await expectContractResponse(
      'calendarEvents.list',
      await listEvents(sql, USER, url),
    );
    expect(events).toContainEqual(
      expect.objectContaining({ title: 'Legacy holiday', allDay: true }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({ title: 'Imported visit', allDay: false }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({ title: 'Pre-UID visit', allDay: false }),
    );
    expect(events).toContainEqual(expect.objectContaining({ title: 'Local visit', allDay: false }));
  });

  it('keeps appointment times intact and preserves omitted buffers on older clients', async () => {
    const [calendar] = await sql`
      INSERT INTO calendars (user_id, name, color) VALUES (${USER}, 'Trips', '#1a73e8') RETURNING id`;
    const fields = {
      calendar: calendar.id,
      date: '2026-05-01',
      title: 'Visit',
      start: '10:15',
      duration: 45,
    };
    const buffers = { prepMinutes: 10, travelBeforeMinutes: 15, travelAfterMinutes: 30 };
    const { event } = await (await createEvent(sql, USER, { ...fields, ...buffers })).json();
    expect(event).toMatchObject({ ...fields, ...buffers });
    const edited = await updateEvent(sql, USER, { ...fields, id: event.id, travelAfterMinutes: 0 });
    expect(await edited.json()).toMatchObject({ event: { ...buffers, travelAfterMinutes: 0 } });
    const url = new URL('https://calendar.example/calendar-events?from=2026-05-01&to=2026-05-01');
    const body = await expectContractResponse(
      'calendarEvents.list',
      await listEvents(sql, USER, url),
    );
    expect(body.events).toContainEqual(
      expect.objectContaining({ ...fields, ...buffers, travelAfterMinutes: 0 }),
    );
  });

  it('detaches only a real, owned occurrence and preserves the rest of the series', async () => {
    const [calendar] = await sql`
      INSERT INTO calendars (user_id, name, color) VALUES (${USER}, 'Reviews', '#1a73e8') RETURNING id`;
    const fields = {
      calendar: calendar.id,
      title: 'Review',
      date: '2026-01-02',
      start: '09:30',
      duration: 45,
    };
    const create = await createEvent(sql, USER, {
      ...fields,
      repeat: 'monthly',
      repeatMonthly: '-1FR',
      prepMinutes: 25,
    });
    expect(create.status).toBe(201);
    const { event } = await create.json();
    const id = event.id + ':2026-02-27';
    const move = { ...fields, id, date: '2026-03-01', start: '13:00' };
    expect((await deleteEvent(sql, crypto.randomUUID(), { id })).status).toBe(404);
    expect((await updateEvent(sql, USER, { ...move, id: event.id + ':2026-02-20' })).status).toBe(
      409,
    );
    expect((await updateEvent(sql, USER, { ...move, calendar: crypto.randomUUID() })).status).toBe(
      404,
    );
    const moved = await updateEvent(sql, USER, move);
    expect(moved.status).toBe(200);
    expect(await moved.json()).toMatchObject({
      event: {
        id: expect.not.stringMatching(event.id),
        date: move.date,
        start: move.start,
        prepMinutes: 25,
        recurrenceRule: null,
      },
    });
    expect((await updateEvent(sql, USER, move)).status).toBe(409);
    expect((await deleteEvent(sql, USER, { id: event.id + ':2026-03-27' })).status).toBe(200);
    const url = new URL(
      `https://calendar.example/calendar-events?from=2026-01-01&to=2026-04-30&calendar=${calendar.id}`,
    );
    const body = await expectContractResponse(
      'calendarEvents.list',
      await listEvents(sql, USER, url),
    );
    expect(body.events).toHaveLength(3);
    expect(body.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ date: '2026-01-30', start: '09:30', seriesId: event.id }),
        expect.objectContaining({ date: '2026-03-01', start: '13:00', recurrenceRule: null }),
        expect.objectContaining({ date: '2026-04-24', start: '09:30', seriesId: event.id }),
      ]),
    );
  });

  it('fingerprints and edge-caches private calendar feeds across edits and revocations', async () => {
    const [calendar] = await sql`
      INSERT INTO calendars (user_id, name, color) VALUES (${USER}, 'Cached', '#1a73e8') RETURNING id`;
    const created = await manageCalendarFeeds(
      sql,
      USER,
      new Request('https://calendar.example/calendar-feeds', {
        method: 'POST',
        body: JSON.stringify({ calendarId: calendar.id }),
      }),
    );
    const { token } = await created.json();
    const feedRequest = (headers = {}) =>
      new Request(`https://calendar.example/calendar-feed.ics?token=${token}`, { headers });
    const store = new Map();
    const cache = /** @type {any} */ ({
      match: async (req) => store.get(req.url)?.clone(),
      put: async (req, res) => {
        store.set(req.url, res.clone());
      },
    });

    const empty = await readCalendarFeed(sql, feedRequest(), { cache });
    expect(empty.status).toBe(200);
    expect(await empty.text()).not.toContain('BEGIN:VEVENT');
    expect(store.size).toBe(1);

    const { event } = await (
      await createEvent(sql, USER, {
        calendar: calendar.id,
        title: 'First',
        date: '2026-06-10',
        start: '11:00',
        duration: 30,
      })
    ).json();
    const first = await readCalendarFeed(sql, feedRequest(), { cache });
    expect(first.status).toBe(200);
    expect(await first.text()).toContain('SUMMARY:First');
    const firstEtag = first.headers.get('ETag');
    expect(store.size).toBe(2);

    const cached = await readCalendarFeed(sql, feedRequest({ 'If-None-Match': firstEtag }), {
      cache,
    });
    expect(cached.status).toBe(304);

    await updateEvent(sql, USER, {
      id: event.id,
      calendar: calendar.id,
      title: 'Second',
      date: '2026-06-10',
      start: '11:00',
      duration: 30,
    });
    const updated = await readCalendarFeed(sql, feedRequest(), { cache });
    expect(updated.status).toBe(200);
    expect(updated.headers.get('ETag')).not.toBe(firstEtag);
    expect(await updated.text()).toContain('SUMMARY:Second');

    await manageCalendarFeeds(
      sql,
      USER,
      new Request('https://calendar.example/calendar-feeds', {
        method: 'DELETE',
        body: JSON.stringify({ calendarId: calendar.id }),
      }),
    );
    const revoked = await readCalendarFeed(sql, feedRequest(), { cache });
    expect(revoked.status).toBe(404);
  });

  it('GET /calendars: feeds that keep failing do not hold up the others', async () => {
    const reader = crypto.randomUUID();
    await insertUser(sql, { id: reader });
    const url = (/** @type {string} */ name) =>
      `https://calendar.google.com/calendar/ical/${name}/public/basic.ics`;
    const feeds = [
      ['broken-1', url('broken-1'), 5],
      ['broken-2', url('broken-2'), 4],
      ['host-no-longer-allowed', 'https://feeds.example.com/x.ics', 6],
      ['working', url('working'), 1],
    ];
    for (const [name, feedUrl, days] of feeds) {
      await sql`INSERT INTO calendars (user_id, name, color, subscription_url, subscription_synced_at)
        VALUES (${reader}, ${name}, '#1a73e8', ${feedUrl}, now() - make_interval(days => ${days}))`;
    }
    /** @type {string[]} */
    let tried = [];
    const sync = async (/** @type {any[]} */ ...[, , , feedUrl]) => {
      tried.push(feedUrl);
      return { ok: false, error: 'down' };
    };
    const load = async (now = Date.now()) => {
      tried = [];
      /** @type {((sql: any) => Promise<void>)[]} */
      const deferred = [];
      const response = await listCalendars(sql, reader, /** @type {any} */ ({}), {
        defer: (task) => deferred.push(task),
        now: () => now,
        sync: /** @type {any} */ (sync),
        timeZone: 'Europe/London',
      });
      for (const task of deferred) await task(sql);
      expect(JSON.stringify(await response.json())).not.toContain('ttempted');
      return tried;
    };

    expect(await load()).toEqual([url('broken-1'), url('broken-2')]);
    expect(await load()).toEqual([url('working')]);
    // All were just tried, so nothing is asked again until the retry is due.
    expect(await load()).toEqual([]);
    expect(await load(Date.now() + 2 * 3_600_000)).toEqual([url('broken-1'), url('broken-2')]);
  });
});
