import { expectContractResponse } from '../../../shared/test/contracts.js';
import { describe, expect, it, vi } from 'vitest';

import { encryptToken } from '../src/googleAuth.js';
import {
  authorizeGoogle,
  disconnectGoogle,
  finishGoogleAuthorization,
  getGoogleStatus,
  handleGoogleCallback,
  updateGoogleCalendarColor,
  updateGoogleSelection,
} from '../src/googleConnection.js';
import { GOOGLE_API_URL } from '../src/googleCalendar.js';
import { createMockSql } from './helpers.js';
import {
  USER_ID,
  KEY,
  PRODUCTION,
  env,
  WORK,
  PRIMARY,
  SHARED,
  jsonResponse,
  connectionRow,
  googleFetch,
} from './googleFixtures.js';

describe('getGoogleStatus', () => {
  it('describes an unconfigured deployment and an unconnected account', async () => {
    expect(await (await getGoogleStatus(createMockSql(), USER_ID, {})).json()).toEqual({
      configured: false,
      connected: false,
    });
    expect(await (await getGoogleStatus(createMockSql([[]]), USER_ID, env)).json()).toEqual({
      configured: true,
      connected: false,
    });
  });

  it('lists the live calendars with the saved selection marked, primary first', async () => {
    const fetchImpl = googleFetch({
      'GET /users/me/calendarList': () =>
        jsonResponse({
          items: [
            { id: WORK.id, summary: 'Work', backgroundColor: '#4285F4', accessRole: 'owner' },
            {
              id: SHARED.id,
              summary: 'Team',
              summaryOverride: 'The Team',
              backgroundColor: '#f6bf26',
              accessRole: 'reader',
            },
            {
              id: PRIMARY.id,
              summary: 'person@example.com',
              backgroundColor: 'bad',
              accessRole: 'owner',
              primary: true,
            },
            { id: 'deleted@example.com', summary: 'Gone', deleted: true, accessRole: 'owner' },
          ],
        }),
    });
    const response = await getGoogleStatus(
      createMockSql([
        [await connectionRow({ selectedCalendars: [{ ...WORK, customColor: '#d15c4e' }] })],
      ]),
      USER_ID,
      env,
      { fetchImpl },
    );
    await expectContractResponse('googleCalendar.status', response);
    const body = await response.json();
    expect(body).toMatchObject({
      configured: true,
      connected: true,
      email: 'person@example.com',
      needsReauth: false,
    });
    expect(body.calendars).toEqual([
      {
        id: PRIMARY.id,
        name: 'person@example.com',
        color: '#4285f4',
        googleColor: '#4285f4',
        primary: true,
        readOnly: false,
        selected: false,
      },
      {
        id: WORK.id,
        name: 'Work',
        color: '#d15c4e',
        googleColor: '#4285f4',
        primary: false,
        readOnly: false,
        selected: true,
      },
      {
        id: SHARED.id,
        name: 'The Team',
        color: '#f6bf26',
        googleColor: '#f6bf26',
        primary: false,
        readOnly: true,
        selected: false,
      },
    ]);
  });

  it('falls back to the saved selection when Google cannot be reached or the grant lapsed', async () => {
    const outage = await getGoogleStatus(createMockSql([[await connectionRow()]]), USER_ID, env, {
      fetchImpl: googleFetch({
        'GET /users/me/calendarList': () =>
          jsonResponse({ error: { message: 'Backend Error' } }, 503),
      }),
    });
    const outageBody = await outage.json();
    expect(outageBody.calendarsError).toContain('could not be reached');
    expect(outageBody.calendars.map((calendar) => calendar.selected)).toEqual([true, true]);

    const lapsed = await getGoogleStatus(
      createMockSql([[await connectionRow({ needsReauth: true })]]),
      USER_ID,
      env,
    );
    const lapsedBody = await lapsed.json();
    expect(lapsedBody.needsReauth).toBe(true);
    expect(lapsedBody.calendars).toHaveLength(2);
  });
});

