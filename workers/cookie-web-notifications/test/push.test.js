import { expectContractResponse } from '../../../shared/test/contracts.js';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { encryptToken } from '../../../shared/token-crypto.js';
import { deliverAutomationPushes, handlePushEvent, sendPushNotification } from '../src/push.js';
import { stubPublicDns } from './helpers.js';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const EVENT_ID = '22222222-2222-4222-8222-222222222222';
const CLAIM_TOKEN = '33333333-3333-4333-8333-333333333333';
const TOKEN_KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(9)));

/** @param {unknown[][]} queue */
function mockSql(queue = []) {
  const remaining = [...queue];
  /** @type {{text: string, values: unknown[]}[]} */
  const calls = [];
  /** @type {any} */
  const sql = vi.fn((strings, ...values) => {
    calls.push({ text: strings.join('?'), values });
    return Promise.resolve(remaining.length ? remaining.shift() : []);
  });
  sql.calls = calls;
  return sql;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('sendPushNotification', () => {
  test('delivers via both ntfy (when enabled) and browser hub', async () => {
    const encrypted = await encryptToken('tk_secret_ntfy', TOKEN_KEY);
    const sql = mockSql([
      [
        {
          server_url: 'https://ntfy.example.com',
          topic: 'cookie-alerts',
          enabled: true,
          access_token_encrypted: encrypted,
        },
      ],
      [{ eventId: EVENT_ID }],
    ]);
    /** @type {any[]} */
    const published = [];
    const fetchImpl = vi.fn(async (url, init) => {
      published.push({ url: String(url), headers: init?.headers, body: init?.body });
      return new Response('ok', { status: 200 });
    });
    stubPublicDns();
    const broadcast = vi.fn(async () => 2);
    const env = { INBOX_HUB: { getByName: () => ({ broadcast }) } };

    const response = await sendPushNotification(
      sql,
      USER_ID,
      {
        title: 'Eye break',
        body: 'Look at something 20 feet away for 20 seconds.',
        path: '/automations',
      },
      { ntfy: { baseUrl: 'https://ntfy.example.com', tokenKey: TOKEN_KEY }, env, fetchImpl },
    );

    await expectContractResponse('push', response);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      sent: true,
      ntfy: { attempted: true, sent: true },
      browser: { queued: true, deliveredTabs: 2, eventId: EVENT_ID },
    });
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({
      url: 'https://ntfy.example.com/cookie-alerts',
      body: 'Look at something 20 feet away for 20 seconds.',
      headers: expect.objectContaining({
        Authorization: 'Bearer tk_secret_ntfy',
        'X-Title': 'Eye break',
        'X-Click': 'https://mail.infinitywave.online/automations',
        'X-Tags': 'bell',
      }),
    });
    expect(broadcast).toHaveBeenCalledWith({ op: 'PUSH', event_id: EVENT_ID });
  });

  test('delivers to the browser cleanly when ntfy is not enabled and channel is both', async () => {
    const sql = mockSql([[], [{ eventId: EVENT_ID }]]);
    const broadcast = vi.fn(async () => 1);
    const env = { INBOX_HUB: { getByName: () => ({ broadcast }) } };

    const response = await sendPushNotification(
      sql,
      USER_ID,
      { message: 'Alice wrote: Quarterly report' },
      { ntfy: { baseUrl: 'https://ntfy.example.com' }, env },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      sent: true,
      ntfy: { attempted: false, sent: false, reason: 'not_enabled' },
      browser: { queued: true, deliveredTabs: 1, eventId: EVENT_ID },
    });
  });

  test('returns 409 when channel is ntfy and ntfy is not enabled', async () => {
    const sql = mockSql([[]]);
    const response = await sendPushNotification(
      sql,
      USER_ID,
      { body: 'Ping', channel: 'ntfy' },
      { ntfy: { baseUrl: 'https://ntfy.example.com' } },
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'ntfy notifications are not enabled in Settings.',
    });
  });

  test('skips ntfy entirely when channel is browser', async () => {
    const sql = mockSql([[{ eventId: EVENT_ID }]]);
    const broadcast = vi.fn(async () => 0);
    const response = await sendPushNotification(
      sql,
      USER_ID,
      { title: 'Alert', body: 'Check tasks', channel: 'browser', path: '/tasks' },
      {
        ntfy: { baseUrl: 'https://ntfy.example.com' },
        env: { INBOX_HUB: { getByName: () => ({ broadcast }) } },
      },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      sent: true,
      ntfy: { attempted: false, sent: false },
      browser: { queued: true, deliveredTabs: 0, eventId: EVENT_ID },
    });
    expect(sql.calls).toHaveLength(1);
    expect(sql.calls[0].text).toContain('INSERT INTO automation_push_events');
  });

  test('rejects missing body, invalid channel, or unsafe path', async () => {
    const sql = mockSql();
    const opts = { ntfy: { baseUrl: 'https://ntfy.example.com' } };

    expect((await sendPushNotification(sql, USER_ID, { body: ' ' }, opts)).status).toBe(400);
    expect(
      (await sendPushNotification(sql, USER_ID, { body: 'Hi', channel: 'sms' }, opts)).status,
    ).toBe(400);
    expect(
      (
        await sendPushNotification(
          sql,
          USER_ID,
          { body: 'Hi', path: 'https://evil.example/phish' },
          opts,
        )
      ).status,
    ).toBe(400);
    expect(
      (await sendPushNotification(sql, USER_ID, { body: 'Hi', path: '//evil.example' }, opts))
        .status,
    ).toBe(400);
    expect(sql.calls).toHaveLength(0);
  });
});

describe('handlePushEvent and deliverAutomationPushes', () => {
  test('claims and acknowledges a browser push event', async () => {
    const sql = mockSql([
      [
        {
          event_id: EVENT_ID,
          claim_token: CLAIM_TOKEN,
          title: 'Important mail',
          body: 'Alice: Board deck',
          path: '/inbox?open=msg-1',
        },
      ],
      [],
    ]);

    const claimed = await handlePushEvent(sql, USER_ID, { action: 'claim', eventId: EVENT_ID });
    await expectContractResponse('pushEvent', claimed);
    expect(claimed.status).toBe(200);
    expect(await claimed.json()).toEqual({
      eventId: EVENT_ID,
      claimToken: CLAIM_TOKEN,
      notification: {
        title: 'Important mail',
        body: 'Alice: Board deck',
        path: '/inbox?open=msg-1',
      },
    });

    const acked = await handlePushEvent(sql, USER_ID, {
      action: 'ack',
      eventId: EVENT_ID,
      claimToken: CLAIM_TOKEN,
    });
    expect(acked.status).toBe(204);
  });

  test('prunes expired rows and re-broadcasts pending browser push events', async () => {
    const sql = mockSql([[], [{ user_id: USER_ID, event_id: EVENT_ID }]]);
    const broadcast = vi.fn(async () => 1);
    const env = { INBOX_HUB: { getByName: () => ({ broadcast }) } };

    await deliverAutomationPushes(sql, env);

    expect(sql.calls[0].text).toContain('DELETE FROM automation_push_events');
    expect(broadcast).toHaveBeenCalledWith({ op: 'PUSH', event_id: EVENT_ID });
  });
});
