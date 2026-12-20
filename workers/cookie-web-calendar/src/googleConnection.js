// /google-calendar: connecting a Google account for Settings — the OAuth
// round trip (authorize, the callback, completion), which of the account's
// calendars show in Cookie and in what colour, and disconnecting. The live
// event reads and writes stay in googleCalendar.js.

import { isAllowedOrigin } from '../../../shared/cors.js';
import {
  CALLBACK_PATH,
  GoogleReauthRequired,
  beginAuthorization,
  claimAuthorizationCode,
  completeAuthorization,
  consumeAuthorizationState,
  decryptToken,
  disconnect,
  isGoogleConfigured,
  loadConnection,
  replaceSelectedCalendars,
  saveSelectedCalendars,
  stageAuthorizationCode,
} from './googleAuth.js';
import {
  COLOR_RE,
  MAX_CALENDAR_ID,
  createClient,
  fetchCalendarList,
  googleErrorResponse,
} from './googleCalendar.js';

const MAX_SELECTED_CALENDARS = 50;

/** @typedef {import('./googleCalendar.js').GoogleCalendarEnv} GoogleCalendarEnv */
/** @typedef {import('./googleCalendar.js').Overrides} Overrides */
/** @typedef {import('./googleAuth.js').SelectedGoogleCalendar} SelectedGoogleCalendar */
/** @typedef {import('./googleAuth.js').GoogleConnection} GoogleConnection */

/**
 * @param {GoogleConnection} connection
 * @param {SelectedGoogleCalendar[]} available
 */
function withSelection(connection, available) {
  const selected = new Map(connection.selectedCalendars.map((calendar) => [calendar.id, calendar]));
  return available.map(({ customColor: _customColor, ...calendar }) => ({
    ...calendar,
    // `color` is what Cookie shows: the colour chosen here when there is one
    // (updateGoogleCalendarColor), else Google's own, which `googleColor`
    // always carries so Settings can offer to go back to it.
    color: selected.get(calendar.id)?.customColor ?? calendar.color,
    googleColor: calendar.color,
    selected: selected.has(calendar.id),
  }));
}

/**
 * GET /google-calendar
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {GoogleCalendarEnv} env
 * @param {Overrides} [overrides]
 */
export async function getGoogleStatus(sql, userId, env, overrides = {}) {
  if (!isGoogleConfigured(env)) {
    return Response.json({ configured: false, connected: false });
  }
  const connection = await loadConnection(sql, userId);
  if (!connection) return Response.json({ configured: true, connected: false });

  const status = {
    configured: true,
    connected: true,
    email: connection.email,
    needsReauth: connection.needsReauth,
  };
  if (connection.needsReauth) {
    return Response.json({
      ...status,
      calendars: withSelection(connection, connection.selectedCalendars),
    });
  }
  try {
    const available = await fetchCalendarList(createClient(sql, connection, env, overrides));
    return Response.json({ ...status, calendars: withSelection(connection, available) });
  } catch (error) {
    if (error instanceof GoogleReauthRequired) {
      return Response.json({
        ...status,
        needsReauth: true,
        calendars: withSelection(connection, connection.selectedCalendars),
      });
    }
    console.error('Google calendar list failed:', /** @type {Error} */ (error).message);
    // The stored selection still describes what Cookie shows; the person can
    // retry the live list later.
    return Response.json({
      ...status,
      calendars: withSelection(connection, connection.selectedCalendars),
      calendarsError: 'Google Calendar could not be reached. Showing your saved selection.',
    });
  }
}

/**
 * POST /google-calendar with action=authorize. `returnTo` is the Settings URL
 * the callback should send the browser back to; only an origin the Worker
 * already serves (its CORS allowlist) is accepted, and only its path is kept.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 * @param {URL} requestUrl
 * @param {GoogleCalendarEnv} env
 */
export async function authorizeGoogle(sql, userId, body, requestUrl, env) {
  if (!isGoogleConfigured(env)) {
    return Response.json({ error: 'Google Calendar is not configured' }, { status: 503 });
  }
  let returnTo;
  try {
    const parsed = new URL(String(body.returnTo ?? ''));
    if (!isAllowedOrigin(parsed.origin, env.ALLOWED_ORIGIN, env.SENTRY_ENVIRONMENT)) {
      throw new Error('origin not allowed');
    }
    returnTo = `${parsed.origin}${parsed.pathname}`;
  } catch {
    return Response.json({ error: 'returnTo must be a Cookie URL' }, { status: 400 });
  }
  const redirectUri = `${requestUrl.origin}${CALLBACK_PATH}`;
  const pending = await beginAuthorization(sql, userId, { redirectUri, returnTo }, env);
  return Response.json(pending, { headers: { 'Cache-Control': 'no-store' } });
}

