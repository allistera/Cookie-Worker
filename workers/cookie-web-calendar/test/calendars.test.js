import { expectContractResponse } from '../../../shared/test/contracts.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Ported from Cookie-Web's api/__tests__/calendars.test.js — the same scripted
// query sequences and expectations, calling the Response-style handlers the
// (req, res) handler became.
import {
  createCalendar,
  DEFAULT_WORKING_HOURS,
  deleteCalendar,
  fetchCalendars,
  listCalendars,
  refreshSubscriptions,
  updateCalendar,
  setDefaultCalendar,
  setWorkingHours,
  syncCalendar,
} from '../src/calendars.js';

// Each tagged-template query resolves to the next queued result, so a test
// can script the sequence of reads/writes the handler issues in order.
// sql.begin(fn) runs fn against the same queue-consuming function, since
// none of these tests need real transactional isolation.
/** @type {any[]} */
let sqlQueue = [];
/** @type {{text: string, values: unknown[]}[]} */
const queriesRun = [];
function makeSql() {
  /** @type {any} */
  const run = (/** @type {TemplateStringsArray} */ strings, /** @type {any[]} */ ...values) => {
    queriesRun.push({ text: strings.join('?'), values });
    return Promise.resolve(sqlQueue.shift() ?? []);
  };
  run.begin = async (/** @type {(sql: any) => unknown} */ fn) => fn(run);
  run.json = (/** @type {unknown} */ value) => value;
  return run;
}

const USER_ID = '99999999-9999-9999-9999-999999999999';
const CALENDAR_ID = '11111111-1111-1111-1111-111111111111';
// createCalendar's sync seam is irrelevant to these cases; it must never run.
const neverSync = vi.fn(async () => ({ ok: true, count: 0 }));
const env = /** @type {import('../src/sentry.js').CalendarEnv} */ ({});

beforeEach(() => {
  sqlQueue = [];
  queriesRun.length = 0;
  neverSync.mockClear();
});

describe('fetchCalendars', () => {
  it('reads the calendars table scoped to the user, oldest first', () => {
    let query = '';
    /** @type {unknown[]} */
    const values = [];
    /** @type {any} */
    const sql = (/** @type {TemplateStringsArray} */ strings, /** @type {any[]} */ ...vals) => {
      query = strings.join('?');
      values.push(...vals);
      return [];
    };

    fetchCalendars(sql, USER_ID);

    expect(query).toContain('FROM calendars c');
    expect(query).toContain('WHERE c.user_id =');
    expect(query).toContain('ORDER BY c.created_at, c.id');
    expect(values).toEqual([USER_ID]);
  });
});

