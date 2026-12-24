// The delivery ledger's claim/lease state machine on the migrated schema, as
// a complement to deliveryLedger.test.js (which drives whole deliveries):
// racing claims on two connections, lease expiry and the stale claim token,
// the attempts that may be retried, provider-id monotonicity, rejection scrubbing, and the
// table's own constraints.
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { insertMessage, insertThread, insertUser } from '../../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../../test/database/index.js';
import {
  acceptDelivery,
  claimDelivery,
  completeDelivery,
  createDelivery,
  deferDelivery,
} from '../src/deliveryLedger.js';
import { reconcileOutboundDeliveries } from '../src/outbound.js';
import { createScheduledSend } from '../src/scheduled.js';

const OWNER = '11111111-1111-4111-8111-111111111111';
const UPLOAD = '22222222-2222-4222-8222-222222222222';
const payload = { from: 'Cookie <sender@example.com>', to: ['r@example.com'], subject: 'Hi' };
const copy = { recipients: ['r@example.com'], subject: 'Hi', text: 'Body', attachments: [] };

describe.skipIf(!hasTestDatabase())('delivery ledger leases on PostgreSQL', () => {
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;
  const connect = () => postgres(db.url, { max: 1, connection: { statement_timeout: 10000 } });
  beforeAll(async () => {
    db = await createMigratedDatabase('delivery leases');
    sql = connect();
  });
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });
  beforeEach(async () => {
    await sql`TRUNCATE users CASCADE`;
    await insertUser(sql, { id: OWNER });
  });

  /** @param {string} key @param {any} [copyPayload] @param {string | null} [requestId] */
  function intent(key, copyPayload = copy, requestId = null) {
    return createDelivery(sql, OWNER, key, payload, copyPayload, requestId);
  }

  /** @param {string} id */
  async function ledger(id) {
    const [row] = await sql`SELECT * FROM outbound_deliveries WHERE id = ${id}`;
    return row;
  }

  it('lets exactly one of two racing claims send', async () => {
    const row = await intent('immediate-send/race');
    const other = connect();
    try {
      const results = await Promise.allSettled([
        claimDelivery(sql, row),
        claimDelivery(other, row),
      ]);
      const sent = results.filter((result) => result.status === 'fulfilled');
      expect(sent).toHaveLength(1);
      const refused = results.find((result) => result.status === 'rejected');
      expect(/** @type {PromiseRejectedResult} */ (refused).reason).toMatchObject({
        code: 'DELIVERY_PENDING',
      });
    } finally {
      await other.end();
    }
    expect((await ledger(row.id)).attempts).toBe(1);
  });

  it('marks an expired lease uncertain, keeping the late receipt of its holder', async () => {
    const row = await intent('immediate-send/lease');
    const first = (await claimDelivery(sql, row)).row;
    await expect(claimDelivery(sql, row)).rejects.toMatchObject({ code: 'DELIVERY_PENDING' });

    await sql`UPDATE outbound_deliveries SET claimed_at = now() - interval '121 seconds'
      WHERE id = ${row.id}`;
    await expect(claimDelivery(sql, row)).rejects.toMatchObject({ code: 'DELIVERY_UNCERTAIN' });
    // Thrown after commit, so the terminal state is durable.
    expect(await ledger(row.id)).toMatchObject({
      status: 'uncertain',
      attempts: 1,
      claimed_at: null,
      last_error: 'attempt_unconfirmed',
    });

    // A release by the first holder no longer matches; its receipt still counts.
    await deferDelivery(sql, first, 'not_sent');
    expect((await ledger(row.id)).status).toBe('uncertain');
    expect((await acceptDelivery(sql, first, 'provider-1')).status).toBe('accepted');
  });

  it('claims again after an attempt that sent nothing, inside the first window', async () => {
    const row = await intent('immediate-send/not-sent');
    const first = (await claimDelivery(sql, row)).row;
    expect(await deferDelivery(sql, first, 'not_sent')).toBe('sending');
    const second = (await claimDelivery(sql, row)).row;
    expect(second.attempts).toBe(1);
    // The first window is kept: a new claim never extends the 23 hours.
    expect(second.retry_until).toEqual(first.retry_until);
    await deferDelivery(sql, second, 'not_sent');
    await sql`UPDATE outbound_deliveries SET first_attempt_at = now() - interval '24 hours',
      retry_until = now() - interval '1 hour' WHERE id = ${row.id}`;
    await expect(claimDelivery(sql, row)).rejects.toMatchObject({ code: 'DELIVERY_UNCERTAIN' });
    expect((await ledger(row.id)).last_error).toBe('confirmation_window_ended');
  });

  it('keeps the first provider id and refuses a different one', async () => {
    const row = await intent('immediate-send/provider');
    const { row: claimed } = await claimDelivery(sql, row);
    const accepted = await acceptDelivery(sql, claimed, 'provider-1');
    expect(accepted).toMatchObject({ status: 'accepted', provider_id: 'provider-1' });
    // Same id again is a no-op confirmation; accepted_at does not move.
    const again = await acceptDelivery(sql, claimed, 'provider-1');
    expect(again.accepted_at).toEqual(accepted.accepted_at);
    await expect(acceptDelivery(sql, claimed, 'provider-2')).rejects.toThrow(
      'Delivery confirmation could not be recorded',
    );
    expect((await ledger(row.id)).provider_id).toBe('provider-1');
    // With a provider id on record, a claim never sends again.
    expect(await claimDelivery(sql, row)).toMatchObject({ send: false });
  });

  it('scrubs a first-attempt rejection and releases its uploads', async () => {
    await sql`INSERT INTO outbound_attachments (id, user_id, blob_url)
      VALUES (${UPLOAD}, ${OWNER}, 'https://blob.test/file')`;
    const row = await intent('immediate-send/rejected', {
      ...copy,
      attachments: [{ id: UPLOAD, source: 'upload', blob_url: 'https://blob.test/file' }],
    });
    const { row: claimed } = await claimDelivery(sql, row);
    expect(await deferDelivery(sql, claimed, 'rejected')).toBe('rejected');
    expect(await ledger(row.id)).toMatchObject({
      status: 'rejected',
      provider_payload: {},
      copy_payload: {},
    });
    // The deferred FK no longer holds the upload.
    await sql`DELETE FROM outbound_attachments WHERE id = ${UPLOAD}`;
    await expect(claimDelivery(sql, row)).rejects.toMatchObject({ code: 'DELIVERY_REJECTED' });
  });

  it('does not resend a delivery the previous provider left unanswered, payload kept', async () => {
    const row = await intent('immediate-send/legacy-retry');
    await sql`UPDATE outbound_deliveries SET status = 'sending', attempts = 1,
      last_error = 'retry', first_attempt_at = now(),
      retry_until = now() + interval '23 hours' WHERE id = ${row.id}`;
    await expect(claimDelivery(sql, row)).rejects.toMatchObject({ code: 'DELIVERY_UNCERTAIN' });
    expect((await ledger(row.id)).provider_payload).toEqual(payload);
  });

  it('marks the scheduled send sent when its delivery completes', async () => {
    const scheduled = /** @type {any} */ (
      await createScheduledSend(sql, OWNER, {
        recipients: ['r@example.com'],
        subject: 'Hi',
        text: 'Body',
        html: null,
        replyToMessageId: null,
        scheduledFor: new Date().toISOString(),
      })
    );
    await sql`UPDATE scheduled_sends SET status = 'sending', claimed_at = now()
      WHERE id = ${scheduled.id}`;
    const row = await intent(`scheduled-send/${scheduled.id}`);
    const { row: claimed } = await claimDelivery(sql, row);
    const accepted = await acceptDelivery(sql, claimed, 'provider-1');
    const threadId = await insertThread(sql, { user_id: OWNER });
    const messageId = await insertMessage(sql, { user_id: OWNER, thread_id: threadId });
    await completeDelivery(sql, accepted, messageId);

    const [stored] = await sql`SELECT status, sent_message_id, claimed_at, sent_at
      FROM scheduled_sends WHERE id = ${scheduled.id}`;
    expect(stored).toMatchObject({ status: 'sent', sent_message_id: messageId, claimed_at: null });
    expect(stored.sent_at).toEqual(accepted.accepted_at);
    expect(await ledger(row.id)).toMatchObject({ status: 'complete', provider_payload: {} });
  });

  it('reconciles a stale intent, skipping one whose lease is live', async () => {
    const stale = await intent('immediate-send/stale');
    const live = await intent('immediate-send/live');
    await sql`UPDATE outbound_deliveries SET updated_at = now() - interval '1 hour'`;
    await claimDelivery(sql, live);
    const send = vi.fn(async () => ({ status: 'sent', providerId: 'provider-stale' }));
    const services = /** @type {any} */ ({
      env: { EMAIL_FROM: payload.from },
      sendProvider: send,
      indexSentMessages: vi.fn(),
    });
    await reconcileOutboundDeliveries(sql, services);
    expect(send).toHaveBeenCalledTimes(1);
    expect((await ledger(stale.id)).status).toBe('complete');
    expect((await ledger(live.id)).status).toBe('sending');
    expect(services.indexSentMessages).toHaveBeenCalledWith([expect.any(String)]);
  });

  it('enforces one intent per source key and per request id, and paired deadlines', async () => {
    await intent('immediate-send/unique', copy, 'request-1');
    await expect(
      sql`INSERT INTO outbound_deliveries (user_id, source_key, provider_payload, copy_payload)
        VALUES (${OWNER}, 'immediate-send/unique', '{}', '{}')`,
    ).rejects.toMatchObject({ code: '23505' });
    await expect(
      sql`INSERT INTO outbound_deliveries (user_id, source_key, request_id, provider_payload, copy_payload)
        VALUES (${OWNER}, 'immediate-send/other', 'request-1', '{}', '{}')`,
    ).rejects.toMatchObject({ code: '23505' });
    await expect(
      sql`INSERT INTO outbound_deliveries (user_id, source_key, provider_payload, copy_payload, first_attempt_at)
        VALUES (${OWNER}, 'immediate-send/half', '{}', '{}', now())`,
    ).rejects.toMatchObject({ code: '23514' });
    await expect(sql`UPDATE outbound_deliveries SET attempts = -1`).rejects.toMatchObject({
      code: '23514',
    });
  });
});
