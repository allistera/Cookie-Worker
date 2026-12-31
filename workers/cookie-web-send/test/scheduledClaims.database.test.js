// The scheduled-send flush against the migrated schema: the claim's
// FOR UPDATE SKIP LOCKED and lease predicates, the per-owner turn order and
// subrequest budget, and the retry/attempt bookkeeping, with only the mail
// provider stubbed. The scheduled-send-flusher Worker reaches this code over
// its SEND binding (POST /send/flush); it holds no SQL of its own.
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { insertUser } from '../../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../../test/database/index.js';
import { createDelivery } from '../src/deliveryLedger.js';
import { claimOutboundEmailQuota, refundOutboundEmailQuota } from '../src/outbound.js';
import {
  cancelScheduledSend,
  createScheduledSend,
  flushDueScheduledSends,
  handleFlush,
} from '../src/scheduled.js';

const ALICE = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';

/** @param {any} [sendProvider] */
function services(
  sendProvider = vi.fn(async (payload) => ({ status: 'sent', providerId: `p-${payload.subject}` })),
) {
  return /** @type {any} */ ({
    env: { EMAIL_FROM: 'Cookie <sender@example.com>' },
    sendProvider,
    readBlob: vi.fn(async () => null),
    indexSentMessages: vi.fn(),
  });
}

