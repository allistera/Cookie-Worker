import { afterEach, describe, expect, test, vi } from 'vitest';
import { createSendServices } from '../src/worker.js';
import { claimAutoReply, dispatchAutoReply } from '../src/outOfOffice.js';
import { autoReplyDatabase, DELIVERY, FROM, OWNER } from './autoReplyDatabase.js';

// Only the binding is stubbed. It never answers, so each call ends when the
// adapter's own timer gives up, which is what decides the budget under test.
const stallingBinding = () => ({ send: vi.fn(() => new Promise(() => {})) });

/** Lets fake time advance and every promise chain that follows it settle. */
async function elapse(ms) {
  await vi.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 50; i += 1) await Promise.resolve();
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('provider budgets through the production send wiring', () => {
  test('a user send waits 20 seconds for the provider before giving up', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const services = /** @type {any} */ (
      createSendServices(
        /** @type {any} */ ({ EMAIL: stallingBinding() }),
        /** @type {any} */ ({ waitUntil: () => undefined }),
      )
    );

    /** @type {string | null} */
    let outcome = null;
    const send = services
      .sendProvider({ from: FROM, to: ['sender@example.com'], subject: 'Hi', text: 'Hello' })
      .then((/** @type {{status: string}} */ value) => {
        outcome = value.status;
      });
    await elapse(0);
    await elapse(19_999);
    expect(outcome).toBeNull();
    await elapse(1);
    expect(outcome).toBe('uncertain');
    await send;
  });

  test('an automatic reply keeps the 10-second budget', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const EMAIL = stallingBinding();
    const { sql } = autoReplyDatabase();
    const claimed = await claimAutoReply(sql, { id: DELIVERY, user_id: OWNER }, FROM);

    /** @type {string | null} */
    let outcome = null;
    const dispatch = dispatchAutoReply(
      sql,
      claimed,
      /** @type {any} */ ({ env: { EMAIL_FROM: FROM, EMAIL } }),
    ).then((value) => {
      outcome = value;
    });
    await elapse(0);
    await elapse(9_999);
    expect(outcome).toBeNull();
    await elapse(1);
    expect(outcome).toBe('uncertain');
    expect(EMAIL.send).toHaveBeenCalledOnce();
    await dispatch;
  });
});