describe('GET calendar management', () => {
  it('returns existing calendars without seeding', async () => {
    sqlQueue = [[{ id: CALENDAR_ID, name: 'Work', color: '#4f7c6b' }]];
    const response = await listCalendars(makeSql(), USER_ID);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      calendars: [{ id: CALENDAR_ID, name: 'Work', color: '#4f7c6b' }],
      defaultCalendarId: null,
      workingHours: DEFAULT_WORKING_HOURS,
    });
  });

  it('reads the calendars, saved default, and working hours in one statement', async () => {
    const work = { id: CALENDAR_ID, name: 'Work', color: '#4f7c6b' };
    const workingHours = { days: [1, 2, 3, 4], start: '08:30', end: '16:30' };
    sqlQueue = [[{ ...work, defaultCalendarId: CALENDAR_ID, workingHours }]];
    const response = await listCalendars(makeSql(), USER_ID);

    // The saved prefs ride on each row and are not part of a calendar.
    expect(await response.json()).toEqual({
      calendars: [work],
      defaultCalendarId: CALENDAR_ID,
      workingHours,
    });
    expect(queriesRun).toHaveLength(1);
    expect(queriesRun[0].text).toContain("u.prefs ->> 'defaultCalendarId'");
    expect(queriesRun[0].text).toContain("u.prefs -> 'workingHours'");
    expect(queriesRun[0].text).toContain('LEFT JOIN calendars c ON c.user_id = u.id');
    expect(queriesRun[0].values).toEqual([USER_ID]);
  });

  it('drops a default that no longer names a writable calendar', async () => {
    const subscribed = {
      id: CALENDAR_ID,
      name: 'Holidays',
      color: '#d15c4e',
      subscriptionUrl: 'https://example.com/holidays.ics',
    };
    sqlQueue = [[{ ...subscribed, defaultCalendarId: CALENDAR_ID }]];
    const response = await listCalendars(makeSql(), USER_ID);

    expect((await response.json()).defaultCalendarId).toBeNull();
  });

  it('refreshes stale subscribed feeds after the response, stalest first', async () => {
    const now = Date.parse('2026-11-26T12:00:00Z');
    const feed = (/** @type {string} */ id, /** @type {string | null} */ syncedAt) => ({
      id,
      name: id,
      color: '#d15c4e',
      subscriptionUrl: `https://calendar.google.com/calendar/ical/${id}/public/basic.ics`,
      subscriptionSyncedAt: syncedAt ? new Date(syncedAt) : null,
      subscriptionError: null,
      defaultCalendarId: null,
    });
    sqlQueue = [
      [
        feed('fresh', '2026-11-26T06:00:00Z'),
        feed('old', '2026-11-25T20:00:00Z'),
        feed('never', null),
        feed('older', '2026-11-25T08:00:00Z'),
        { id: CALENDAR_ID, name: 'Work', color: '#4f7c6b', defaultCalendarId: null },
      ],
    ];
    /** @type {((sql: any) => Promise<void>)[]} */
    const deferred = [];
    const sync = vi.fn(async () => ({ ok: true, count: 1 }));

    const response = await listCalendars(makeSql(), USER_ID, env, {
      defer: (task) => deferred.push(task),
      now: () => now,
      sync,
      timeZone: 'Europe/London',
    });

    // The response does not wait for any feed.
    expect(response.status).toBe(200);
    expect(sync).not.toHaveBeenCalled();
    expect(deferred).toHaveLength(1);

    sqlQueue = [[{ allowed: true }]];
    await deferred[0](makeSql());
    expect(queriesRun.at(-2)?.values).toContain('calendar-sync');
    expect(queriesRun.at(-1)?.values).toContainEqual(['never', 'older']);
    // At most two per request: the never-synced feed, then the oldest.
    expect(sync.mock.calls.map((call) => /** @type {any[]} */ (call)[1])).toEqual([
      'never',
      'older',
    ]);
    expect(sync.mock.calls.map((call) => /** @type {any[]} */ (call)[5])).toEqual([
      'Europe/London',
      'Europe/London',
    ]);
  });

  // The connector lists calendars without one: a refresh then would put every
  // UTC time back on the UTC clock.
  it.each([undefined, null, 'Not/AZone'])(
    'leaves stale feeds alone when the time zone is %s',
    async (timeZone) => {
      sqlQueue = [
        [
          {
            id: CALENDAR_ID,
            name: 'Holidays',
            color: '#d15c4e',
            subscriptionUrl: 'https://calendar.google.com/calendar/ical/x/public/basic.ics',
            subscriptionSyncedAt: null,
            defaultCalendarId: null,
          },
        ],
      ];
      const defer = vi.fn();
      await listCalendars(makeSql(), USER_ID, env, { defer, timeZone });
      expect(defer).not.toHaveBeenCalled();
    },
  );

  it('leaves fresh feeds and feeds without a background seam alone', async () => {
    const feed = {
      id: CALENDAR_ID,
      name: 'Holidays',
      color: '#d15c4e',
      subscriptionUrl: 'https://calendar.google.com/calendar/ical/x/public/basic.ics',
      subscriptionSyncedAt: new Date('2026-11-26T06:00:00Z'),
      defaultCalendarId: null,
    };
    sqlQueue = [[feed]];
    const defer = vi.fn();
    await listCalendars(makeSql(), USER_ID, env, {
      defer,
      now: () => Date.parse('2026-11-26T12:00:00Z'),
    });
    expect(defer).not.toHaveBeenCalled();
  });

  it('skips the background refresh when the sync quota is used up', async () => {
    sqlQueue = [[{ allowed: false }]];
    const sync = vi.fn();
    await refreshSubscriptions(
      makeSql(),
      USER_ID,
      [{ id: CALENDAR_ID, subscriptionUrl: 'https://calendar.google.com/x.ics' }],
      env,
      sync,
    );
    expect(sync).not.toHaveBeenCalled();
  });

  it('seeds five default calendars for a user with none yet', async () => {
    const defaults = [
      { id: 'id-1', name: 'Work', color: '#4f7c6b' },
      { id: 'id-2', name: 'Personal', color: '#2db985' },
      { id: 'id-3', name: 'Focus time', color: '#795da8' },
      { id: 'id-4', name: 'Birthdays', color: '#d8953b' },
      { id: 'id-5', name: 'Holidays', color: '#d15c4e' },
    ];
    sqlQueue = [
      // The user's row with no calendar joined to it.
      [{ id: null, name: null, color: null, defaultCalendarId: null }],
      [], // one atomic INSERT
      defaults, // canonical refetch
    ];
    const response = await listCalendars(makeSql(), USER_ID);

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.calendars).toHaveLength(5);
    expect(body.calendars.map((/** @type {{name: string}} */ c) => c.name)).toEqual([
      'Work',
      'Personal',
      'Focus time',
      'Birthdays',
      'Holidays',
    ]);
  });
});