describe('authorizeGoogle', () => {
  const requestUrl = new URL('https://calendar-api.infinitywave.online/google-calendar');

  it('accepts a Cookie origin, keeps only its path, and answers the consent URL', async () => {
    const sql = createMockSql([[], []]);
    const response = await authorizeGoogle(
      sql,
      USER_ID,
      { action: 'authorize', returnTo: `${PRODUCTION}/settings/calendar?google=error#x` },
      requestUrl,
      env,
    );
    await expectContractResponse('googleCalendar.connect', response);
    expect(response.status).toBe(200);
    const url = new URL((await response.json()).url);
    expect(url.searchParams.get('redirect_uri')).toBe(
      'https://calendar-api.infinitywave.online/google-calendar/callback',
    );
    expect(sql.calls[1].values[3]).toBe(`${PRODUCTION}/settings/calendar`);
  });

  it('rejects other origins, garbage, and an unconfigured deployment', async () => {
    const foreign = await authorizeGoogle(
      createMockSql(),
      USER_ID,
      { returnTo: 'https://evil.example/settings/calendar' },
      requestUrl,
      env,
    );
    expect(foreign.status).toBe(400);
    const garbage = await authorizeGoogle(
      createMockSql(),
      USER_ID,
      { returnTo: 'nope' },
      requestUrl,
      env,
    );
    expect(garbage.status).toBe(400);
    const unconfigured = await authorizeGoogle(
      createMockSql(),
      USER_ID,
      { returnTo: PRODUCTION },
      requestUrl,
      {},
    );
    expect(unconfigured.status).toBe(503);
  });
});

describe('handleGoogleCallback', () => {
  const pending = {
    userId: USER_ID,
    redirectUri: 'https://calendar-api.infinitywave.online/google-calendar/callback',
    returnTo: `${PRODUCTION}/settings/calendar`,
    expired: false,
  };

  it('stages the code without exchanging tokens and returns a fresh fragment handle', async () => {
    const sql = createMockSql([[pending]]);
    const response = await handleGoogleCallback(
      sql,
      new URL(
        'https://calendar-api.infinitywave.online/google-calendar/callback?code=abc&state=s1',
      ),
      env,
    );
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get('Location') ?? '');
    expect(location.origin + location.pathname).toBe(`${PRODUCTION}/settings/calendar`);
    expect(location.search).toBe('');
    expect(location.hash).toMatch(/^#google_completion=[A-Za-z0-9_-]{43}$/);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(sql.calls).toHaveLength(1);
    expect(sql.calls[0].text).toContain('UPDATE google_calendar_oauth_states');
    expect(sql.calls[0].values[2]).toBe('s1');
  });

  it('reports a refusal or a failed exchange back to Settings, and a dead state as plain text', async () => {
    const denied = await handleGoogleCallback(
      createMockSql([[pending]]),
      new URL(
        'https://calendar-api.infinitywave.online/google-calendar/callback?error=access_denied&state=s1',
      ),
      env,
    );
    expect(denied.headers.get('Location')).toBe(
      `${PRODUCTION}/settings/calendar?google=error&reason=denied`,
    );

    const dead = await handleGoogleCallback(
      createMockSql([[]]),
      new URL(
        'https://calendar-api.infinitywave.online/google-calendar/callback?code=abc&state=old',
      ),
      env,
    );
    expect(dead.status).toBe(400);
    expect(await dead.text()).toContain('expired');

    const unconfigured = await handleGoogleCallback(
      createMockSql(),
      new URL(
        'https://calendar-api.infinitywave.online/google-calendar/callback?code=abc&state=s1',
      ),
      {},
    );
    expect(unconfigured.status).toBe(400);
  });
});

