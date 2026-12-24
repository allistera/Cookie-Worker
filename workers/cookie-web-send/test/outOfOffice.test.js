import { describe, expect, test, vi } from 'vitest';
import {
  claimAutoReply,
  dispatchAutoReply,
  enqueueAutoReplies,
  flushOutOfOffice,
} from '../src/outOfOffice.js';
import { putOutOfOffice } from '../../cookie-web-emails/src/outOfOffice.js';
import {
  autoReplyDatabase,
  DELIVERY,
  FROM,
  MESSAGE,
  OWNER,
  SETTINGS,
} from './autoReplyDatabase.js';

const candidate = { id: DELIVERY, user_id: OWNER };
const services = (sendAutoReply) =>
  /** @type {any} */ ({ env: { EMAIL_FROM: FROM }, sendAutoReply });

describe('durable automatic reply delivery', () => {
  test('deduplicates repeated arrivals and waits for completed classification', async () => {
    const { sql, state } = autoReplyDatabase({ queued: false });
    state.messages.get(MESSAGE).ai_status = 'pending';
    expect(await enqueueAutoReplies(sql, FROM)).toBe(0);
    state.messages.get(MESSAGE).ai_status = 'completed';
    await Promise.all([enqueueAutoReplies(sql, FROM), enqueueAutoReplies(sql, FROM)]);
    expect(state.deliveries.size).toBe(1);
    expect(await enqueueAutoReplies(sql, FROM)).toBe(0);
  });
  test('concurrent claims reserve one logical send and one quota charge', async () => {
    const { sql, state } = autoReplyDatabase();
    const claims = await Promise.all([
      claimAutoReply(sql, candidate, FROM),
      claimAutoReply(sql, candidate, FROM),
    ]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(state.quota).toBe(1);
    expect(state.deliveries.get(DELIVERY).attempts).toBe(1);
    expect(state.queries[0]).toContain('pg_advisory_xact_lock');
    expect(state.queries.some((q) => q.includes('FOR UPDATE OF m, ai NOWAIT'))).toBe(true);
  });
  test('does not claim later deliveries after the shared background budget is consumed', async () => {
    const { sql, state, newDelivery } = autoReplyDatabase();
    const next = '55555555-5555-4555-8555-555555555555';
    state.deliveries.set(next, newDelivery(next, next));
    const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
    const send = vi.fn(async (_payload, _timeout) => {
      clock.mockReturnValue(20_000);
      return { status: 'sent', providerId: 'provider-1' };
    });
    try {
      await flushOutOfOffice(sql, services(send));
      expect(send).toHaveBeenCalledOnce();
      expect(send.mock.calls[0][1]).toBe(10_000);
      expect(state.deliveries.get(next).attempts).toBe(0);
      expect(state.quota).toBe(1);
    } finally {
      clock.mockRestore();
    }
  });
  test('bounds the provider by remaining time and leaves an expired dispatch recoverable', async () => {
    const { sql, state } = autoReplyDatabase();
    const claimed = await claimAutoReply(sql, candidate, FROM);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(18_000);
    const send = vi.fn(async (_payload, _timeout) => ({ status: 'not_sent', providerId: null }));
    try {
      await dispatchAutoReply(sql, claimed, services(send), 20_000);
      expect(send.mock.calls[0][1]).toBe(2_000);
      state.now = new Date(state.deliveries.get(DELIVERY).next_attempt_at);
      const retry = await claimAutoReply(sql, candidate, FROM);
      clock.mockReturnValue(20_000);
      expect(await dispatchAutoReply(sql, retry, services(send), 20_000)).toBe('deferred');
      expect(send).toHaveBeenCalledOnce();
      expect(state.deliveries.get(DELIVERY).status).toBe('sending');
    } finally {
      clock.mockRestore();
    }
  });
  test('never sends again after a send whose receipt could not be recorded', async () => {
    const { sql, state } = autoReplyDatabase();
    const first = await claimAutoReply(sql, candidate, FROM);
    state.failSentCommit = true;
    const send = vi.fn(async () => ({ status: 'sent', providerId: 'provider-1' }));
    await expect(dispatchAutoReply(sql, first, services(send))).rejects.toThrow('simulated');
    expect(state.deliveries.get(DELIVERY).status).toBe('sending');
    state.failSentCommit = false;
    state.now = new Date(state.now.getTime() + 121_000);
    expect(await claimAutoReply(sql, candidate, FROM)).toBeNull();
    expect(state.deliveries.get(DELIVERY)).toMatchObject({
      status: 'uncertain',
      reason: 'provider_confirmation_required',
    });
    expect(state.senders.get(`${OWNER}/sender@example.com`).blocked).toBe(true);
    expect(send).toHaveBeenCalledOnce();
    expect(state.quota).toBe(1);
  });
  test('stops a reply the previous provider left unanswered', async () => {
    const { sql, state } = autoReplyDatabase();
    await claimAutoReply(sql, candidate, FROM);
    Object.assign(state.deliveries.get(DELIVERY), {
      status: 'pending',
      reason: 'awaiting_confirmation',
      claimed_at: null,
    });
    expect(await claimAutoReply(sql, candidate, FROM)).toBeNull();
    expect(state.deliveries.get(DELIVERY).status).toBe('uncertain');
  });
  test('retries a reply that was certainly not sent without charging quota twice', async () => {
    const { sql, state } = autoReplyDatabase();
    const first = await claimAutoReply(sql, candidate, FROM);
    expect(
      await dispatchAutoReply(
        sql,
        first,
        services(async () => ({ status: 'not_sent', providerId: null })),
      ),
    ).toBe('retried');
    expect(state.quota).toBe(1);
    state.now = new Date(state.deliveries.get(DELIVERY).next_attempt_at);
    const second = await claimAutoReply(sql, candidate, FROM);
    expect(second?.attempts).toBe(2);
    expect(state.quota).toBe(1);
    expect(state.queries.some((q) => q.includes('send_count - 1'))).toBe(false);
  });
  test('moves an interrupted attempt to visible review', async () => {
    const { sql, state } = autoReplyDatabase();
    await claimAutoReply(sql, candidate, FROM);
    state.now = new Date(state.deliveries.get(DELIVERY).retry_until);
    expect(await claimAutoReply(sql, candidate, FROM)).toBeNull();
    expect(state.deliveries.get(DELIVERY).status).toBe('uncertain');
    expect(state.senders.get(`${OWNER}/sender@example.com`).blocked).toBe(true);
  });
  test('enforces four days per normalized sender', async () => {
    const { sql, state, newDelivery } = autoReplyDatabase();
    const claimed = await claimAutoReply(sql, candidate, FROM);
    await dispatchAutoReply(
      sql,
      claimed,
      services(async () => ({ status: 'sent', providerId: 'provider-1' })),
    );
    const id = '55555555-5555-4555-8555-555555555555';
    state.messages.set(id, {
      ...state.messages.get(MESSAGE),
      id,
      created_at: state.now.toISOString(),
    });
    state.deliveries.set(id, newDelivery(id, id));
    expect(await claimAutoReply(sql, { id, user_id: OWNER }, FROM)).toBeNull();
    expect(state.deliveries.get(id).reason).toBe('sender_cooldown');
    state.now = new Date(state.now.getTime() + 4 * 86400_000);
    const later = '66666666-6666-4666-8666-666666666666';
    state.messages.set(later, {
      ...state.messages.get(MESSAGE),
      id: later,
      created_at: state.now.toISOString(),
    });
    state.deliveries.set(later, newDelivery(later, later));
    expect(await claimAutoReply(sql, { id: later, user_id: OWNER }, FROM)).not.toBeNull();
  });
  test('leaves quota-limited work unattempted for the next flush', async () => {
    const { sql, state } = autoReplyDatabase();
    state.quotaAvailable = false;
    expect(await claimAutoReply(sql, candidate, FROM)).toBeNull();
    expect(state.deliveries.get(DELIVERY).first_attempt_at).toBeNull();
    expect(state.senders.size).toBe(0);
  });

  test('does not release an unconfirmed sender just because four days passed before a recovery flush', async () => {
    const { sql, state, newDelivery } = autoReplyDatabase();
    await claimAutoReply(sql, candidate, FROM);
    state.now = new Date(state.now.getTime() + 5 * 86400_000);
    const id = '77777777-7777-4777-8777-777777777777';
    state.messages.set(id, {
      ...state.messages.get(MESSAGE),
      id,
      created_at: state.now.toISOString(),
    });
    state.deliveries.set(id, newDelivery(id, id));
    expect(await claimAutoReply(sql, { id, user_id: OWNER }, FROM)).toBeNull();
    expect(state.deliveries.get(id).reason).toBe('sender_cooldown');
    expect(state.quota).toBe(1);
  });
  test('rechecks disabling and screening between claim and provider dispatch', async () => {
    for (const suppress of [
      (state) => {
        state.users.get(OWNER).settings.enabled = false;
      },
      (state) => {
        state.messages.get(MESSAGE).auto_reply_suppressed = true;
      },
    ]) {
      const { sql, state } = autoReplyDatabase();
      const claimed = await claimAutoReply(sql, candidate, FROM);
      suppress(state);
      const send = vi.fn();
      expect(await dispatchAutoReply(sql, claimed, services(send))).toBe('uncertain');
      expect(send).not.toHaveBeenCalled();
    }
  });
  test('holds no message or classification row lock across the provider call', async () => {
    const { sql, state } = autoReplyDatabase();
    const claimed = await claimAutoReply(sql, candidate, FROM);
    const claimQueries = state.queries.length;
    /** @type {string[]} */
    let duringSend = [];
    const send = vi.fn(async () => {
      duringSend = state.queries.slice(claimQueries);
      return { status: 'sent', providerId: 'provider-1' };
    });
    expect(await dispatchAutoReply(sql, claimed, services(send))).toBe('sent');
    const recheck = duringSend.filter((q) => q.includes('FROM messages m JOIN message_ai'));
    // Suppression is still rechecked inside the dispatch, just without locks
    // that would stall mailbox writes to the inbound message for the call.
    expect(recheck).toHaveLength(1);
    expect(recheck[0]).not.toMatch(/FOR (UPDATE|SHARE|NO KEY UPDATE|KEY SHARE)/);
    // The responder lock and the delivery row lock are what it holds instead.
    expect(duringSend[0]).toContain('pg_advisory_xact_lock');
    expect(
      duringSend.some(
        (q) => q.startsWith('SELECT * FROM out_of_office_deliveries') && q.includes('FOR UPDATE'),
      ),
    ).toBe(true);
  });
  test('End now waits for an underway dispatch and prevents a later one', async () => {
    const { sql, state } = autoReplyDatabase();
    const claimed = await claimAutoReply(sql, candidate, FROM);
    let accepted;
    let started;
    const underway = new Promise((resolve) => {
      started = resolve;
    });
    const send = vi.fn(
      () =>
        new Promise((resolve) => {
          accepted = resolve;
          started();
        }),
    );
    const dispatch = dispatchAutoReply(sql, claimed, services(send));
    await underway;
    let stopped = false;
    const stop = putOutOfOffice(sql, OWNER, { action: 'stop' }).then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    accepted({ status: 'sent', providerId: 'provider-1' });
    await dispatch;
    await stop;
    expect(state.users.get(OWNER).settings.enabled).toBe(false);
    expect(await dispatchAutoReply(sql, claimed, services(send))).toBe('skipped');
    expect(send).toHaveBeenCalledOnce();
  });
  test('an enabled edit cannot send old queued mail under the new text', async () => {
    const { sql, state } = autoReplyDatabase();
    await putOutOfOffice(sql, OWNER, { ...SETTINGS, text: 'Edited reply' });
    expect(await claimAutoReply(sql, candidate, FROM)).toBeNull();
    expect(state.deliveries.get(DELIVERY).status).toBe('suppressed');
    expect(state.deliveries.get(DELIVERY).payload.text).toBe(SETTINGS.text);
  });
});

describe('reply target for forwarded mail', () => {
  test('queues the reply to the From address of Gmail-forwarded mail, not the envelope sender', async () => {
    const { sql, state } = autoReplyDatabase({ queued: false });
    // Gmail forwarding: To names the owner's own address, envelope_to is the
    // alias, and the envelope sender is Gmail's +caf_ rewrite address.
    Object.assign(/** @type {any} */ (state.messages.get(MESSAGE)), {
      from_address: 'alice@example.com',
      envelope_from: 'owner+caf_=alice=example.com@gmail.com',
      envelope_to: 'helloo@allisterantosik.com',
      recipients: { to: [{ address: 'owner@example.com' }], cc: [] },
      headers: [{ key: 'From', value: 'Alice <alice@example.com>' }],
    });
    expect(await enqueueAutoReplies(sql, FROM)).toBe(1);
    const deliveries = [...state.deliveries.values()];
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({
      status: 'pending',
      reason: null,
      recipient: 'alice@example.com',
      payload: { to: ['alice@example.com'] },
    });
  });
});

describe('definite automatic reply rejection', () => {
  test('releases quota and the sender so a later arrival can be sent', async () => {
    const { sql, state, newDelivery } = autoReplyDatabase();
    const claimed = await claimAutoReply(sql, candidate, FROM);
    expect(
      await dispatchAutoReply(
        sql,
        claimed,
        services(async () => ({ status: 'rejected' })),
      ),
    ).toBe('failed');
    expect(state.quota).toBe(0);
    expect(state.senders.size).toBe(0);
    expect(state.deliveries.get(DELIVERY).quota_reserved).toBe(false);
    const next = '55555555-5555-4555-8555-555555555555';
    state.deliveries.set(next, newDelivery(next, MESSAGE));
    expect(await claimAutoReply(sql, { id: next, user_id: OWNER }, FROM)).not.toBeNull();
    expect(state.quota).toBe(1);
  });
  test('retains quota and sender protection after an unanswered attempt', async () => {
    const { sql, state } = autoReplyDatabase();
    const first = await claimAutoReply(sql, candidate, FROM);
    expect(
      await dispatchAutoReply(
        sql,
        first,
        services(async () => ({ status: 'uncertain' })),
      ),
    ).toBe('uncertain');
    expect(state.quota).toBe(1);
    expect(state.senders.size).toBe(1);
  });
  test('frees the reservation when a retry of an unsent reply is rejected', async () => {
    const { sql, state } = autoReplyDatabase();
    const first = await claimAutoReply(sql, candidate, FROM);
    await dispatchAutoReply(
      sql,
      first,
      services(async () => ({ status: 'not_sent' })),
    );
    state.now = new Date(state.now.getTime() + 180_000);
    const second = await claimAutoReply(sql, candidate, FROM);
    expect(
      await dispatchAutoReply(
        sql,
        second,
        services(async () => ({ status: 'rejected' })),
      ),
    ).toBe('failed');
    expect(state.deliveries.get(DELIVERY).quota_reserved).toBe(false);
    expect(state.senders.size).toBe(0);
  });
});