/**
 * GET /google-calendar/callback — Google sends the browser here. Unauthenticated
 * by nature (a top-level navigation). It only stages an encrypted code and
 * returns a fresh completion handle; the authenticated SPA must prove the
 * initiating browser transaction before anything is exchanged with Google.
 *
 * @param {import('postgres').Sql} sql
 * @param {URL} url
 * @param {GoogleCalendarEnv} env
 */
export async function handleGoogleCallback(sql, url, env) {
  const state = url.searchParams.get('state') ?? '';
  const code = url.searchParams.get('code');
  const failed = Boolean(url.searchParams.get('error')) || !code;
  const pending = !isGoogleConfigured(env)
    ? null
    : failed
      ? await consumeAuthorizationState(sql, state)
      : await stageAuthorizationCode(sql, state, /** @type {string} */ (code), env);
  if (!pending) {
    return new Response(
      'This Google sign-in link has expired or was already used. Return to Cookie and try again.',
      {
        status: 400,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
        },
      },
    );
  }

  const back = new URL(pending.returnTo);
  if (failed) {
    back.searchParams.set('google', 'error');
    back.searchParams.set(
      'reason',
      url.searchParams.get('error') === 'access_denied' ? 'denied' : 'failed',
    );
  } else if ('completion' in pending) {
    // Fragments do not enter HTTP request logs or Referrer headers. Neither
    // a Google code nor the original state is returned to the SPA.
    back.hash = new URLSearchParams({ google_completion: pending.completion }).toString();
  }
  return new Response(null, {
    status: 302,
    headers: {
      Location: back.toString(),
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

/**
 * A connection with nothing chosen (a first connection, or one to a different
 * Google account, which clears the selection) starts with every calendar on
 * the account showing, so none has to be ticked one by one; Settings unticks
 * the unwanted ones. Reconnecting an account keeps what was chosen for it.
 * Best effort: the account is connected either way and Settings still offers
 * the list, so a failure here is logged rather than returned.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {GoogleCalendarEnv} env
 * @param {Overrides} overrides
 * @returns {Promise<boolean>} Whether every calendar on the account now shows
 *   because of this default.
 */
async function selectEveryCalendarByDefault(sql, userId, env, overrides) {
  try {
    const connection = await loadConnection(sql, userId);
    if (!connection || connection.selectedCalendars.length) return false;
    const available = await fetchCalendarList(createClient(sql, connection, env, overrides));
    const selected = available.slice(0, MAX_SELECTED_CALENDARS);
    if (!selected.length) return false;
    await saveSelectedCalendars(sql, userId, selected);
    return selected.length === available.length;
  } catch (error) {
    console.error(
      'Google default calendar selection failed:',
      /** @type {Error} */ (error).message,
    );
    return false;
  }
}

/**
 * Authenticated POST /google-calendar action=complete. No token exchange can
 * happen until both the Cookie account and browser transaction match. The
 * answer's `selectedAll` says the account's calendars were all switched on
 * (selectEveryCalendarByDefault), for Settings to say so.
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 * @param {GoogleCalendarEnv} env
 * @param {Overrides} [overrides]
 */
export async function finishGoogleAuthorization(sql, userId, body, env, overrides = {}) {
  const headers = { 'Cache-Control': 'no-store' };
  if (!isGoogleConfigured(env))
    return Response.json({ error: 'Google Calendar is not configured' }, { status: 503, headers });
  const pending = await claimAuthorizationCode(sql, userId, body.completion, body.verifier);
  if (!pending)
    return Response.json(
      { error: 'This Google sign-in could not be verified. Start again in this browser.' },
      { status: 400, headers },
    );
  try {
    const code = await decryptToken(
      pending.codeEncrypted,
      /** @type {string} */ (env.GOOGLE_TOKEN_ENCRYPTION_KEY),
    );
    await completeAuthorization(
      sql,
      userId,
      { code, redirectUri: pending.redirectUri },
      env,
      overrides.fetchImpl,
    );
  } catch {
    return Response.json(
      { error: 'Google Calendar could not be connected. Start sign-in again.' },
      { status: 502, headers },
    );
  }
  const selectedAll = await selectEveryCalendarByDefault(sql, userId, env, overrides);
  return Response.json({ connected: true, selectedAll }, { headers });
}

/**
 * PATCH /google-calendar — which calendars show in Cookie. The chosen ones are
 * snapshotted (name, colour, access) so /calendars and every event window can
 * list them without another calendarList call.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 * @param {GoogleCalendarEnv} env
 * @param {Overrides} [overrides]
 */
export async function updateGoogleSelection(sql, userId, body, env, overrides = {}) {
  const ids = Array.isArray(body.calendarIds) ? body.calendarIds : null;
  if (
    !ids ||
    ids.length > MAX_SELECTED_CALENDARS ||
    ids.some(
      (/** @type {unknown} */ id) => typeof id !== 'string' || !id || id.length > MAX_CALENDAR_ID,
    ) ||
    new Set(ids).size !== ids.length
  ) {
    return Response.json(
      { error: 'calendarIds must be a list of Google calendar ids' },
      { status: 400 },
    );
  }
  if (!isGoogleConfigured(env)) {
    return Response.json({ error: 'Google Calendar is not configured' }, { status: 503 });
  }
  const connection = await loadConnection(sql, userId);
  if (!connection) {
    return Response.json({ error: 'Google Calendar is not connected' }, { status: 404 });
  }

  let available;
  try {
    available = await fetchCalendarList(createClient(sql, connection, env, overrides));
  } catch (error) {
    return googleErrorResponse(error);
  }
  const byId = new Map(available.map((calendar) => [calendar.id, calendar]));
  if (ids.some((/** @type {string} */ id) => !byId.has(id))) {
    return Response.json(
      { error: 'One of the calendars is not on this Google account' },
      { status: 400 },
    );
  }
  // A colour chosen in Cookie stays with its calendar for as long as it is
  // selected; the rest of the snapshot is refreshed from Google.
  const customColors = new Map(
    connection.selectedCalendars.map((calendar) => [calendar.id, calendar.customColor]),
  );
  const selected = ids.map((/** @type {string} */ id) => {
    const calendar = /** @type {SelectedGoogleCalendar} */ (byId.get(id));
    const customColor = customColors.get(id);
    return customColor ? { ...calendar, customColor } : calendar;
  });
  await saveSelectedCalendars(sql, userId, selected);
  connection.selectedCalendars = selected;
  return Response.json({ calendars: withSelection(connection, available) });
}

/**
 * PATCH /google-calendar with `calendarId` and `color` — the colour one of the
 * selected Google calendars has in Cookie. A hex colour overrides the one the
 * calendar has in Google; null goes back to Google's. Kept in the selection
 * snapshot only: nothing is written to Google, whose own colour stays as it
 * is everywhere else.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 * @param {GoogleCalendarEnv} env
 */
export async function updateGoogleCalendarColor(sql, userId, body, env) {
  const calendarId = body.calendarId;
  const color = body.color;
  if (
    typeof calendarId !== 'string' ||
    !calendarId ||
    calendarId.length > MAX_CALENDAR_ID ||
    (color !== null && (typeof color !== 'string' || !COLOR_RE.test(color)))
  ) {
    return Response.json(
      { error: 'calendarId and a hex color (or null for the Google colour) are required' },
      { status: 400 },
    );
  }
  if (!isGoogleConfigured(env)) {
    return Response.json({ error: 'Google Calendar is not configured' }, { status: 503 });
  }
  const connection = await loadConnection(sql, userId);
  if (!connection) {
    return Response.json({ error: 'Google Calendar is not connected' }, { status: 404 });
  }
  const index = connection.selectedCalendars.findIndex((calendar) => calendar.id === calendarId);
  if (index === -1) {
    return Response.json(
      { error: 'That Google calendar is not showing in Cookie' },
      { status: 404 },
    );
  }

  const calendar = { ...connection.selectedCalendars[index] };
  const customColor = typeof color === 'string' ? color.toLowerCase() : null;
  // Choosing Google's own colour is the same as having no override.
  if (customColor && customColor !== calendar.color) calendar.customColor = customColor;
  else delete calendar.customColor;
  const selected = connection.selectedCalendars.with(index, calendar);
  if (!(await replaceSelectedCalendars(sql, userId, connection.selectedCalendars, selected))) {
    return Response.json(
      { error: 'The Google calendars changed meanwhile. Reload and try again.' },
      { status: 409 },
    );
  }
  return Response.json({
    calendar: {
      id: calendar.id,
      color: calendar.customColor ?? calendar.color,
      googleColor: calendar.color,
    },
  });
}

/**
 * DELETE /google-calendar
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {GoogleCalendarEnv} env
 * @param {Overrides} [overrides]
 */
export async function disconnectGoogle(sql, userId, env, overrides = {}) {
  if (!isGoogleConfigured(env)) {
    return Response.json({ error: 'Google Calendar is not configured' }, { status: 503 });
  }
  await disconnect(sql, userId, env, overrides.fetchImpl);
  return Response.json({ ok: true });
}
