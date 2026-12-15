import process from 'node:process';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { putSenders } from '../../cookie-web-emails/src/senders.js';
import { purgeExpiredSpam } from '../src/spamRetentionSweep.js';

const databaseUrl = process.env.SCREENING_RETENTION_TEST_DATABASE_URL;
if (process.env.CI && !databaseUrl)
  throw new Error(
    'CI must provide the disposable retention database; concurrency coverage may not be skipped',
  );
if (databaseUrl) {
  const url = new URL(databaseUrl);
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    url.pathname !== '/cookie_screening_retention_test' ||
    url.search ||
    url.hash
  )
    throw new Error(
      'Retention tests require the isolated loopback cookie_screening_retention_test database',
    );
}

const OWNER = '11111111-1111-4111-8111-111111111111';
const THREAD = '22222222-2222-4222-8222-222222222222';
const BLOCKED = '33333333-3333-4333-8333-333333333333';
const ALLOWED = '44444444-4444-4444-8444-444444444444';

function connect(applicationName) {
  if (!databaseUrl) throw new Error('Disposable retention database is not configured');
  return postgres(databaseUrl, {
    infer: true,
    max: 1,
    connection: {
      application_name: applicationName,
      search_path: 'screening_retention_fixture',
      statement_timeout: 10000,
    },
  });
}

describe.skipIf(!databaseUrl)('sender blocking versus retention on PostgreSQL', () => {
  /** @type {import('postgres').Sql} */
  let observer;
  beforeAll(async () => {
    observer = connect('screening-retention-observer');
    // Deliberately minimal post-0089 fixture: actual sender/retention handlers
    // execute their own SQL. Migration/trigger/privacy behavior is tested by
    // Cookie-Web's separate actual-0080/0082/0083 PostgreSQL CI fixture.
    await observer.unsafe(`
      CREATE SCHEMA screening_retention_fixture;
      CREATE TABLE users (id uuid PRIMARY KEY, prefs jsonb NOT NULL DEFAULT '{}');
      CREATE TABLE threads (id uuid PRIMARY KEY, user_id uuid REFERENCES users(id),
        ai_summary text, ai_summary_message_id uuid, ai_summary_updated_at timestamptz);
      CREATE TABLE messages (id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id),
        thread_id uuid NOT NULL REFERENCES threads(id), from_address text NOT NULL, from_name text,
        is_sent boolean NOT NULL DEFAULT false, is_deleted boolean NOT NULL DEFAULT false,
        is_archived boolean NOT NULL DEFAULT false, auto_reply_suppressed boolean NOT NULL DEFAULT false,
        screening_status text NOT NULL DEFAULT 'allowed', created_at timestamptz NOT NULL DEFAULT now(),
        sent_at timestamptz NOT NULL DEFAULT now(), search_indexed_at timestamptz);
      CREATE TABLE message_ai (message_id uuid PRIMARY KEY REFERENCES messages(id), spam_verdict text, processed_at timestamptz);
      CREATE TABLE sender_decisions (user_id uuid REFERENCES users(id), address text, decision text,
        updated_at timestamptz DEFAULT now(), PRIMARY KEY(user_id, address));
      -- Same body as migration 0089, resolved through this schema.
      CREATE FUNCTION effective_sender_decision(p_user_id uuid, p_from_address text)
      RETURNS TABLE (address text, decision text) LANGUAGE sql STABLE AS $$
        SELECT d.address, d.decision
        FROM (SELECT lower(btrim(p_from_address)) AS sender) s
        CROSS JOIN LATERAL (SELECT regexp_replace(s.sender, '^.*@', '') AS domain) dm
        JOIN sender_decisions d ON d.user_id = p_user_id
        WHERE d.address = s.sender
           OR (left(d.address, 1) = '@' AND position('@' IN s.sender) > 0 AND (
                 dm.domain = substr(d.address, 2)
                 OR right(dm.domain, length(d.address)) = '.' || substr(d.address, 2)))
        ORDER BY (d.address = s.sender) DESC, length(d.address) DESC
        LIMIT 1
      $$;
      CREATE TABLE browser_notification_events (user_id uuid, message_id uuid);
      CREATE TABLE ntfy_notification_events (user_id uuid, message_id uuid, published_at timestamptz);
    `);
  });
  beforeEach(async () => {
    await observer.unsafe(`TRUNCATE message_ai, messages, threads, users, sender_decisions,
      browser_notification_events, ntfy_notification_events CASCADE`);
    await observer`INSERT INTO users(id) VALUES (${OWNER})`;
    await observer`INSERT INTO threads(id, user_id) VALUES (${THREAD}, ${OWNER})`;
    await observer`INSERT INTO messages(id, user_id, thread_id, from_address) VALUES
      (${BLOCKED}, ${OWNER}, ${THREAD}, 'sender@example.com'),
      (${ALLOWED}, ${OWNER}, ${THREAD}, 'other@example.com')`;
    await observer`INSERT INTO message_ai(message_id, spam_verdict, processed_at) VALUES
      (${BLOCKED}, 'spam', now() - interval '61 days'),
      (${ALLOWED}, 'spam', now() - interval '60 days')`;
  });
  afterAll(async () => {
    if (observer) await observer.end();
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
        { HYPERDRIVE: { connectionString: databaseUrl } },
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
    await observer`INSERT INTO users(id, prefs) VALUES (${SHORT_OWNER}, '{"spamRetentionDays": 7}')`;
    await observer`INSERT INTO threads(id, user_id) VALUES (${SHORT_THREAD}, ${SHORT_OWNER})`;
    await observer`INSERT INTO sender_decisions(user_id, address, decision, updated_at) VALUES
      (${OWNER}, 'sender@example.com', 'blocked', now() - interval '90 days'),
      (${OWNER}, '@late.example', 'blocked', now() - interval '2 days'),
      (${SHORT_OWNER}, 'sender@example.com', 'blocked', now() - interval '90 days')`;
    // BLOCKED arrived just now from a sender blocked long ago; OLD_BLOCK arrived
    // 31 days ago from the same sender; NEW_BLOCK is old mail whose sender was
    // blocked two days ago; HELD is old mail still awaiting a decision.
    await observer`UPDATE messages SET screening_status = 'blocked' WHERE id = ${BLOCKED}`;
    await observer`INSERT INTO messages(id, user_id, thread_id, from_address, screening_status, is_archived, created_at) VALUES
      (${OLD_BLOCK}, ${OWNER}, ${THREAD}, 'Sender@Example.com', 'blocked', true, now() - interval '31 days'),
      (${NEW_BLOCK}, ${OWNER}, ${THREAD}, 'news@mail.late.example', 'blocked', false, now() - interval '200 days'),
      (${HELD}, ${OWNER}, ${THREAD}, 'unknown@example.org', 'held', false, now() - interval '200 days'),
      (${SHORT_BLOCK}, ${SHORT_OWNER}, ${SHORT_THREAD}, 'sender@example.com', 'blocked', false, now() - interval '8 days')`;

    await purgeExpiredSpam(
      { HYPERDRIVE: { connectionString: databaseUrl } },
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