describe('finishGoogleAuthorization', () => {
  const body = { completion: 'c'.repeat(43), verifier: 'v'.repeat(43) };

  it('does not exchange a code when account, browser, expiry or single-use lookup fails', async () => {
    const fetchImpl = vi.fn();
    const response = await finishGoogleAuthorization(createMockSql([[]]), USER_ID, body, env, {
      fetchImpl,
    });
    expect(response.status).toBe(400);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('exchanges a successfully claimed encrypted code for the authenticated user', async () => {
    const sql = createMockSql([
      [
        {
          redirectUri: 'https://calendar-api.infinitywave.online/google-calendar/callback',
          codeEncrypted: await encryptToken('claimed-code', KEY),
        },
      ],
      [],
    ]);
    const fetchImpl = vi.fn(async (_url, _init) =>
      jsonResponse({ access_token: 'a', refresh_token: 'r', expires_in: 3600 }),
    );
    const response = await finishGoogleAuthorization(sql, USER_ID, body, env, { fetchImpl });
    expect(response.status).toBe(200);
    expect(sql.calls[1].values[0]).toBe(USER_ID);
    expect(new URLSearchParams(fetchImpl.mock.calls[0][1].body).get('code')).toBe('claimed-code');
  });

  const claimed = async () => [
    {
      redirectUri: 'https://calendar-api.infinitywave.online/google-calendar/callback',
      codeEncrypted: await encryptToken('claimed-code', KEY),
    },
  ];
  /** @param {Response | (() => Response)} calendarList */
  const exchangeThenList = (calendarList) =>
    vi.fn(async (/** @type {any} */ input, /** @type {any} */ _init) =>
      String(input).startsWith(GOOGLE_API_URL)
        ? calendarList instanceof Response
          ? calendarList
          : calendarList()
        : jsonResponse({ access_token: 'a', refresh_token: 'r', expires_in: 3600 }),
    );
  const listOf = (/** @type {object[]} */ calendars) =>
    jsonResponse({
      items: calendars.map((/** @type {any} */ calendar) => ({
        id: calendar.id,
        summary: calendar.name,
        backgroundColor: calendar.color,
        primary: calendar.primary,
        accessRole: calendar.readOnly ? 'reader' : 'owner',
      })),
    });

  it('shows every calendar on a connection that has none chosen, primary first', async () => {
    const sql = createMockSql([
      await claimed(),
      [],
      [await connectionRow({ selectedCalendars: [] })],
      [],
    ]);
    const fetchImpl = exchangeThenList(listOf([WORK, SHARED, PRIMARY]));
    const response = await finishGoogleAuthorization(sql, USER_ID, body, env, { fetchImpl });
    await expectContractResponse('googleCalendar.connect', response);
    expect(await response.json()).toEqual({ connected: true, selectedAll: true });
    expect(sql.calls[3].text).toContain('selected_calendars');
    expect(sql.calls[3].values[0]).toEqual([PRIMARY, WORK, SHARED]);
    expect(sql.calls[3].values[1]).toBe(USER_ID);
  });

  it('keeps the selection of an account that is reconnected', async () => {
    const sql = createMockSql([await claimed(), [], [await connectionRow()]]);
    const fetchImpl = exchangeThenList(() => {
      throw new Error('the calendar list is not read');
    });
    const response = await finishGoogleAuthorization(sql, USER_ID, body, env, { fetchImpl });
    expect(await response.json()).toEqual({ connected: true, selectedAll: false });
    expect(sql.calls).toHaveLength(3);
  });

  it('still connects when the calendar list cannot be read', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const sql = createMockSql([
      await claimed(),
      [],
      [await connectionRow({ selectedCalendars: [] })],
    ]);
    const fetchImpl = exchangeThenList(jsonResponse({ error: { message: 'backend' } }, 500));
    const response = await finishGoogleAuthorization(sql, USER_ID, body, env, { fetchImpl });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ connected: true, selectedAll: false });
    expect(sql.calls).toHaveLength(3);
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });
});

describe('updateGoogleSelection', () => {
  const list = () =>
    googleFetch({
      'GET /users/me/calendarList': () =>
        jsonResponse({
          items: [
            {
              id: PRIMARY.id,
              summary: 'Personal',
              backgroundColor: '#9fe1e7',
              accessRole: 'owner',
              primary: true,
            },
            { id: WORK.id, summary: 'Work', backgroundColor: '#4285f4', accessRole: 'owner' },
            { id: SHARED.id, summary: 'Team', backgroundColor: '#f6bf26', accessRole: 'reader' },
          ],
        }),
    });

  it('snapshots the chosen calendars from the live list and echoes the full list', async () => {
    const sql = createMockSql([[await connectionRow({ selectedCalendars: [] })], []]);
    const response = await updateGoogleSelection(
      sql,
      USER_ID,
      { calendarIds: [SHARED.id, PRIMARY.id] },
      env,
      { fetchImpl: list() },
    );
    await expectContractResponse('googleCalendar.update', response);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.calendars.map((calendar) => [calendar.id, calendar.selected])).toEqual([
      [PRIMARY.id, true],
      [WORK.id, false],
      [SHARED.id, true],
    ]);
    expect(sql.calls[1].text).toContain('SET selected_calendars =');
    expect(
      sql.calls[1].values[0].map((/** @type {{id: string}} */ calendar) => calendar.id),
    ).toEqual([SHARED.id, PRIMARY.id]);
  });

  it('keeps a colour chosen in Cookie while its calendar stays selected', async () => {
    const sql = createMockSql([
      [await connectionRow({ selectedCalendars: [{ ...WORK, customColor: '#d15c4e' }, PRIMARY] })],
      [],
    ]);
    const response = await updateGoogleSelection(
      sql,
      USER_ID,
      { calendarIds: [WORK.id, SHARED.id] },
      env,
      { fetchImpl: list() },
    );
    expect(response.status).toBe(200);
    expect(sql.calls[1].values[0]).toEqual([{ ...WORK, customColor: '#d15c4e' }, SHARED]);
    const body = await response.json();
    expect(
      body.calendars.map((/** @type {any} */ calendar) => [
        calendar.id,
        calendar.color,
        calendar.googleColor,
      ]),
    ).toEqual([
      [PRIMARY.id, '#9fe1e7', '#9fe1e7'],
      [WORK.id, '#d15c4e', '#4285f4'],
      [SHARED.id, '#f6bf26', '#f6bf26'],
    ]);
    expect(body.calendars.some((/** @type {any} */ calendar) => 'customColor' in calendar)).toBe(
      false,
    );
  });

  it('validates the ids and refuses ones Google does not list', async () => {
    expect((await updateGoogleSelection(createMockSql(), USER_ID, {}, env)).status).toBe(400);
    expect(
      (await updateGoogleSelection(createMockSql(), USER_ID, { calendarIds: ['a', 'a'] }, env))
        .status,
    ).toBe(400);
    expect(
      (await updateGoogleSelection(createMockSql(), USER_ID, { calendarIds: [''] }, env)).status,
    ).toBe(400);
    expect(
      (await updateGoogleSelection(createMockSql([[]]), USER_ID, { calendarIds: [WORK.id] }, env))
        .status,
    ).toBe(404);
    const unknown = await updateGoogleSelection(
      createMockSql([[await connectionRow()]]),
      USER_ID,
      { calendarIds: ['stranger@example.com'] },
      env,
      { fetchImpl: list() },
    );
    expect(unknown.status).toBe(400);
    expect((await unknown.json()).error).toContain('not on this Google account');
  });
});

