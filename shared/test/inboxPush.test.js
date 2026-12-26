import { describe, expect, test, vi } from 'vitest';
import { normalizeInboxPayload, pushInboxPing } from '../inboxPush.js';

const USER_ID = '11111111-1111-1111-1111-111111111111';
const EVENT_ID = '22222222-2222-2222-2222-222222222222';

describe('normalizeInboxPayload', () => {
  test('accepts valid ops with and without event_id', () => {
    expect(normalizeInboxPayload({ op: 'INSERT' })).toEqual({ op: 'INSERT' });
    expect(normalizeInboxPayload({ op: 'UPDATE', event_id: null })).toEqual({ op: 'UPDATE' });
    expect(normalizeInboxPayload({ op: 'DELETE', extra: 'dropped' })).toEqual({ op: 'DELETE' });
    expect(normalizeInboxPayload({ op: 'REMINDER', event_id: EVENT_ID })).toEqual({
      op: 'REMINDER',
      event_id: EVENT_ID,
    });
  });

  test('rejects unknown ops and invalid event ids', () => {
    expect(normalizeInboxPayload({ op: 'UNKNOWN' })).toBeNull();
    expect(normalizeInboxPayload(null)).toBeNull();
    expect(normalizeInboxPayload({ op: 'INSERT', event_id: 'not-a-uuid' })).toBeNull();
  });
});

describe('pushInboxPing', () => {
  test('calls INBOX_PUSH.push with normalized payload', async () => {
    const push = vi.fn(async () => true);
    const ok = await pushInboxPing({ INBOX_PUSH: { push } }, USER_ID, {
      op: 'INSERT',
      event_id: EVENT_ID,
    });
    expect(ok).toBe(true);
    expect(push).toHaveBeenCalledWith(USER_ID, { op: 'INSERT', event_id: EVENT_ID });
  });

  test('no-ops cleanly when binding is absent or inputs are invalid', async () => {
    const push = vi.fn(async () => true);
    expect(await pushInboxPing({}, USER_ID, { op: 'UPDATE' })).toBe(false);
    expect(await pushInboxPing({ INBOX_PUSH: { push } }, 'bad-id', { op: 'UPDATE' })).toBe(false);
    expect(
      await pushInboxPing({ INBOX_PUSH: { push } }, USER_ID, /** @type {any} */ ({ op: 'NOPE' })),
    ).toBe(false);
    expect(push).not.toHaveBeenCalled();
  });

  test('swallows RPC errors without throwing', async () => {
    const push = vi.fn(async () => {
      throw new Error('service unavailable');
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await pushInboxPing({ INBOX_PUSH: { push } }, USER_ID, { op: 'UPDATE' })).toBe(false);
      expect(log).toHaveBeenCalledOnce();
    } finally {
      log.mockRestore();
    }
  });
});
