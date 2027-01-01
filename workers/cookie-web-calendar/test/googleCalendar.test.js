import { describe, expect, it, vi } from 'vitest';

import {
  GOOGLE_API_URL,
  addDays,
  createGoogleEvent,
  deleteGoogleEvent,
  googleCalendarEntries,
  instantOf,
  listGoogleEvents,
  mapGoogleEvent,
  parseGoogleCalendarId,
  parseGoogleEventId,
  updateGoogleEvent,
  wallClock,
} from '../src/googleCalendar.js';
import { createMockSql } from './helpers.js';
import {
  USER_ID,
  env,
  WORK,
  PRIMARY,
  SHARED,
  jsonResponse,
  connectionRow,
  googleFetch,
} from './googleFixtures.js';
import { expectContract } from '../../../shared/test/contracts.js';

describe('ids', () => {
  it('splits event ids on the last colon and rejects malformed ones', () => {
    expect(
      parseGoogleEventId('google:work@group.calendar.google.com:abc_20261010T090000Z'),
    ).toEqual({
      calendarId: 'work@group.calendar.google.com',
      eventId: 'abc_20261010T090000Z',
    });
    expect(parseGoogleEventId('google:onlycalendar')).toBeNull();
    expect(parseGoogleEventId('google::event')).toBeNull();
    expect(parseGoogleEventId('google:cal:')).toBeNull();
    expect(parseGoogleEventId('google:person@example.com:trip@2026-10-11')).toEqual({
      calendarId: 'person@example.com',
      eventId: 'trip',
    });
    expect(parseGoogleEventId('google:person@example.com:@2026-10-11')).toBeNull();
    expect(parseGoogleEventId('11111111-1111-1111-1111-111111111111')).toBeNull();
    expect(parseGoogleCalendarId('google:person@example.com')).toBe('person@example.com');
    expect(parseGoogleCalendarId('google:')).toBeNull();
    expect(parseGoogleCalendarId('work')).toBeNull();
  });
});

describe('time zones', () => {
  it('reads a wall clock in the requested zone, including across DST', () => {
    expect(wallClock(Date.parse('2026-07-01T12:00:00Z'), 'Europe/London')).toMatchObject({
      date: '2026-07-01',
      time: '13:00',
    });
    expect(wallClock(Date.parse('2026-12-01T12:00:00Z'), 'Europe/London')).toMatchObject({
      date: '2026-12-01',
      time: '12:00',
    });
    expect(wallClock(Date.parse('2026-07-01T23:30:00Z'), 'Asia/Tokyo')).toMatchObject({
      date: '2026-07-02',
      time: '08:30',
    });
  });

  it('finds the instant a zone shows a wall-clock time, either side of a DST change', () => {
    expect(instantOf('2026-07-01', '13:00', 'Europe/London').toISOString()).toBe(
      '2026-07-01T12:00:00.000Z',
    );
    expect(instantOf('2026-12-01', '12:00', 'Europe/London').toISOString()).toBe(
      '2026-12-01T12:00:00.000Z',
    );
    // Clocks go forward at 01:00 UTC on 2026-03-29: 02:30 local is 01:30 UTC.
    expect(instantOf('2026-03-29', '02:30', 'Europe/London').toISOString()).toBe(
      '2026-03-29T01:30:00.000Z',
    );
    expect(instantOf('2026-10-10', '00:00', 'UTC').toISOString()).toBe('2026-10-10T00:00:00.000Z');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  });
});