describe('POST calendar management', () => {
  it('creates a calendar', async () => {
    sqlQueue = [[{ id: CALENDAR_ID, name: 'Trips', color: '#3b82f6' }]];
    const response = await createCalendar(
      makeSql(),
      USER_ID,
      { name: 'Trips', color: '#3b82f6' },
      env,
      neverSync,
    );

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({
      calendar: { id: CALENDAR_ID, name: 'Trips', color: '#3b82f6' },
    });
    expect(neverSync).not.toHaveBeenCalled();
  });

  it('stores and initially syncs a webcal subscription over HTTPS', async () => {
    sqlQueue = [[{ id: CALENDAR_ID, userId: USER_ID, name: 'Fixtures', color: '#3b82f6' }]];
    const sync = vi.fn(async () => ({ ok: true, count: 2 }));
    const response = await createCalendar(
      makeSql(),
      USER_ID,
      {
        name: 'Fixtures',
        color: '#3b82f6',
        subscriptionUrl: 'webcal://p176-caldav.icloud.com/published/2/example?team=1',
      },
      env,
      sync,
    );
    expect(response.status).toBe(201);
    expect((await response.json()).calendar.subscriptionUrl).toBe(
      'https://p176-caldav.icloud.com/published/2/example?team=1',
    );
    expect(queriesRun[0].values).toContain(
      'https://p176-caldav.icloud.com/published/2/example?team=1',
    );
    expect(sync).toHaveBeenCalledWith(
      expect.anything(),
      CALENDAR_ID,
      USER_ID,
      'https://p176-caldav.icloud.com/published/2/example?team=1',
      undefined,
      null,
    );
  });

  it('rejects webcal hosts outside an explicit operator allowlist before storing or syncing', async () => {
    const response = await createCalendar(
      makeSql(),
      USER_ID,
      {
        name: 'Fixtures',
        color: '#3b82f6',
        subscriptionUrl: 'webcal://p176-caldav.icloud.com/published/2/example',
      },
      { ...env, CALENDAR_SUBSCRIPTION_ALLOWLIST: 'calendar.google.com' },
      neverSync,
    );
    expect(response.status).toBe(400);
    expect(queriesRun).toEqual([]);
    expect(neverSync).not.toHaveBeenCalled();
  });

  it('409s when the insert is skipped by the unique constraint', async () => {
    sqlQueue = [[]];
    const response = await createCalendar(
      makeSql(),
      USER_ID,
      { name: 'Work', color: '#3b82f6' },
      env,
      neverSync,
    );

    expect(response.status).toBe(409);
  });

  it('rejects a missing name or invalid color with 400', async () => {
    const first = await createCalendar(
      makeSql(),
      USER_ID,
      { name: '', color: '#3b82f6' },
      env,
      neverSync,
    );
    expect(first.status).toBe(400);

    const second = await createCalendar(
      makeSql(),
      USER_ID,
      { name: 'Trips', color: 'not-a-color' },
      env,
      neverSync,
    );
    expect(second.status).toBe(400);
  });
});

