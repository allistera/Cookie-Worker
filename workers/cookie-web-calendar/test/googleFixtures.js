// Fixtures shared by googleCalendar.test.js and googleConnection.test.js.
import { vi } from 'vitest';

import { encryptToken } from '../src/googleAuth.js';

export const USER_ID = '99999999-9999-9999-9999-999999999999';
export const KEY = btoa(String.fromCharCode(...new Uint8Array(32)));
export const PRODUCTION = 'https://mail.infinitywave.online';
export const env = /** @type {any} */ ({
  GOOGLE_CLIENT_ID: 'client-id',
  GOOGLE_CLIENT_SECRET: 'client-secret',
  GOOGLE_TOKEN_ENCRYPTION_KEY: KEY,
  ALLOWED_ORIGIN: PRODUCTION,
  SENTRY_ENVIRONMENT: 'production',
});

export const WORK = {
  id: 'work@group.calendar.google.com',
  name: 'Work',
  color: '#4285f4',
  primary: false,
  readOnly: false,
};
export const PRIMARY = {
  id: 'person@example.com',
  name: 'Personal',
  color: '#9fe1e7',
  primary: true,
  readOnly: false,
};
export const SHARED = {
  id: 'team@group.calendar.google.com',
  name: 'Team',
  color: '#f6bf26',
  primary: false,
  readOnly: true,
};

/** @param {unknown} body @param {number} [status] */
export const jsonResponse = (body, status = 200) =>
  new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

/**
 * A connected row as loadConnection returns it, with a cached access token
 * that stays valid for the whole test so no refresh happens.
 *
 * @param {Partial<Record<string, unknown>>} [overrides]
 */
export async function connectionRow(overrides = {}) {
  return {
    userId: USER_ID,
    email: 'person@example.com',
    refreshTokenEncrypted: await encryptToken('refresh-1', KEY),
    accessTokenEncrypted: await encryptToken('access-1', KEY),
    accessTokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    selectedCalendars: [PRIMARY, WORK],
    needsReauth: false,
    ...overrides,
  };
}

/**
 * Routes Google API calls by method + path to canned responses; anything else
 * fails the test loudly.
 *
 * @param {Record<string, (url: URL, init: RequestInit) => Response | Promise<Response>>} routes keyed `METHOD path`
 */
export function googleFetch(routes) {
  return vi.fn(async (/** @type {any} */ input, /** @type {any} */ init = {}) => {
    const url = new URL(input);
    const key = `${init.method ?? 'GET'} ${url.pathname.replace('/calendar/v3', '')}`;
    const handler = routes[key];
    if (!handler) throw new Error(`Unexpected Google request: ${key}`);
    return handler(url, init);
  });
}