describe('mapGoogleEvent', () => {
  it('maps a timed event into the caller zone with a Google-prefixed id', () => {
    const [event] = mapGoogleEvent(
      {
        id: 'evt1',
        summary: '  Standup ',
        description: 'Daily',
        location: 'Room 1',
        htmlLink: 'https://www.google.com/calendar/event?eid=x',
        recurringEventId: 'series',
        start: { dateTime: '2026-10-10T09:00:00+01:00' },
        end: { dateTime: '2026-10-10T09:45:00+01:00' },
      },
      WORK,
      'Europe/London',
      null,
    );
    expect(event).toMatchObject({
      id: 'google:work@group.calendar.google.com:evt1',
      seriesId: 'google:work@group.calendar.google.com:evt1',
      title: 'Standup',
      description: 'Daily',
      location: 'Room 1',
      date: '2026-10-10',
      start: '09:00',
      duration: 45,
      calendar: 'google:work@group.calendar.google.com',
      allDay: false,
      tone: null,
      recurrenceRule: null,
      source: 'google',
      googleCalendarId: WORK.id,
      googleEventId: 'evt1',
      recurring: true,
      readOnly: false,
      htmlLink: 'https://www.google.com/calendar/event?eid=x',
    });
    expectContract('calendarEvents.list', { events: [event], truncated: false });
  });

  it('expands a multi-day all-day event into one row per day inside the range', () => {
    const rows = mapGoogleEvent(
      {
        id: 'trip',
        summary: 'Offsite',
        start: { date: '2026-10-09' },
        end: { date: '2026-10-13' },
      },
      PRIMARY,
      'UTC',
      { from: '2026-10-10', to: '2026-10-11' },
    );
    expect(rows.map((row) => [row.id, row.date])).toEqual([
      ['google:person@example.com:trip@2026-10-10', '2026-10-10'],
      ['google:person@example.com:trip@2026-10-11', '2026-10-11'],
    ]);
    expect(rows[0]).toMatchObject({
      seriesId: 'google:person@example.com:trip',
      seriesDate: '2026-10-09',
      start: '00:00',
      duration: 1440,
      allDay: true,
    });
    expectContract('calendarEvents.list', { events: rows, truncated: false });
    const [single] = mapGoogleEvent(
      { id: 'day', summary: 'Holiday', start: { date: '2026-10-10' }, end: { date: '2026-10-11' } },
      PRIMARY,
      'UTC',
      null,
    );
    expect(single.id).toBe('google:person@example.com:day');
  });

  it('skips cancelled instances and defaults a missing title and end', () => {
    expect(mapGoogleEvent({ id: 'x', status: 'cancelled' }, WORK, 'UTC', null)).toEqual([]);
    expect(mapGoogleEvent(null, WORK, 'UTC', null)).toEqual([]);
    const [event] = mapGoogleEvent(
      { id: 'notitle', start: { dateTime: '2026-10-10T10:00:00Z' } },
      SHARED,
      'UTC',
      null,
    );
    expect(event).toMatchObject({ title: '(No title)', duration: 30, readOnly: true });
  });
});