describe('PATCH calendar management', () => {
  it('renames a calendar', async () => {
    sqlQueue = [[{ id: CALENDAR_ID, name: 'Travel', color: '#3b82f6' }]];
    const response = await updateCalendar(makeSql(), USER_ID, { id: CALENDAR_ID, name: 'Travel' });

    expect(response.status).toBe(200);
    expect((await response.json()).calendar.name).toBe('Travel');
  });

  it('404s when the calendar is not the caller’s', async () => {
    sqlQueue = [[]];
    const response = await updateCalendar(makeSql(), USER_ID, { id: CALENDAR_ID, name: 'Travel' });

    expect(response.status).toBe(404);
  });

  it('409s on a duplicate-name unique violation', async () => {
    sqlQueue = [Promise.reject(Object.assign(new Error('duplicate'), { code: '23505' }))];
    const response = await updateCalendar(makeSql(), USER_ID, { id: CALENDAR_ID, name: 'Work' });

    expect(response.status).toBe(409);
  });

  it('rejects a malformed id or empty name with 400', async () => {
    const first = await updateCalendar(makeSql(), USER_ID, { id: 'not-a-uuid', name: 'Travel' });
    expect(first.status).toBe(400);

    const second = await updateCalendar(makeSql(), USER_ID, { id: CALENDAR_ID, name: '' });
    expect(second.status).toBe(400);
  });

  it('recolours a calendar without a name', async () => {
    sqlQueue = [[{ id: CALENDAR_ID, name: 'Work', color: '#e5484d' }]];
    const response = await updateCalendar(makeSql(), USER_ID, {
      id: CALENDAR_ID,
      color: '#e5484d',
    });

    expect(response.status).toBe(200);
    expect((await response.json()).calendar.color).toBe('#e5484d');
  });

  it('rejects an invalid color, or neither a name nor a color, with 400', async () => {
    const first = await updateCalendar(makeSql(), USER_ID, { id: CALENDAR_ID, color: 'red' });
    expect(first.status).toBe(400);

    const second = await updateCalendar(makeSql(), USER_ID, {
      id: CALENDAR_ID,
      name: 'Travel',
      color: '#12',
    });
    expect(second.status).toBe(400);

    const third = await updateCalendar(makeSql(), USER_ID, { id: CALENDAR_ID });
    expect(third.status).toBe(400);
  });
});

