import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  autoReplyPayload,
  flushWithOutOfOffice,
  runOutOfOfficeInBackground,
} from '../src/outOfOffice.js';
import {
  AUTO_REPLY_PROVIDER_TIMEOUT_MS,
  sendEmail,
  USER_SEND_PROVIDER_TIMEOUT_MS,
} from '../src/emailProvider.js';

const PAYLOAD = {
  from: 'Cookie <mail@example.com>',
  to: ['sender@example.com'],
  subject: 'Hi',
  text: 'Hello',
};
/** @param {(message: any) => Promise<any>} send */
const binding = (send) => /** @type {any} */ ({ send });
/** @param {string} code */
const failure = (code) =>
  binding(async () => {
    throw Object.assign(new Error('private provider details'), { code });
  });

describe('automatic provider payload and failure contract', () => {
  /** @type {import('vitest').MockInstance} */
  let warn;
  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => warn.mockRestore());

  test('sends exactly the reviewed text, configured identity, and loop headers', async () => {
    const payload = autoReplyPayload(
      { subject: 'Away', text: '<b>Literal text</b>' },
      {
        // Gmail's forwarding rewrite address is never the reply target.
        envelope_from: 'owner+caf_=sender=example.com@gmail.com',
        message_id: '<source@example.com>',
        headers: [{ key: 'From', value: 'Sender <Sender@example.com>' }],
      },
      'Cookie <mail@example.com>',
    );
    const send = vi.fn(async (_message) => ({ messageId: '<provider-1@example.com>' }));
    expect(await sendEmail(binding(send), payload)).toEqual({
      status: 'sent',
      providerId: '<provider-1@example.com>',
    });
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0][0]).toEqual({
      from: { name: 'Cookie', email: 'mail@example.com' },
      to: ['sender@example.com'],
      subject: 'Away',
      text: '<b>Literal text</b>',
      headers: {
        'Auto-Submitted': 'auto-replied',
        'X-Auto-Response-Suppress': 'All',
        Precedence: 'bulk',
        'In-Reply-To': '<source@example.com>',
        References: '<source@example.com>',
      },
    });
  });
  test('excludes untrusted header injection', () => {
    const payload = autoReplyPayload(
      { subject: 'Away', text: 'Bye' },
      { envelope_from: 'sender@example.com', message_id: '<source>\r\nBcc: hidden@example.com' },
      'mail@example.com',
    );
    expect(payload.headers).not.toHaveProperty('In-Reply-To');
  });
  test('passes copies and files through, and a bare sender as a plain address', async () => {
    const send = vi.fn(async (_message) => ({ messageId: '<provider-1@example.com>' }));
    await sendEmail(binding(send), {
      ...PAYLOAD,
      from: 'mail@example.com',
      cc: ['cc@example.com'],
      bcc: ['bcc@example.com'],
      attachments: [
        {
          filename: 'invite.ics',
          content: 'QkVHSU4=',
          contentType: 'text/calendar; charset=utf-8; method=REPLY',
        },
      ],
    });
    expect(send.mock.calls[0][0]).toEqual({
      ...PAYLOAD,
      from: 'mail@example.com',
      cc: ['cc@example.com'],
      bcc: ['bcc@example.com'],
      attachments: [
        {
          filename: 'invite.ics',
          content: 'QkVHSU4=',
          type: 'text/calendar; charset=utf-8; method=REPLY',
          disposition: 'attachment',
        },
      ],
    });
  });
  test.each([
    ['E_VALIDATION_ERROR', 'rejected'],
    ['E_TOO_MANY_RECIPIENTS', 'rejected'],
    ['E_CONTENT_TOO_LARGE', 'rejected'],
    ['E_RECIPIENT_SUPPRESSED', 'rejected'],
    ['E_HEADER_NOT_ALLOWED', 'rejected'],
    ['E_RATE_LIMIT_EXCEEDED', 'not_sent'],
    ['E_DAILY_LIMIT_EXCEEDED', 'not_sent'],
    ['E_EMAIL_SENDING_NOT_READY', 'not_sent'],
    ['E_SENDER_NOT_VERIFIED', 'not_sent'],
    ['E_DELIVERY_FAILED', 'uncertain'],
    ['E_INTERNAL_SERVER_ERROR', 'uncertain'],
    ['E_SOMETHING_NEW', 'uncertain'],
  ])('maps %s to %s without leaking error content', async (code, status) => {
    expect(await sendEmail(failure(code), PAYLOAD)).toEqual({ status, providerId: null });
    expect(JSON.stringify(warn.mock.calls)).toContain(code);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private');
  });
  test('rejects a message the binding refuses to parse', async () => {
    const malformed = binding(async () => {
      throw new TypeError('private provider details');
    });
    expect((await sendEmail(malformed, PAYLOAD)).status).toBe('rejected');
  });
  test('treats a lost connection and a malformed success as uncertain', async () => {
    const lost = binding(async () => {
      throw new Error('Network connection lost.');
    });
    expect((await sendEmail(lost, PAYLOAD)).status).toBe('uncertain');
    expect(
      (
        await sendEmail(
          binding(async () => ({})),
          PAYLOAD,
        )
      ).status,
    ).toBe('uncertain');
  });
  test('stops waiting for a stalled provider within the remaining budget', async () => {
    const stalled = binding(() => new Promise(() => {}));
    expect(await sendEmail(stalled, PAYLOAD, 5)).toEqual({ status: 'uncertain', providerId: null });
  });
  test('gives a user send the 20-second provider budget and keeps automatic replies at 10 seconds', async () => {
    vi.useFakeTimers();
    try {
      // The provider never answers; only the adapter's own timer can end the call.
      const stalled = binding(() => new Promise(() => {}));
      /** @param {number} ms */
      const elapse = async (ms) => {
        await vi.advanceTimersByTimeAsync(ms);
        for (let i = 0; i < 10; i += 1) await Promise.resolve();
      };
      expect(AUTO_REPLY_PROVIDER_TIMEOUT_MS).toBe(10_000);
      expect(USER_SEND_PROVIDER_TIMEOUT_MS).toBe(20_000);
      const settled = { automatic: false, user: false, capped: false };
      const automatic = sendEmail(stalled, PAYLOAD).then(() => {
        settled.automatic = true;
      });
      const user = sendEmail(stalled, PAYLOAD, USER_SEND_PROVIDER_TIMEOUT_MS).then(() => {
        settled.user = true;
      });
      // A caller asking for more than the user budget is capped at it.
      const capped = sendEmail(stalled, PAYLOAD, 60_000).then(() => {
        settled.capped = true;
      });

      await elapse(9_999);
      expect(settled).toEqual({ automatic: false, user: false, capped: false });
      await elapse(1);
      expect(settled).toEqual({ automatic: true, user: false, capped: false });
      await elapse(9_999);
      expect(settled).toEqual({ automatic: true, user: false, capped: false });
      await elapse(1);
      expect(settled).toEqual({ automatic: true, user: true, capped: true });
      await Promise.all([automatic, user, capped]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('flush legs stay independent', () => {
  const sql = /** @type {any} */ ({});
  const services = /** @type {any} */ ({});
  test('closes a stalled dedicated client before the platform background limit', async () => {
    vi.useFakeTimers();
    let rejectQuery;
    const stalled = new Promise((_resolve, reject) => {
      rejectQuery = reject;
    });
    const dedicated = /** @type {any} */ (() => stalled);
    dedicated.end = vi.fn(async () => {
      rejectQuery(new Error('connection closed'));
    });
    const background = runOutOfOfficeInBackground(
      dedicated,
      /** @type {any} */ ({ env: { EMAIL_FROM: 'mail@example.com' } }),
    );
    const result = expect(background).rejects.toThrow('connection closed');
    try {
      await vi.advanceTimersByTimeAsync(22_000);
      await result;
      expect(dedicated.end).toHaveBeenNthCalledWith(1, { timeout: 0 });
      expect(dedicated.end).toHaveBeenNthCalledWith(2, { timeout: 2 });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
  test('preserves the scheduled response when automatic enqueue/delivery fails', async () => {
    const response = Response.json({ sent: 2 });
    const waited = [];
    const automatic = vi.fn(async () => {
      throw new Error('missing migration');
    });
    expect(
      await flushWithOutOfOffice(
        sql,
        services,
        async () => response,
        (promise) => waited.push(promise),
        automatic,
      ),
    ).toBe(response);
    await Promise.all(waited);
    expect(await response.json()).toEqual({ sent: 2 });
  });
  test('returns the scheduled response without waiting for an automatic provider', async () => {
    const response = Response.json({ sent: 2 });
    let release;
    const pending = new Promise((resolve) => {
      release = resolve;
    });
    const waited = [];
    expect(
      await flushWithOutOfOffice(
        sql,
        services,
        async () => response,
        (promise) => waited.push(promise),
        () => pending,
      ),
    ).toBe(response);
    expect(waited).toHaveLength(1);
    release();
    await Promise.all(waited);
  });
  test('still runs automatic replies after a scheduled exception or failure response', async () => {
    const automatic = vi.fn(async () => undefined);
    const waited = [];
    const waitUntil = (promise) => waited.push(promise);
    const response = await flushWithOutOfOffice(
      sql,
      services,
      async () => {
        throw new Error('scheduled failure');
      },
      waitUntil,
      automatic,
    );
    expect(response.status).toBe(500);
    expect(automatic).toHaveBeenCalledOnce();
    const failure = Response.json({ error: 'Flush failed' }, { status: 500 });
    expect(
      await flushWithOutOfOffice(sql, services, async () => failure, waitUntil, automatic),
    ).toBe(failure);
    expect(automatic).toHaveBeenCalledTimes(2);
    await Promise.all(waited);
  });
});