describe('listGoogleEvents', () => {
  const range = { from: '2026-10-01', to: '2026-10-31' };

  it('is silent when not configured, not connected, or nothing is selected', async () => {
    expect(await listGoogleEvents(createMockSql(), USER_ID, range, 'UTC', {})).toEqual({
      events: [],
      error: null,
      truncated: false,
    });
    expect(await listGoogleEvents(createMockSql([[]]), USER_ID, range, 'UTC', env)).toEqual({
      events: [],
      error: null,
      truncated: false,
    });
    const none = await connectionRow({ selectedCalendars: [] });
    expect(await listGoogleEvents(createMockSql([[none]]), USER_ID, range, 'UTC', env)).toEqual({
      events: [],
      error: null,
      truncated: false,
    });
  });

  it('fetches each selected calendar in the window, in the caller zone, and merges them', async () => {
    const fetchImpl = googleFetch({
      [`GET /calendars/${encodeURIComponent(PRIMARY.id)}/events`]: (url) => {
        expect(url.searchParams.get('singleEvents')).toBe('true');
        expect(url.searchParams.get('orderBy')).toBe('startTime');
        expect(url.searchParams.get('timeZone')).toBe('Europe/London');
        expect(url.searchParams.get('timeMin')).toBe('2026-09-30T23:00:00.000Z');
        // Clocks went back on 2026-10-25, so the exclusive end is midnight GMT.
        expect(url.searchParams.get('timeMax')).toBe('2026-11-01T00:00:00.000Z');
        return jsonResponse({
          items: [
            {
              id: 'p1',
              summary: 'Dentist',
              start: { dateTime: '2026-10-05T14:00:00+01:00' },
              end: { dateTime: '2026-10-05T15:00:00+01:00' },
            },
          ],
        });
      },
      [`GET /calendars/${encodeURIComponent(WORK.id)}/events`]: () =>
        jsonResponse({
          items: [
            {
              id: 'w1',
              summary: 'Planning',
              start: { dateTime: '2026-10-05T09:00:00+01:00' },
              end: { dateTime: '2026-10-05T10:30:00+01:00' },
            },
          ],
        }),
    });

    const result = await listGoogleEvents(
      createMockSql([[await connectionRow()]]),
      USER_ID,
      range,
      'Europe/London',
      env,
      { fetchImpl },
    );

    expect(result.error).toBeNull();
    expect(result.events.map((event) => [event.title, event.start, event.duration])).toEqual([
      ['Dentist', '14:00', 60],
      ['Planning', '09:00', 90],
    ]);
    expect(fetchImpl.mock.calls[0][1].headers.Authorization).toBe('Bearer access-1');
  });

  it('follows pagination and narrows to one calendar when asked', async () => {
    let page = 0;
    const fetchImpl = googleFetch({
      [`GET /calendars/${encodeURIComponent(WORK.id)}/events`]: (url) => {
        page += 1;
        if (page === 1) {
          expect(url.searchParams.get('pageToken')).toBeNull();
          return jsonResponse({
            items: [
              {
                id: 'a',
                summary: 'A',
                start: { dateTime: '2026-10-05T09:00:00Z' },
                end: { dateTime: '2026-10-05T10:00:00Z' },
              },
            ],
            nextPageToken: 'page-2',
          });
        }
        expect(url.searchParams.get('pageToken')).toBe('page-2');
        return jsonResponse({
          items: [
            {
              id: 'b',
              summary: 'B',
              start: { dateTime: '2026-10-06T09:00:00Z' },
              end: { dateTime: '2026-10-06T10:00:00Z' },
            },
          ],
        });
      },
    });

    const result = await listGoogleEvents(
      createMockSql([[await connectionRow()]]),
      USER_ID,
      range,
      'UTC',
      env,
      { fetchImpl, calendar: `google:${WORK.id}` },
    );
    expect(result.events.map((event) => event.title)).toEqual(['A', 'B']);
    expect(result.truncated).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    expect(
      await listGoogleEvents(createMockSql([[await connectionRow()]]), USER_ID, range, 'UTC', env, {
        fetchImpl,
        calendar: 'google:someone-else@example.com',
      }),
    ).toEqual({ events: [], error: null, truncated: false });
  });

  it('keeps the other calendars when one fails, and reports a lapsed grant, without throwing', async () => {
    const failing = googleFetch({
      [`GET /calendars/${encodeURIComponent(PRIMARY.id)}/events`]: () =>
        jsonResponse({ error: { message: 'Not Found' } }, 404),
      [`GET /calendars/${encodeURIComponent(WORK.id)}/events`]: () =>
        jsonResponse({
          items: [
            {
              id: 'w1',
              summary: 'Planning',
              start: { dateTime: '2026-10-05T09:00:00Z' },
              end: { dateTime: '2026-10-05T10:00:00Z' },
            },
          ],
        }),
    });
    const outage = await listGoogleEvents(
      createMockSql([[await connectionRow()]]),
      USER_ID,
      range,
      'UTC',
      env,
      { fetchImpl: failing },
    );
    expect(outage.events.map((event) => event.title)).toEqual(['Planning']);
    expect(outage.error).toBe('Events from the Google calendar "Personal" could not be loaded.');
    expect(outage.truncated).toBe(false);

    const alone = await listGoogleEvents(
      createMockSql([[await connectionRow({ selectedCalendars: [PRIMARY] })]]),
      USER_ID,
      range,
      'UTC',
      env,
      { fetchImpl: failing },
    );
    expect(alone).toEqual({
      events: [],
      error: 'Google Calendar events could not be loaded.',
      truncated: false,
    });

    const needsReauth = await connectionRow({ needsReauth: true });
    const lapsed = await listGoogleEvents(
      createMockSql([[needsReauth]]),
      USER_ID,
      range,
      'UTC',
      env,
    );
    expect(lapsed.error).toContain('reconnected');
  });

  it('refreshes once on a 401 and retries with the new token', async () => {
    let attempts = 0;
    const fetchImpl = vi.fn(async (/** @type {any} */ input, /** @type {any} */ init = {}) => {
      const url = new URL(input);
      if (url.hostname === 'oauth2.googleapis.com') {
        return jsonResponse({ access_token: 'access-2', expires_in: 3600 });
      }
      attempts += 1;
      if (attempts === 1) {
        expect(init.headers.Authorization).toBe('Bearer access-1');
        return jsonResponse({ error: { message: 'Invalid Credentials' } }, 401);
      }
      expect(init.headers.Authorization).toBe('Bearer access-2');
      return jsonResponse({ items: [] });
    });
    const sql = createMockSql([[await connectionRow({ selectedCalendars: [WORK] })], []]);
    const result = await listGoogleEvents(sql, USER_ID, range, 'UTC', env, { fetchImpl });
    expect(result).toEqual({ events: [], error: null, truncated: false });
    expect(attempts).toBe(2);
    expect(sql.calls[1].text).toContain('SET access_token_encrypted =');
  });

  const expiredRow = () =>
    connectionRow({ accessTokenExpiresAt: new Date(Date.now() - 1000).toISOString() });

  it('refreshes an expired token once for all the selected calendars', async () => {
    let refreshes = 0;
    const fetchImpl = vi.fn(async (/** @type {any} */ input, /** @type {any} */ init = {}) => {
      if (new URL(input).hostname === 'oauth2.googleapis.com') {
        refreshes += 1;
        return jsonResponse({ access_token: 'access-2', expires_in: 3600 });
      }
      expect(init.headers.Authorization).toBe('Bearer access-2');
      return jsonResponse({ items: [] });
    });
    const sql = createMockSql([[await expiredRow()], []]);
    const result = await listGoogleEvents(sql, USER_ID, range, 'UTC', env, { fetchImpl });
    expect(result).toEqual({ events: [], error: null, truncated: false });
    expect(refreshes).toBe(1);
    // The refresh, then one events request for each of the two calendars.
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(sql.calls).toHaveLength(2);
    expect(sql.calls[1].text).toContain('SET access_token_encrypted =');
  });

  it('reports a revoked grant after one refresh attempt, without asking for events', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ error: 'invalid_grant' }, 400));
    const sql = createMockSql([[await expiredRow()], []]);
    const result = await listGoogleEvents(sql, USER_ID, range, 'UTC', env, { fetchImpl });
    expect(result.events).toEqual([]);
    expect(result.error).toContain('reconnected');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(sql.calls[1].text).toContain('needs_reauth = true');
  });

  it('leaves any other refresh failure for each calendar to report', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ error: 'server_error' }, 500));
    const result = await listGoogleEvents(
      createMockSql([[await expiredRow()]]),
      USER_ID,
      range,
      'UTC',
      env,
      { fetchImpl },
    );
    expect(result).toEqual({
      events: [],
      error: 'Events from the Google calendar "Personal" could not be loaded.',
      truncated: false,
    });
  });
});