describe('disconnectGoogle', () => {
  it('removes the connection and answers ok', async () => {
    const sql = createMockSql([[await connectionRow()], []]);
    const fetchImpl = vi.fn(async () => new Response(null, { status: 200 }));
    const response = await disconnectGoogle(sql, USER_ID, env, { fetchImpl });
    await expectContractResponse('googleCalendar.delete', response);
    expect(await response.json()).toEqual({ ok: true });
    expect(sql.calls[1].text).toContain('DELETE FROM google_calendar_connections');
    expect((await disconnectGoogle(createMockSql(), USER_ID, {})).status).toBe(503);
  });
});

describe('updateGoogleCalendarColor', () => {
  it('saves a colour for a selected calendar without calling Google', async () => {
    const sql = createMockSql([[await connectionRow()], [{ userId: USER_ID }]]);
    const response = await updateGoogleCalendarColor(
      sql,
      USER_ID,
      { calendarId: WORK.id, color: '#D15C4E' },
      env,
    );
    await expectContractResponse('googleCalendar.update', response);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      calendar: { id: WORK.id, color: '#d15c4e', googleColor: '#4285f4' },
    });
    expect(sql.calls[1].text).toContain('SET selected_calendars =');
    expect(sql.calls[1].values[0]).toEqual([PRIMARY, { ...WORK, customColor: '#d15c4e' }]);
    // Saved only over the selection it was read from.
    expect(sql.calls[1].text).toContain('AND selected_calendars =');
    expect(sql.calls[1].values[2]).toEqual([PRIMARY, WORK]);
  });

  it('refuses to save over a selection that changed since it was read', async () => {
    const sql = createMockSql([[await connectionRow()], []]);
    const response = await updateGoogleCalendarColor(
      sql,
      USER_ID,
      { calendarId: WORK.id, color: '#d15c4e' },
      env,
    );
    expect(response.status).toBe(409);
  });

  it('goes back to the Google colour on null, or when that colour is chosen', async () => {
    for (const color of [null, WORK.color]) {
      const sql = createMockSql([
        [
          await connectionRow({
            selectedCalendars: [PRIMARY, { ...WORK, customColor: '#d15c4e' }],
          }),
        ],
        [{ userId: USER_ID }],
      ]);
      const response = await updateGoogleCalendarColor(
        sql,
        USER_ID,
        { calendarId: WORK.id, color },
        env,
      );
      expect(await response.json()).toEqual({
        calendar: { id: WORK.id, color: '#4285f4', googleColor: '#4285f4' },
      });
      expect(sql.calls[1].values[0]).toEqual([PRIMARY, WORK]);
    }
  });

  it('validates the body and refuses a calendar that is not showing', async () => {
    for (const body of [
      {},
      { calendarId: WORK.id },
      { calendarId: WORK.id, color: 'red' },
      { calendarId: WORK.id, color: '#fff' },
      { calendarId: '', color: '#ffffff' },
      { calendarId: 7, color: '#ffffff' },
    ]) {
      expect((await updateGoogleCalendarColor(createMockSql(), USER_ID, body, env)).status).toBe(
        400,
      );
    }
    const body = { calendarId: SHARED.id, color: '#ffffff' };
    expect((await updateGoogleCalendarColor(createMockSql(), USER_ID, body, {})).status).toBe(503);
    expect((await updateGoogleCalendarColor(createMockSql([[]]), USER_ID, body, env)).status).toBe(
      404,
    );
    const sql = createMockSql([[await connectionRow()]]);
    expect((await updateGoogleCalendarColor(sql, USER_ID, body, env)).status).toBe(404);
    expect(sql.calls).toHaveLength(1);
  });
});
