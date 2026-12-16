import { readFile } from 'node:fs/promises';
import process from 'node:process';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { scanCommitments } from '../../shared/commitments.js';
import { handleCommitments } from '../../workers/cookie-web-messages/src/commitments.js';

const database = process.env.COMMITMENTS_TEST_DATABASE_URL;
if (process.env.CI && !database) throw new Error('CI must provide the commitments test database');
if (database) {
  const url = new URL(database);
  if (
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    url.pathname !== '/cookie_commitments_test'
  )
    throw new Error('Use an isolated local cookie_commitments_test database');
}
const owner = crypto.randomUUID();
const other = crypto.randomUUID();
const thread = crypto.randomUUID();
const refund = "I'll get that refund processed tomorrow.";

describe.skipIf(!database)('commitments on PostgreSQL', () => {
  let sql;
  let created = false;
  beforeAll(async () => {
    sql = postgres(database, { infer: true, max: 1 });
    await sql.unsafe(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF;
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF;
      END $$;
      CREATE TABLE users (id uuid PRIMARY KEY, prefs jsonb);
      CREATE TABLE messages (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid REFERENCES users(id),
        thread_id uuid, is_deleted boolean DEFAULT false, screening_status text DEFAULT 'allowed',
        sent_at timestamptz, created_at timestamptz DEFAULT now(), is_sent boolean DEFAULT false,
        body_text text, snippet text, subject text, from_name text, from_address text, recipients jsonb,
        is_archived boolean DEFAULT true, is_starred boolean DEFAULT false, is_unread boolean DEFAULT false);
      CREATE TABLE message_ai (message_id uuid PRIMARY KEY, spam_verdict text);
      CREATE TABLE api_rate_limits (user_id uuid, scope text, window_start timestamptz, request_count int, updated_at timestamptz, PRIMARY KEY(user_id,scope));
    `);
    created = true;
    await sql`INSERT INTO users (id) VALUES (${owner}),(${other})`;
    const migration = await readFile(new URL('../0128_commitments.sql', import.meta.url), 'utf8');
    await sql.unsafe(migration);
  });
  afterAll(async () => {
    if (created)
      await sql.unsafe(
        'DROP TABLE IF EXISTS commitments,commitment_scans,api_rate_limits,message_ai,messages,users',
      );
    await sql?.end();
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await sql`TRUNCATE messages, message_ai, api_rate_limits CASCADE`;
  });

  async function add(text, values = {}) {
    const [row] =
      await sql`INSERT INTO messages ${sql({ user_id: owner, thread_id: thread, body_text: text, sent_at: new Date(), ...values })} RETURNING id`;
    return row.id;
  }
  async function call(method = 'GET', body = undefined, user = owner) {
    return handleCommitments(
      new Request('https://example.test/messages/commitments', {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
      sql,
      user,
      'key',
    );
  }
  async function list(user = owner) {
    const res = await call('GET', undefined, user);
    return (await res.json()).commitments;
  }
  const scan = () => scanCommitments(sql, owner, 'key', 'gpt-6-luna');
  function mockModel(promises) {
    const mock = vi.fn(async () => Response.json({ output_text: JSON.stringify({ promises }) }));
    vi.stubGlobal('fetch', mock);
    return mock;
  }

  it('scans archived mail once, preserves open promises through replies, closes on confirmation and supports reopening', async () => {
    const id = await add(refund, { sent_at: new Date('2026-06-30T23:30:00Z') });
    await add(refund, { screening_status: 'held' });
    await add(refund, { is_deleted: true });
    await add(refund, { user_id: other });
    const spam = await add(refund);
    await sql`INSERT INTO message_ai VALUES (${spam},'spam')`;
    const mock = mockModel([{ source: 0, quote: refund }]);
    expect(await (await call('POST')).json()).toEqual({ checked: 1, more: false });
    expect(await scan()).toEqual({ checked: 0, more: false });
    expect(mock).toHaveBeenCalledTimes(1);
    const [item] = await list();
    expect(item).toMatchObject({
      status: 'open',
      dueOn: '2026-07-02',
      message: { id, is_sent: false },
    });
    expect(await list(other)).toEqual([]);
    expect((await call('PATCH', { id: item.id, status: 'completed' }, other)).status).toBe(404);

    await add("We're looking into it.");
    mockModel([]);
    await scan();
    expect(await list()).toMatchObject([{ status: 'open' }]);
    const evidence = 'The refund has been processed.';
    await add(evidence);
    mockModel([{ source: 0, quote: refund, completedBy: 1, evidence }]);
    await scan();
    expect(await list()).toMatchObject([{ status: 'completed', autoCompleted: true }]);
    await call('PATCH', { id: item.id, status: 'open' });
    expect(await list()).toMatchObject([{ status: 'open', autoCompleted: false }]);
    await sql`UPDATE messages SET screening_status='blocked' WHERE id=${id}`;
    expect(await list()).toEqual([]);
  });

  it('retries failed extraction, retains manual dismissal and excludes Bcc', async () => {
    await add(refund, {
      is_sent: true,
      recipients: {
        to: [{ address: 'to@example.com' }],
        bcc: [{ address: 'private@example.com' }],
      },
    });
    vi.stubGlobal('fetch', async () => new Response(null, { status: 500 }));
    await expect(scan()).rejects.toThrow();
    mockModel([{ source: 0, quote: refund }]);
    await scan();
    const [item] = await list();
    expect(item.message.is_sent).toBe(true);
    expect(item.message.recipients).not.toHaveProperty('bcc');
    await call('PATCH', { id: item.id, status: 'dismissed' });
    await add('Done!');
    await scan();
    expect(await list()).toMatchObject([{ status: 'dismissed' }]);
  });
});