describe('listGoogleEvents truncation', () => {
  it('flags a window cut short by the page cap', async () => {
    const fetchImpl = googleFetch({
      [`GET /calendars/${encodeURIComponent(WORK.id)}/events`]: () =>
        jsonResponse({ items: [], nextPageToken: 'more' }),
    });
    const result = await listGoogleEvents(
      createMockSql([[await connectionRow({ selectedCalendars: [WORK] })]]),
      USER_ID,
      { from: '2026-10-01', to: '2026-10-31' },
      'UTC',
      env,
      { fetchImpl },
    );
    expect(result.truncated).toBe(true);
    expect(result.error).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });
});

describe('googleCalendarEntries', () => {
  it('shapes the selected calendars like /calendars rows', async () => {
    expect(googleCalendarEntries(null)).toEqual([]);
    const connection = /** @type {any} */ (await connectionRow({ selectedCalendars: [SHARED] }));
    expect(googleCalendarEntries(connection)).toEqual([
      {
        id: `google:${SHARED.id}`,
        name: 'Team',
        color: '#f6bf26',
        source: 'google',
        googleCalendarId: SHARED.id,
        readOnly: true,
      },
    ]);
  });

  it('shows the colour chosen in Cookie over the one from Google', async () => {
    const connection = /** @type {any} */ (
      await connectionRow({ selectedCalendars: [{ ...WORK, customColor: '#d15c4e' }, PRIMARY] })
    );
    expect(googleCalendarEntries(connection).map((calendar) => calendar.color)).toEqual([
      '#d15c4e',
      '#9fe1e7',
    ]);
  });
});

