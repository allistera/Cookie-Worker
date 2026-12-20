import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { putSenders } from '../../cookie-web-emails/src/senders.js';
import { insertThread, insertUser } from '../../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../../test/database/index.js';
import { purgeExpiredSpam } from '../src/spamRetentionSweep.js';

const OWNER = '11111111-1111-4111-8111-111111111111';
const THREAD = '22222222-2222-4222-8222-222222222222';
const BLOCKED = '33333333-3333-4333-8333-333333333333';
const ALLOWED = '44444444-4444-4444-8444-444444444444';

describe.skipIf(!hasTestDatabase())('sender blocking versus retention on PostgreSQL', () => {
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let observer;

  /** @param {string} applicationName */
  function connect(applicationName) {
    return postgres(db.url, {
      max: 1,
      connection: { application_name: applicationName, statement_timeout: 10000 },
    });
  }

  beforeAll(async () => {
    db = await createMigratedDatabase('spam retention');
    observer = connect('screening-retention-observer');
  });
  beforeEach(async () => {
    await observer`TRUNCATE users CASCADE`;
    await insertUser(observer, { id: OWNER });
    await insertThread(observer, { id: THREAD, user_id: OWNER });
    await observer`INSERT INTO messages(id, user_id, thread_id, from_address, sent_at) VALUES
      (${BLOCKED}, ${OWNER}, ${THREAD}, 'sender@example.com', now()),
      (${ALLOWED}, ${OWNER}, ${THREAD}, 'other@example.com', now())`;
    await observer`INSERT INTO message_ai(message_id, spam_verdict, processed_at) VALUES
      (${BLOCKED}, 'spam', now() - interval '61 days'),
      (${ALLOWED}, 'spam', now() - interval '60 days')`;
  });
  afterAll(async () => {
    if (observer) await observer.end();
    await db?.drop();
  });

  it('keeps mail recoverable when the actual sweep waits behind Block, but still purges allowed spam', async () => {
    const blocker = connect('screening-retention-blocker');
    const locked = Promise.withResolvers();
    const release = Promise.withResolvers();
    let blockerPid = 0;
    // Only delay the commit boundary; do not replace any Block query or lock.
    const pausedBlock = /** @type {any} */ ({
      begin: (callback) =>
        blocker.begin(async (tx) => {
          const response = await callback(tx);
          const [session] = await tx`SELECT pg_backend_pid() AS pid`;
          blockerPid = session.pid;
          locked.resolve(undefined);
          await release.promise;
          return response;
        }),
    });
    const block = putSenders(pausedBlock, OWNER, {
      action: 'block',
      address: 'sender@example.com',
      messageId: BLOCKED,
    });
    // Ensure setup failures surface rather than leaving the ready gate hanging.
    void block.catch((error) => locked.reject(error));
    let sweep = Promise.resolve();
    try {
      await locked.promise;
      let sweepFinished = false;
      sweep = purgeExpiredSpam(
        { HYPERDRIVE: { connectionString: db.url } },
        {
          createSql: () => connect('screening-retention-sweep'),
        },
      ).then(() => {
        sweepFinished = true;
      });
      // Observe a real PostgreSQL lock wait behind this exact Block transaction.
      // No arbitrary sleep can accidentally let the sweep start after commit.
      await vi.waitFor(
        async () => {
          expect(sweepFinished).toBe(false);
          const waiting = await observer`SELECT pid FROM pg_stat_activity
          WHERE datname = current_database() AND application_name = 'screening-retention-sweep'
            AND wait_event_type = 'Lock' AND ${blockerPid} = ANY(pg_blocking_pids(pid))`;
          expect(waiting).toHaveLength(1);
        },
        { timeout: 5000, interval: 20 },
      );
      release.resolve(undefined);
      expect((await block).status).toBe(200);
      await sweep;
      const messages =
        await observer`SELECT id, screening_status, is_deleted FROM messages ORDER BY id`;
      expect(messages).toEqual([
        { id: BLOCKED, screening_status: 'blocked', is_deleted: false },
        { id: ALLOWED, screening_status: 'allowed', is_deleted: true },
      ]);
    } finally {
      release.resolve(undefined);
      await Promise.allSettled([block, sweep]);
      await blocker.end();
    }
  }, 15000);

  it('purges blocked mail once its block is past retention, and leaves held mail alone', async () => {
    const OLD_BLOCK = '55555555-5555-4555-8555-555555555555';
    const NEW_BLOCK = '66666666-6666-4666-8666-666666666666';
    const HELD = '77777777-7777-4777-8777-777777777777';
    const SHORT_OWNER = '88888888-8888-4888-8888-888888888888';
    const SHORT_THREAD = '99999999-9999-4999-8999-999999999999';
    const SHORT_BLOCK = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await observer`DELETE FROM message_ai`;
    await insertUser(observer, { id: SHORT_OWNER, prefs: observer.json({ spamRetentionDays: 7 }) });
    await insertThread(observer, { id: SHORT_THREAD, user_id: SHORT_OWNER });
    await observer`INSERT INTO sender_decisions(user_id, address, decision, updated_at) VALUES
      (${OWNER}, 'sender@example.com', 'blocked', now() - interval '90 days'),
      (${OWNER}, '@late.example', 'blocked', now() - interval '2 days'),
      (${SHORT_OWNER}, 'sender@example.com', 'blocked', now() - interval '90 days')`;
    // BLOCKED arrived just now from a sender blocked long ago; OLD_BLOCK arrived
    // 31 days ago from the same sender; NEW_BLOCK is old mail whose sender was
    // blocked two days ago; HELD is old mail still awaiting a decision.
    await observer`UPDATE messages SET screening_status = 'blocked' WHERE id = ${BLOCKED}`;
    await observer`INSERT INTO messages(id, user_id, thread_id, from_address, is_archived, created_at, sent_at) VALUES
      (${OLD_BLOCK}, ${OWNER}, ${THREAD}, 'Sender@Example.com', true, now() - interval '31 days', now()),
      (${NEW_BLOCK}, ${OWNER}, ${THREAD}, 'news@mail.late.example', false, now() - interval '200 days', now()),
      (${HELD}, ${OWNER}, ${THREAD}, 'unknown@example.org', false, now() - interval '200 days', now()),
      (${SHORT_BLOCK}, ${SHORT_OWNER}, ${SHORT_THREAD}, 'sender@example.com', false, now() - interval '8 days', now())`;
    // The screening trigger decides the status on insert; set the one each
    // message is meant to have, as screening would have.
    await observer`UPDATE messages SET screening_status = 'blocked'
      WHERE id IN (${OLD_BLOCK}, ${NEW_BLOCK}, ${SHORT_BLOCK})`;
    await observer`UPDATE messages SET screening_status = 'held' WHERE id = ${HELD}`;

    await purgeExpiredSpam(
      { HYPERDRIVE: { connectionString: db.url } },
      { createSql: () => connect('screening-retention-sweep') },
    );

    const messages = await observer`SELECT id, is_deleted FROM messages ORDER BY id`;
    expect(messages).toEqual([
      { id: BLOCKED, is_deleted: false },
      { id: ALLOWED, is_deleted: false },
      { id: OLD_BLOCK, is_deleted: true },
      { id: NEW_BLOCK, is_deleted: false },
      { id: HELD, is_deleted: false },
      { id: SHORT_BLOCK, is_deleted: true },
    ]);
  });
});