describe.skipIf(!hasTestDatabase())('scheduled-send claims on PostgreSQL', () => {
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;
  const connect = () => postgres(db.url, { max: 1, connection: { statement_timeout: 10000 } });
  beforeAll(async () => {
    db = await createMigratedDatabase('scheduled claims');
    sql = connect();
  });
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });
  async function reset() {
    await sql`TRUNCATE users CASCADE`;
    for (const id of [ALICE, BOB]) await insertUser(sql, { id });
  }
  beforeEach(reset);

  /**
   * Runs a body that seeds this minute's quota window. The per-minute
   * quota resets when the minute rolls over, which would change what the
   * claim does, so a run that straddled a minute boundary is discarded and
   * run again from a clean slate (its failure, if any, is not reported).
   * @param {() => Promise<void>} run
   */
  async function inOneMinute(run) {
    const minute = async () =>
      (await sql`SELECT date_trunc('minute', clock_timestamp())::text AS m`)[0].m;
    for (let attempt = 1; ; attempt += 1) {
      const before = await minute();
      /** @type {unknown} */
      let failure = null;
      try {
        await run();
      } catch (error) {
        failure = error;
      }
      if ((await minute()) === before || attempt === 3) {
        if (failure) throw failure;
        return;
      }
      vi.restoreAllMocks();
      await reset();
    }
  }

  /**
   * A row already due: `minutesAgo` before now.
   * @param {string} userId @param {string} subject @param {number} [minutesAgo]
   */
  async function due(userId, subject, minutesAgo = 5) {
    const row = await createScheduledSend(sql, userId, {
      recipients: ['friend@example.com'],
      subject,
      text: 'Body',
      html: null,
      replyToMessageId: null,
      scheduledFor: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
    });
    return String(/** @type {any} */ (row).id);
  }

  /** @param {string} id */
  async function state(id) {
    const [row] = await sql`SELECT status, attempts, claimed_at, retry_at, last_error,
      sent_message_id FROM scheduled_sends WHERE id = ${id}`;
    return row;
  }

  it('sends each due row once when two flushes start together', async () => {
    const ids = [];
    for (let i = 0; i < 4; i += 1) ids.push(await due(ALICE, `A${i}`), await due(BOB, `B${i}`));
    const send = vi.fn(async (payload) => ({ status: 'sent', providerId: `p-${payload.subject}` }));
    const other = connect();
    try {
      const [first, second] = await Promise.all([
        flushDueScheduledSends(sql, services(send)),
        flushDueScheduledSends(other, services(send)),
      ]);
      expect(first.claimed + second.claimed).toBe(ids.length);
      expect(first.sent + second.sent).toBe(ids.length);
    } finally {
      await other.end();
    }
    const subjects = send.mock.calls.map(([sent]) => sent.subject).sort();
    expect(subjects).toEqual(['A0', 'A1', 'A2', 'A3', 'B0', 'B1', 'B2', 'B3']);
    const rows = await sql`SELECT status, count(*)::int FROM scheduled_sends GROUP BY status`;
    expect(rows).toEqual([{ status: 'sent', count: ids.length }]);
    expect(await sql`SELECT id FROM messages`).toHaveLength(ids.length);
  });

  it('claims nothing that a flush still delivering holds, then nothing is sent twice', async () => {
    const ids = [];
    for (let i = 0; i < 3; i += 1) ids.push(await due(ALICE, `A${i}`), await due(BOB, `B${i}`));
    const release = Promise.withResolvers();
    const slow = vi.fn(async (payload) => {
      await release.promise;
      return { status: 'sent', providerId: `p-${payload.subject}` };
    });
    const fast = vi.fn(async (payload) => ({ status: 'sent', providerId: `p-${payload.subject}` }));
    const other = connect();
    try {
      const first = flushDueScheduledSends(sql, services(slow));
      // The first flush has claimed every due row and is inside the
      // provider call for them when the second one runs its claim.
      await expect
        .poll(
          async () => {
            const [{ n }] =
              await other`SELECT count(*)::int AS n FROM scheduled_sends WHERE status = 'sending'`;
            return n === ids.length && slow.mock.calls.length > 0;
          },
          { timeout: 10_000 },
        )
        .toBe(true);
      expect(await flushDueScheduledSends(other, services(fast))).toMatchObject({ claimed: 0 });
      expect(fast).not.toHaveBeenCalled();
      release.resolve(undefined);
      expect(await first).toMatchObject({ claimed: ids.length, sent: ids.length });
    } finally {
      release.resolve(undefined);
      await other.end();
    }
    expect(slow).toHaveBeenCalledTimes(ids.length);
  });

  it('skips rows another transaction holds locked instead of waiting for them', async () => {
    const locked = await due(ALICE, 'Locked');
    const free = await due(ALICE, 'Free');
    const holder = connect();
    const gate = Promise.withResolvers();
    const held = Promise.withResolvers();
    const holding = holder.begin(async (tx) => {
      await tx`SELECT id FROM scheduled_sends WHERE id = ${locked} FOR UPDATE`;
      held.resolve(undefined);
      await gate.promise;
    });
    try {
      await held.promise;
      const summary = await flushDueScheduledSends(sql, services());
      expect(summary).toMatchObject({ claimed: 1, sent: 1 });
      expect((await state(free)).status).toBe('sent');
      expect((await state(locked)).status).toBe('pending');
    } finally {
      gate.resolve(undefined);
      await holding;
      await holder.end();
    }
    expect(await flushDueScheduledSends(sql, services())).toMatchObject({ claimed: 1, sent: 1 });
  });

  it('leaves a row alone until it is due and while its lease is live', async () => {
    const future = await due(ALICE, 'Future', -10);
    const leased = await due(ALICE, 'Leased');
    await sql`UPDATE scheduled_sends SET status = 'sending', claimed_at = now() - interval '14 minutes'
      WHERE id = ${leased}`;
    const svc = services();
    expect(await flushDueScheduledSends(sql, svc)).toMatchObject({ claimed: 0 });
    expect(svc.sendProvider).not.toHaveBeenCalled();
    expect((await state(future)).status).toBe('pending');
    expect((await state(leased)).status).toBe('sending');
  });

  it('reclaims an expired lease, counting the reclaim as an attempt', async () => {
    const id = await due(ALICE, 'Stuck');
    await sql`UPDATE scheduled_sends SET status = 'sending', attempts = 1,
      claimed_at = now() - interval '16 minutes' WHERE id = ${id}`;
    const svc = services();
    expect(await flushDueScheduledSends(sql, svc)).toMatchObject({ claimed: 1, sent: 1 });
    expect(await state(id)).toMatchObject({ status: 'sent', attempts: 2, claimed_at: null });
    expect(svc.sendProvider).toHaveBeenCalledTimes(1);
  });

  it('stops for confirmation, without sending, once a reclaim exhausts the attempts', async () => {
    const id = await due(ALICE, 'Killer');
    await createDelivery(
      sql,
      ALICE,
      `scheduled-send/${id}`,
      { from: 'x', to: ['friend@example.com'] },
      { recipients: ['friend@example.com'], attachments: [] },
      null,
    );
    await sql`UPDATE scheduled_sends SET status = 'sending', attempts = 4,
      claimed_at = now() - interval '16 minutes' WHERE id = ${id}`;
    const svc = services();
    expect(await flushDueScheduledSends(sql, svc)).toMatchObject({ claimed: 1, unconfirmed: 1 });
    expect(svc.sendProvider).not.toHaveBeenCalled();
    expect(await state(id)).toMatchObject({ status: 'uncertain', attempts: 5, claimed_at: null });
    const [ledger] = await sql`SELECT status FROM outbound_deliveries`;
    expect(ledger.status).toBe('uncertain');
    // An uncertain row is never claimed again.
    expect(await flushDueScheduledSends(sql, svc)).toMatchObject({ claimed: 0 });
  });

  it('retries mail the provider turned away after its back-off, as the same delivery', async () => {
    const id = await due(ALICE, 'Flaky');
    const send = vi
      .fn()
      .mockResolvedValueOnce({ status: 'not_sent', providerId: null })
      .mockImplementation(async (payload) => ({
        status: 'sent',
        providerId: `p-${payload.subject}`,
      }));
    const svc = services(send);

    expect(await flushDueScheduledSends(sql, svc)).toMatchObject({ claimed: 1, retried: 1 });
    const retrying = await state(id);
    expect(retrying).toMatchObject({ status: 'pending', attempts: 0, claimed_at: null });
    expect(retrying.retry_at.getTime()).toBeGreaterThan(Date.now() + 14 * 60_000);

    // Not due again until retry_at.
    expect(await flushDueScheduledSends(sql, svc)).toMatchObject({ claimed: 0 });
    await sql`UPDATE scheduled_sends SET retry_at = now() - interval '1 second' WHERE id = ${id}`;
    expect(await flushDueScheduledSends(sql, svc)).toMatchObject({ claimed: 1, sent: 1 });

    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
    expect(await state(id)).toMatchObject({ status: 'sent', attempts: 0 });
    expect(await sql`SELECT id FROM messages`).toHaveLength(1);
  });

  it('stops for confirmation when the provider never answered, and never resends', async () => {
    const id = await due(ALICE, 'Unanswered');
    const send = vi.fn().mockRejectedValue(new Error('provider timeout'));
    const svc = services(send);
    expect(await flushDueScheduledSends(sql, svc)).toMatchObject({ claimed: 1, unconfirmed: 1 });
    expect(await state(id)).toMatchObject({ status: 'uncertain', claimed_at: null });
    await sql`UPDATE scheduled_sends SET retry_at = now() - interval '1 second' WHERE id = ${id}`;
    expect(await flushDueScheduledSends(sql, svc)).toMatchObject({ claimed: 0 });
    expect(send).toHaveBeenCalledOnce();
  });

  it('marks a provider rejection failed and gives its quota slot back', async () => {
    await inOneMinute(async () => {
      const id = await due(ALICE, 'Rejected');
      await sql`INSERT INTO outbound_email_quotas (user_id, window_start, send_count)
        VALUES (${ALICE}, date_trunc('minute', now()), 3)`;
      const send = vi.fn(async () => ({ status: 'rejected', providerId: null }));
      expect(await flushDueScheduledSends(sql, services(send))).toMatchObject({ failed: 1 });
      expect(await state(id)).toMatchObject({ status: 'failed', attempts: 1, claimed_at: null });
      const [quota] =
        await sql`SELECT send_count FROM outbound_email_quotas WHERE user_id = ${ALICE}`;
      expect(quota.send_count).toBe(3);
      // A failed row is never claimed again.
      expect(await flushDueScheduledSends(sql, services(send))).toMatchObject({ claimed: 0 });
      expect(send).toHaveBeenCalledTimes(1);
    });
  });

  // Refunding a minute's only send leaves the window at zero (migration 0141
  // widened the 1..10 CHECK that made this refund fail), and the next claim in
  // the same minute counts up from there.
  it('gives back the only quota slot claimed in a minute', async () => {
    await inOneMinute(async () => {
      await sql`INSERT INTO outbound_email_quotas (user_id, window_start, send_count)
        VALUES (${ALICE}, date_trunc('minute', now()), 1)`;
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      await refundOutboundEmailQuota(sql, ALICE);
      expect(error).not.toHaveBeenCalled();
      const [refunded] =
        await sql`SELECT send_count FROM outbound_email_quotas WHERE user_id = ${ALICE}`;
      expect(refunded.send_count).toBe(0);
      // A refund never goes below zero.
      await refundOutboundEmailQuota(sql, ALICE);
      expect(error).not.toHaveBeenCalled();
      expect(await claimOutboundEmailQuota(sql, ALICE)).toEqual({
        authorized: true,
        quota_claimed: true,
      });
      const [claimed] =
        await sql`SELECT send_count FROM outbound_email_quotas WHERE user_id = ${ALICE}`;
      expect(claimed.send_count).toBe(1);
    });
  });

  it("refunds a rejected scheduled send that was the minute's only send", async () => {
    await inOneMinute(async () => {
      await due(ALICE, 'Only send');
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const send = vi.fn(async () => ({ status: 'rejected', providerId: null }));
      expect(await flushDueScheduledSends(sql, services(send))).toMatchObject({ failed: 1 });
      expect(
        error.mock.calls.some((call) => String(call[0]).includes('refund outbound email quota')),
      ).toBe(false);
      const [quota] =
        await sql`SELECT send_count FROM outbound_email_quotas WHERE user_id = ${ALICE}`;
      expect(quota.send_count).toBe(0);
    });
  });

  it('still refuses a count outside 0..10', async () => {
    for (const count of [-1, 11]) {
      await expect(
        sql`INSERT INTO outbound_email_quotas (user_id, window_start, send_count)
          VALUES (${ALICE}, now(), ${count})`,
      ).rejects.toMatchObject({ code: '23514' });
    }
  });

  it('puts a rate-limited row back for the next minute without spending an attempt', async () => {
    await inOneMinute(async () => {
      const id = await due(ALICE, 'Busy');
      await sql`INSERT INTO outbound_email_quotas (user_id, window_start, send_count)
        VALUES (${ALICE}, date_trunc('minute', now()), 10)`;
      const svc = services();
      expect(await flushDueScheduledSends(sql, svc)).toMatchObject({ claimed: 1, retried: 1 });
      expect(svc.sendProvider).not.toHaveBeenCalled();
      const row = await state(id);
      expect(row).toMatchObject({ status: 'pending', attempts: 0, claimed_at: null });
      // The start of the next minute, when the per-minute window rolls over.
      expect(row.retry_at.getTime()).toBeGreaterThan(Date.now());
      expect(row.retry_at.getTime()).toBeLessThanOrEqual(Date.now() + 60_000);
      expect(row.retry_at.getUTCSeconds()).toBe(0);
    });
  });

  it("claims each owner's oldest row first and stops at the subrequest budget", async () => {
    // Alice's first row costs 19 subrequests (18 attachments); with Bob's
    // row it fills the budget of 20, so Alice's second row waits even
    // though it was scheduled before Bob's.
    const heavy = await due(ALICE, 'Heavy', 30);
    const aliceSecond = await due(ALICE, 'Alice second', 20);
    const bob = await due(BOB, 'Bob', 10);
    await sql`INSERT INTO outbound_attachments (user_id, blob_url)
      SELECT ${ALICE}, 'https://blob.test/' || n FROM generate_series(1, 18) n`;
    await sql`INSERT INTO scheduled_send_attachments
        (scheduled_send_id, outbound_attachment_id, position)
      SELECT ${heavy}, id, (row_number() OVER (ORDER BY blob_url) - 1)::smallint
      FROM outbound_attachments`;

    const summary = await flushDueScheduledSends(sql, services());
    expect(summary.claimed).toBe(2);
    expect((await state(bob)).status).toBe('sent');
    expect(await state(aliceSecond)).toMatchObject({ status: 'pending', claimed_at: null });
    // The heavy row's blobs could not be read: back to pending, nothing spent.
    expect(await state(heavy)).toMatchObject({ status: 'pending', attempts: 0 });

    expect(await flushDueScheduledSends(sql, services())).toMatchObject({ claimed: 1, sent: 1 });
    expect((await state(aliceSecond)).status).toBe('sent');
  });

  it('breaks a scheduled_for tie by id when the budget runs out', async () => {
    const at = new Date(Date.now() - 60_000).toISOString();
    const ids = [];
    for (const subject of ['One', 'Two', 'Three']) {
      const row = await createScheduledSend(sql, ALICE, {
        recipients: ['friend@example.com'],
        subject,
        text: 'Body',
        html: null,
        replyToMessageId: null,
        scheduledFor: at,
      });
      ids.push(String(/** @type {any} */ (row).id));
    }
    // Each row costs 10 (nine attachments), so the budget of 20 takes two.
    await sql`INSERT INTO outbound_attachments (user_id, blob_url)
      SELECT ${ALICE}, 'https://blob.test/' || n FROM generate_series(1, 27) n`;
    await sql`INSERT INTO scheduled_send_attachments
        (scheduled_send_id, outbound_attachment_id, position)
      SELECT (${ids}::uuid[])[(n - 1) / 9 + 1], id, ((n - 1) % 9)::smallint
      FROM (SELECT id, row_number() OVER (ORDER BY blob_url) AS n FROM outbound_attachments) a`;

    expect((await flushDueScheduledSends(sql, services())).claimed).toBe(2);
    // A claimed row whose blobs could not be read is back to pending with a
    // back-off; the unclaimed one was never touched.
    const touched =
      await sql`SELECT id FROM scheduled_sends WHERE retry_at IS NOT NULL ORDER BY id`;
    expect(touched.map((row) => row.id)).toEqual([...ids].sort().slice(0, 2));
  });

  it('refuses to cancel a row a flush has already claimed', async () => {
    const id = await due(ALICE, 'In flight');
    const release = Promise.withResolvers();
    const entered = Promise.withResolvers();
    const send = vi.fn(async (payload) => {
      entered.resolve(undefined);
      await release.promise;
      return { status: 'sent', providerId: `p-${payload.subject}` };
    });
    const other = connect();
    try {
      const flushing = flushDueScheduledSends(other, services(send));
      await entered.promise;
      expect(await cancelScheduledSend(sql, ALICE, id)).toBeNull();
      release.resolve(undefined);
      expect(await flushing).toMatchObject({ sent: 1 });
    } finally {
      release.resolve(undefined);
      await other.end();
    }
    expect((await state(id)).status).toBe('sent');
  });

  it('keeps a failed send for 30 days after it was due, however early it was scheduled', async () => {
    const recent = await due(ALICE, 'Failed yesterday');
    const old = await due(ALICE, 'Failed long ago');
    await sql`UPDATE scheduled_sends SET status = 'failed', created_at = now() - interval '60 days'`;
    await sql`UPDATE scheduled_sends SET scheduled_for = now() - interval '1 day'
      WHERE id = ${recent}`;
    await sql`UPDATE scheduled_sends SET scheduled_for = now() - interval '31 days'
      WHERE id = ${old}`;
    expect((await handleFlush(sql, services())).status).toBe(200);
    const left = await sql`SELECT id FROM scheduled_sends`;
    expect(left.map((row) => String(row.id))).toEqual([recent]);
  });

  it('cancels a pending row, which no flush then claims', async () => {
    const id = await due(ALICE, 'Changed my mind');
    expect(await cancelScheduledSend(sql, ALICE, id)).toMatchObject({ subject: 'Changed my mind' });
    expect(await flushDueScheduledSends(sql, services())).toMatchObject({ claimed: 0 });
    // Only the owner can cancel.
    const theirs = await due(BOB, 'Bob only');
    expect(await cancelScheduledSend(sql, ALICE, theirs)).toBeNull();
  });
});