const FIELDS = {
  title: 'Lunch',
  description: null,
  location: 'Cafe',
  date: '2026-10-10',
  start: '12:30',
  duration: 60,
  calendar: `google:${WORK.id}`,
  recurrenceRule: null,
};

describe('createGoogleEvent', () => {
  it('inserts a timed event with wall-clock times in the caller zone', async () => {
    const fetchImpl = googleFetch({
      [`POST /calendars/${encodeURIComponent(WORK.id)}/events`]: async (_url, init) => {
        const body = JSON.parse(String(init.body));
        expect(body).toEqual({
          summary: 'Lunch',
          location: 'Cafe',
          start: { dateTime: '2026-10-10T12:30:00', timeZone: 'Europe/London' },
          end: { dateTime: '2026-10-10T13:30:00', timeZone: 'Europe/London' },
        });
        return jsonResponse(
          {
            id: 'new1',
            summary: 'Lunch',
            location: 'Cafe',
            start: { dateTime: '2026-10-10T12:30:00+01:00' },
            end: { dateTime: '2026-10-10T13:30:00+01:00' },
          },
          200,
        );
      },
    });
    const response = await createGoogleEvent(
      createMockSql([[await connectionRow()]]),
      USER_ID,
      FIELDS,
      'Europe/London',
      env,
      { fetchImpl },
    );
    expect(response.status).toBe(201);
    const { event } = await response.json();
    expect(event).toMatchObject({
      id: `google:${WORK.id}:new1`,
      date: '2026-10-10',
      start: '12:30',
      duration: 60,
    });
  });

  it('inserts an all-day event as Google date values', async () => {
    const fetchImpl = googleFetch({
      [`POST /calendars/${encodeURIComponent(WORK.id)}/events`]: async (_url, init) => {
        const body = JSON.parse(String(init.body));
        expect(body).toEqual({
          summary: 'Holiday',
          start: { date: '2026-10-10' },
          end: { date: '2026-10-11' },
        });
        return jsonResponse(
          {
            id: 'day1',
            summary: 'Holiday',
            start: { date: '2026-10-10' },
            end: { date: '2026-10-11' },
          },
          200,
        );
      },
    });
    const response = await createGoogleEvent(
      createMockSql([[await connectionRow()]]),
      USER_ID,
      {
        ...FIELDS,
        title: 'Holiday',
        location: null,
        start: '00:00',
        duration: 1440,
        allDay: true,
      },
      'Europe/London',
      env,
      { fetchImpl },
    );
    expect(response.status).toBe(201);
    const { event } = await response.json();
    expect(event).toMatchObject({
      id: `google:${WORK.id}:day1`,
      date: '2026-10-10',
      start: '00:00',
      duration: 1440,
      allDay: true,
    });
  });

  it('refuses repeats, unselected calendars, read-only calendars and an unconfigured deployment', async () => {
    const repeating = await createGoogleEvent(
      createMockSql(),
      USER_ID,
      { ...FIELDS, recurrenceRule: 'WEEKLY' },
      'UTC',
      env,
    );
    expect(repeating.status).toBe(400);

    const unselected = await createGoogleEvent(
      createMockSql([[await connectionRow()]]),
      USER_ID,
      { ...FIELDS, calendar: 'google:other@example.com' },
      'UTC',
      env,
    );
    expect(unselected.status).toBe(404);

    const readOnly = await createGoogleEvent(
      createMockSql([[await connectionRow({ selectedCalendars: [SHARED] })]]),
      USER_ID,
      { ...FIELDS, calendar: `google:${SHARED.id}` },
      'UTC',
      env,
    );
    expect(readOnly.status).toBe(403);
    expect((await readOnly.json()).error).toContain('read-only');

    const unconfigured = await createGoogleEvent(createMockSql(), USER_ID, FIELDS, 'UTC', {});
    expect(unconfigured.status).toBe(503);
  });

  it('maps Google refusals and failures to 403 / 502', async () => {
    const forbidden = await createGoogleEvent(
      createMockSql([[await connectionRow()]]),
      USER_ID,
      FIELDS,
      'UTC',
      env,
      {
        fetchImpl: googleFetch({
          [`POST /calendars/${encodeURIComponent(WORK.id)}/events`]: () =>
            jsonResponse({ error: { message: 'Forbidden' } }, 403),
        }),
      },
    );
    expect(forbidden.status).toBe(403);
    expect((await forbidden.json()).error).toContain('Forbidden');

    const broken = await createGoogleEvent(
      createMockSql([[await connectionRow()]]),
      USER_ID,
      FIELDS,
      'UTC',
      env,
      {
        fetchImpl: googleFetch({
          [`POST /calendars/${encodeURIComponent(WORK.id)}/events`]: () => jsonResponse(null, 500),
        }),
      },
    );
    expect(broken.status).toBe(502);
  });
});