describe('PATCH default calendar', () => {
  const GOOGLE_ENV = /** @type {import('../src/sentry.js').CalendarEnv} */ ({
    GOOGLE_CLIENT_ID: 'id',
    GOOGLE_CLIENT_SECRET: 'secret',
    GOOGLE_TOKEN_ENCRYPTION_KEY: 'key',
  });
  const connectionRow = (/** @type {object[]} */ selectedCalendars) => ({
    userId: USER_ID,
    email: 'me@example.com',
    refreshTokenEncrypted: 'enc',
    selectedCalendars,
    needsReauth: false,
  });

  it('saves one of the caller’s own calendars into users.prefs in its stored form', async () => {
    sqlQueue = [[{ id: CALENDAR_ID }], []];
    const response = await setDefaultCalendar(makeSql(), USER_ID, {
      defaultCalendarId: CALENDAR_ID.toUpperCase(),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ defaultCalendarId: CALENDAR_ID });
    expect(queriesRun[0].text).toContain('subscription_url IS NULL');
    expect(queriesRun[1].text).toContain('UPDATE users');
    expect(queriesRun[1].values).toEqual([{ defaultCalendarId: CALENDAR_ID }, USER_ID]);
  });

  it('clears the choice when given null', async () => {
    const response = await setDefaultCalendar(makeSql(), USER_ID, { defaultCalendarId: null });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ defaultCalendarId: null });
    expect(queriesRun[0].text).toContain("- 'defaultCalendarId'");
  });

  it('404s for a subscription, another user’s calendar or an unknown id', async () => {
    sqlQueue = [[]];
    const response = await setDefaultCalendar(makeSql(), USER_ID, {
      defaultCalendarId: CALENDAR_ID,
    });

    expect(response.status).toBe(404);
    expect(queriesRun).toHaveLength(1);
  });

  it('rejects a malformed id with 400', async () => {
    const response = await setDefaultCalendar(makeSql(), USER_ID, {
      defaultCalendarId: 'not-a-uuid',
    });

    expect(response.status).toBe(400);
    expect(queriesRun).toHaveLength(0);
  });

  it('accepts a selected Google calendar the account can write to', async () => {
    sqlQueue = [
      [connectionRow([{ id: 'me@example.com', name: 'Me', color: '#9fe1e7', readOnly: false }])],
      [],
    ];
    const response = await setDefaultCalendar(
      makeSql(),
      USER_ID,
      { defaultCalendarId: 'google:me@example.com' },
      GOOGLE_ENV,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ defaultCalendarId: 'google:me@example.com' });
  });

  it('refuses a read-only Google calendar, and any Google id when Google is off', async () => {
    sqlQueue = [
      [connectionRow([{ id: 'team@example.com', name: 'Team', color: '#f6bf26', readOnly: true }])],
    ];
    const readOnly = await setDefaultCalendar(
      makeSql(),
      USER_ID,
      { defaultCalendarId: 'google:team@example.com' },
      GOOGLE_ENV,
    );
    expect(readOnly.status).toBe(404);

    queriesRun.length = 0;
    const unconfigured = await setDefaultCalendar(
      makeSql(),
      USER_ID,
      { defaultCalendarId: 'google:me@example.com' },
      env,
    );
    expect(unconfigured.status).toBe(404);
    expect(queriesRun).toHaveLength(0);
  });
});

describe('PATCH working hours', () => {
  it('saves deduplicated, sorted working days and valid hours', async () => {
    sqlQueue = [[]];
    const response = await setWorkingHours(makeSql(), USER_ID, {
      workingHours: { days: [4, 2, 1, 2], start: '08:30', end: '16:45' },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      workingHours: { days: [1, 2, 4], start: '08:30', end: '16:45' },
    });
    expect(queriesRun[0].text).toContain('UPDATE users');
    expect(queriesRun[0].values).toEqual([
      { workingHours: { days: [1, 2, 4], start: '08:30', end: '16:45' } },
      USER_ID,
    ]);
  });

  it('clears saved working hours back to defaults when null', async () => {
    sqlQueue = [[]];
    const response = await setWorkingHours(makeSql(), USER_ID, { workingHours: null });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ workingHours: DEFAULT_WORKING_HOURS });
    expect(queriesRun[0].text).toContain("- 'workingHours'");
  });

  it.each([
    { days: [], start: '09:00', end: '17:00' },
    { days: [0, 1], start: '09:00', end: '17:00' },
    { days: [1, 8], start: '09:00', end: '17:00' },
    { days: [1, 2], start: '17:00', end: '17:00' },
    { days: [1, 2], start: '18:00', end: '09:00' },
    { days: [1, 2], start: '9:00', end: '17:00' },
    { days: [1, 2], start: '09:00', end: '25:00' },
    'invalid',
  ])('rejects invalid workingHours %j with 400', async (workingHours) => {
    const response = await setWorkingHours(makeSql(), USER_ID, { workingHours });
    expect(response.status).toBe(400);
    expect(queriesRun).toHaveLength(0);
  });
});

describe('DELETE calendar management', () => {
  it('deletes a calendar with no events', async () => {
    sqlQueue = [
      [{ isSubscribed: false }], // ownership + subscription check
      [{ count: 0 }], // event count
      [], // DELETE
    ];
    const response = await deleteCalendar(makeSql(), USER_ID, { id: CALENDAR_ID });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  it('409s if the database FK catches a concurrent event create', async () => {
    sqlQueue = [
      [{ isSubscribed: false }],
      [{ count: 0 }],
      Promise.reject(Object.assign(new Error('still referenced'), { code: '23503' })),
    ];
    const response = await deleteCalendar(makeSql(), USER_ID, { id: CALENDAR_ID });

    expect(response.status).toBe(409);
    expect((await response.json()).error).toContain('events');
  });

  it('409s with the event count when the calendar still has events', async () => {
    sqlQueue = [[{ isSubscribed: false }], [{ count: 3 }]];
    const response = await deleteCalendar(makeSql(), USER_ID, { id: CALENDAR_ID });

    expect(response.status).toBe(409);
    expect((await response.json()).error).toContain('3 events');
  });

  it('404s when the calendar is not the caller’s', async () => {
    sqlQueue = [[]];
    const response = await deleteCalendar(makeSql(), USER_ID, { id: CALENDAR_ID });

    expect(response.status).toBe(404);
  });

  it('cascade-deletes a subscribed calendar even though it has events, skipping the event-count check', async () => {
    sqlQueue = [[{ isSubscribed: true }]];
    const response = await deleteCalendar(makeSql(), USER_ID, { id: CALENDAR_ID });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(queriesRun.some((q) => q.text.includes('DELETE FROM calendar_events'))).toBe(true);
    expect(queriesRun.some((q) => q.text.includes('DELETE FROM calendars'))).toBe(true);
    expect(queriesRun.some((q) => q.text.includes('count(*)'))).toBe(false);
  });

  it('rejects a malformed id with 400', async () => {
    const response = await deleteCalendar(makeSql(), USER_ID, { id: 'not-a-uuid' });

    expect(response.status).toBe(400);
  });
});

describe('syncCalendar', () => {
  it('syncs the normalized form of a stored Google share link', async () => {
    sqlQueue = [
      [
        {
          id: CALENDAR_ID,
          userId: USER_ID,
          subscriptionUrl:
            'https://calendar.google.com/calendar/u/0?cid=YWxsaXN0ZXJhYWxsQGdtYWlsLmNvbQ',
        },
      ],
    ];
    const sync = vi.fn(async () => ({ ok: true, count: 2 }));
    const response = await syncCalendar(
      makeSql(),
      USER_ID,
      { id: CALENDAR_ID, timeZone: 'Europe/London' },
      env,
      sync,
    );
    await expectContractResponse('calendars.sync', response);
    expect(response.status).toBe(200);
    expect(sync).toHaveBeenCalledWith(
      expect.anything(),
      CALENDAR_ID,
      USER_ID,
      'https://calendar.google.com/calendar/ical/allisteraall%40gmail.com/public/basic.ics',
      undefined,
      'Europe/London',
    );
  });

  it.each(['webcal', 'https'])('refreshes a stored %s iCloud feed over HTTPS', async (scheme) => {
    sqlQueue = [
      [
        {
          id: CALENDAR_ID,
          userId: USER_ID,
          subscriptionUrl: `${scheme}://p176-caldav.icloud.com/published/2/example`,
        },
      ],
    ];
    const sync = vi.fn(async () => ({ ok: true, count: 2 }));
    const response = await syncCalendar(makeSql(), USER_ID, { id: CALENDAR_ID }, env, sync);
    expect(response.status).toBe(200);
    expect(sync).toHaveBeenCalledWith(
      expect.anything(),
      CALENDAR_ID,
      USER_ID,
      'https://p176-caldav.icloud.com/published/2/example',
      undefined,
      null,
    );
  });

  it('rejects a stored URL that no longer passes validation', async () => {
    sqlQueue = [
      [{ id: CALENDAR_ID, userId: USER_ID, subscriptionUrl: 'https://evil.com/feed.ics' }],
    ];
    const sync = vi.fn(async () => ({ ok: true, count: 0 }));
    const response = await syncCalendar(
      makeSql(),
      USER_ID,
      { id: CALENDAR_ID },
      { ...env, CALENDAR_SUBSCRIPTION_ALLOWLIST: 'calendar.google.com' },
      sync,
    );
    expect(response.status).toBe(400);
    expect(sync).not.toHaveBeenCalled();
  });
});