describe('updateGoogleEvent', () => {
  const ID = `google:${WORK.id}:evt1`;
  const existing = {
    id: 'evt1',
    summary: 'Old',
    description: 'keep me? no',
    attendees: [{ email: 'a@example.com' }],
    start: { dateTime: '2026-10-09T09:00:00+01:00' },
    end: { dateTime: '2026-10-09T09:30:00+01:00' },
  };

  it('fetches the event and puts it back with the new fields, keeping what Cookie does not edit', async () => {
    const fetchImpl = googleFetch({
      [`GET /calendars/${encodeURIComponent(WORK.id)}/events/evt1`]: () => jsonResponse(existing),
      [`PUT /calendars/${encodeURIComponent(WORK.id)}/events/evt1`]: (_url, init) => {
        const body = JSON.parse(String(init.body));
        expect(body.attendees).toEqual([{ email: 'a@example.com' }]);
        expect(body.summary).toBe('Lunch');
        expect(body.description).toBeUndefined();
        expect(body.start).toEqual({ dateTime: '2026-10-10T12:30:00', timeZone: 'UTC' });
        expect(body.end).toEqual({ dateTime: '2026-10-10T13:30:00', timeZone: 'UTC' });
        return jsonResponse({
          ...existing,
          summary: 'Lunch',
          start: { dateTime: '2026-10-10T12:30:00Z' },
          end: { dateTime: '2026-10-10T13:30:00Z' },
        });
      },
    });
    const response = await updateGoogleEvent(
      createMockSql([[await connectionRow()]]),
      USER_ID,
      ID,
      FIELDS,
      'UTC',
      env,
      { fetchImpl },
    );
    expect(response.status).toBe(200);
    expect((await response.json()).event).toMatchObject({ id: ID, title: 'Lunch', start: '12:30' });
  });

  it('keeps an all-day event all-day (and its span) when the dialog sends a whole-day slot', async () => {
    const fetchImpl = googleFetch({
      [`GET /calendars/${encodeURIComponent(WORK.id)}/events/evt1`]: () =>
        jsonResponse({
          id: 'evt1',
          summary: 'Offsite',
          start: { date: '2026-10-09' },
          end: { date: '2026-10-12' },
        }),
      [`PUT /calendars/${encodeURIComponent(WORK.id)}/events/evt1`]: (_url, init) => {
        const body = JSON.parse(String(init.body));
        expect(body.start).toEqual({ date: '2026-10-10' });
        expect(body.end).toEqual({ date: '2026-10-13' });
        return jsonResponse({ ...body, id: 'evt1' });
      },
    });
    const response = await updateGoogleEvent(
      createMockSql([[await connectionRow()]]),
      USER_ID,
      ID,
      { ...FIELDS, title: 'Offsite', start: '00:00', duration: 1439 },
      'UTC',
      env,
      { fetchImpl },
    );
    expect(response.status).toBe(200);
    expect((await response.json()).event).toMatchObject({ allDay: true, date: '2026-10-10' });
  });

  it('converts a timed event to all-day when the dialog sends a whole-day slot', async () => {
    const fetchImpl = googleFetch({
      [`GET /calendars/${encodeURIComponent(WORK.id)}/events/evt1`]: () => jsonResponse(existing),
      [`PUT /calendars/${encodeURIComponent(WORK.id)}/events/evt1`]: (_url, init) => {
        const body = JSON.parse(String(init.body));
        expect(body.start).toEqual({ date: '2026-10-10' });
        expect(body.end).toEqual({ date: '2026-10-11' });
        expect(body.start.dateTime).toBeUndefined();
        expect(body.end.dateTime).toBeUndefined();
        return jsonResponse({
          id: 'evt1',
          summary: 'Holiday',
          start: { date: '2026-10-10' },
          end: { date: '2026-10-11' },
        });
      },
    });
    const response = await updateGoogleEvent(
      createMockSql([[await connectionRow()]]),
      USER_ID,
      ID,
      { ...FIELDS, title: 'Holiday', start: '00:00', duration: 1440, allDay: true },
      'UTC',
      env,
      { fetchImpl },
    );
    expect(response.status).toBe(200);
    expect((await response.json()).event).toMatchObject({ allDay: true, date: '2026-10-10' });
  });

  it('updates and deletes a later-day all-day row through the Google event id', async () => {
    const laterDayId = `${ID}@2026-10-11`;
    const fetchImpl = googleFetch({
      [`GET /calendars/${encodeURIComponent(WORK.id)}/events/evt1`]: () =>
        jsonResponse({
          id: 'evt1',
          summary: 'Offsite',
          start: { date: '2026-10-09' },
          end: { date: '2026-10-12' },
        }),
      [`PUT /calendars/${encodeURIComponent(WORK.id)}/events/evt1`]: (_url, init) => {
        const body = JSON.parse(String(init.body));
        expect(body.summary).toBe('Offsite renamed');
        expect(body.start).toEqual({ date: '2026-10-09' });
        expect(body.end).toEqual({ date: '2026-10-12' });
        return jsonResponse({ ...body, id: 'evt1' });
      },
      [`DELETE /calendars/${encodeURIComponent(WORK.id)}/events/evt1`]: () =>
        new Response(null, { status: 204 }),
    });
    const updated = await updateGoogleEvent(
      createMockSql([[await connectionRow()]]),
      USER_ID,
      laterDayId,
      {
        ...FIELDS,
        title: 'Offsite renamed',
        date: '2026-10-09',
        start: '00:00',
        duration: 1440,
        allDay: true,
      },
      'UTC',
      env,
      { fetchImpl },
    );
    expect(updated.status).toBe(200);
    expect((await updated.json()).event).toMatchObject({
      id: ID,
      title: 'Offsite renamed',
      allDay: true,
    });

    const deleted = await deleteGoogleEvent(
      createMockSql([[await connectionRow()]]),
      USER_ID,
      laterDayId,
      env,
      { fetchImpl },
    );
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ ok: true });
  });

  it('saves the fields first, then moves the event when the target calendar changed', async () => {
    const calls = [];
    const fetchImpl = googleFetch({
      [`GET /calendars/${encodeURIComponent(WORK.id)}/events/evt1`]: () => {
        calls.push('get');
        return jsonResponse(existing);
      },
      [`PUT /calendars/${encodeURIComponent(WORK.id)}/events/evt1`]: () => {
        calls.push('put');
        return jsonResponse({ ...existing, summary: 'Lunch' });
      },
      [`POST /calendars/${encodeURIComponent(WORK.id)}/events/evt1/move`]: (url) => {
        calls.push('move');
        expect(url.searchParams.get('destination')).toBe(PRIMARY.id);
        return jsonResponse({ ...existing, summary: 'Lunch', id: 'evt1' });
      },
    });
    const response = await updateGoogleEvent(
      createMockSql([[await connectionRow()]]),
      USER_ID,
      ID,
      { ...FIELDS, calendar: `google:${PRIMARY.id}` },
      'UTC',
      env,
      { fetchImpl },
    );
    expect(response.status).toBe(200);
    expect(calls).toEqual(['get', 'put', 'move']);
    expect((await response.json()).event.calendar).toBe(`google:${PRIMARY.id}`);
  });

  it('rejects a move to a stored calendar, a repeat change, and a vanished event', async () => {
    const toLocal = await updateGoogleEvent(
      createMockSql(),
      USER_ID,
      ID,
      { ...FIELDS, calendar: '11111111-1111-1111-1111-111111111111' },
      'UTC',
      env,
    );
    expect(toLocal.status).toBe(400);
    const repeat = await updateGoogleEvent(
      createMockSql(),
      USER_ID,
      ID,
      { ...FIELDS, recurrenceRule: 'DAILY' },
      'UTC',
      env,
    );
    expect(repeat.status).toBe(400);
    const malformed = await updateGoogleEvent(
      createMockSql(),
      USER_ID,
      'google:nope',
      FIELDS,
      'UTC',
      env,
    );
    expect(malformed.status).toBe(404);

    const gone = await updateGoogleEvent(
      createMockSql([[await connectionRow()]]),
      USER_ID,
      ID,
      FIELDS,
      'UTC',
      env,
      {
        fetchImpl: googleFetch({
          [`GET /calendars/${encodeURIComponent(WORK.id)}/events/evt1`]: () =>
            jsonResponse({ error: { message: 'Not Found' } }, 404),
        }),
      },
    );
    expect(gone.status).toBe(404);
  });
});

describe('deleteGoogleEvent', () => {
  const ID = `google:${WORK.id}:evt1`;

  it('deletes through Google and treats an already-deleted event as done', async () => {
    const deleted = await deleteGoogleEvent(
      createMockSql([[await connectionRow()]]),
      USER_ID,
      ID,
      env,
      {
        fetchImpl: googleFetch({
          [`DELETE /calendars/${encodeURIComponent(WORK.id)}/events/evt1`]: () =>
            new Response(null, { status: 204 }),
        }),
      },
    );
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ ok: true });

    const gone = await deleteGoogleEvent(
      createMockSql([[await connectionRow()]]),
      USER_ID,
      ID,
      env,
      {
        fetchImpl: googleFetch({
          [`DELETE /calendars/${encodeURIComponent(WORK.id)}/events/evt1`]: () =>
            jsonResponse({ error: { message: 'Resource has been deleted' } }, 410),
        }),
      },
    );
    expect(await gone.json()).toEqual({ ok: true });
  });

  it('refuses read-only calendars and malformed ids', async () => {
    const readOnly = await deleteGoogleEvent(
      createMockSql([[await connectionRow({ selectedCalendars: [SHARED] })]]),
      USER_ID,
      `google:${SHARED.id}:evt1`,
      env,
    );
    expect(readOnly.status).toBe(403);
    expect((await deleteGoogleEvent(createMockSql(), USER_ID, 'google:x', env)).status).toBe(404);
  });
});

describe('GOOGLE_API_URL', () => {
  it('points at the v3 REST API', () => {
    expect(GOOGLE_API_URL).toBe('https://www.googleapis.com/calendar/v3');
  });
});
