import { readFile } from 'node:fs/promises';
import process from 'node:process';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { putEmailExpiry } from '../../workers/cookie-web-emails/src/emailExpiry.js';
import { purgeExpiredEmails } from '../../workers/mail-app-ingest/src/emailExpirySweep.js';
import { getMessage, postMessage } from '../../workers/cookie-web-messages/src/messages.js';

const database = process.env.THREAD_READ_TEST_DATABASE_URL;
if (process.env.CI && !database) throw new Error('CI must provide the thread read test database');
if (database) {
  const url = new URL(database);
  if (
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    url.pathname !== '/cookie_thread_read_test'
  )
    throw new Error('Use an isolated local cookie_thread_read_test database');
}
const owner = crypto.randomUUID();
const other = crypto.randomUUID();
const FIRST = '2026-12-14T09:00:00.123456Z';
const SECOND = '2026-12-15T09:00:00.123999Z';

describe.skipIf(!database)('reading a conversation on PostgreSQL', () => {
  let sql;
  let created = false;
  let thread;
  let first;

  beforeAll(async () => {
    sql = postgres(database, { max: 1 });
    await sql.unsafe(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF;
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF;
      END $$;
      CREATE TABLE users (id uuid PRIMARY KEY, prefs jsonb NOT NULL DEFAULT '{}');
      CREATE TABLE threads (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid REFERENCES users(id),
        is_muted boolean NOT NULL DEFAULT false, ai_summary text, ai_summary_message_id uuid);
      CREATE TABLE messages (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid REFERENCES users(id),
        thread_id uuid NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        from_name text, from_address text, subject text, snippet text, body_html text, body_text text,
        is_starred boolean DEFAULT false, is_archived boolean DEFAULT false,
        scheduled_for timestamptz, category_id uuid,
        headers jsonb, screening_status text NOT NULL DEFAULT 'allowed',
        sent_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
        is_sent boolean NOT NULL DEFAULT false, is_deleted boolean NOT NULL DEFAULT false);
      CREATE TABLE email_categories (id uuid PRIMARY KEY, user_id uuid, name text);
      CREATE TABLE labels (id uuid PRIMARY KEY, user_id uuid, name text);
      CREATE TABLE message_labels (label_id uuid, message_id uuid);
      CREATE TABLE message_ai (message_id uuid PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
        status text, spam_verdict text, priority text);
      ALTER TABLE messages ADD COLUMN search_indexed_at timestamptz DEFAULT now();
      CREATE TABLE attachments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), message_id uuid,
        filename text, content_type text, size_bytes bigint, blob_url text);
    `);
    created = true;
    await sql`INSERT INTO users (id) VALUES (${owner}), (${other})`;
    const migration = new URL('../0130_thread_read_through.sql', import.meta.url);
    await sql.unsafe(await readFile(migration, 'utf8'));
  });
  afterAll(async () => {
    if (created)
      await sql.unsafe(`DROP TABLE IF EXISTS labels, message_labels, email_categories, message_ai, attachments, messages, threads, users;
        DROP FUNCTION IF EXISTS stamp_message_released_at()`);
    await sql?.end();
  });
  beforeEach(async () => {
    [{ id: thread }] = await sql`INSERT INTO threads (user_id) VALUES (${owner}) RETURNING id`;
    first = await arrive(FIRST);
  });
  afterEach(() => sql`TRUNCATE threads CASCADE`);

  async function arrive(createdAt, values = {}) {
    const row = { user_id: owner, thread_id: thread, sent_at: createdAt, ...values };
    const [{ id }] = await sql`
      INSERT INTO messages ${sql(row)} RETURNING id`;
    await sql`UPDATE messages SET created_at = ${createdAt}::text::timestamptz WHERE id = ${id}`;
    return id;
  }
  async function open(id = first) {
    return (await getMessage(sql, owner, id, { deferCalendar: true })).json();
  }
  function read(read_through, { id = first, user = owner } = {}) {
    return postMessage(sql, user, { id, action: 'read_thread', read_through }, {});
  }
  const readThrough = async () => (await open()).thread_read_through;

  it('uses the same owner-specific expiry in the reader and the scheduled soft delete', async () => {
    const days = { codes: 1, links: 3, promotions: 7 };
    const save = (emailExpiry) => putEmailExpiry(sql, owner, { emailExpiry });
    const sweep = () =>
      purgeExpiredEmails(
        { HYPERDRIVE: { connectionString: database } },
        { createSql: () => postgres(database, { max: 1 }) },
      );
    const past = new Date(Date.now() - 10 * 86400000).toISOString();
    const code = await arrive(past, { subject: 'Your verification code' });
    const promo = await arrive(past, {
      subject: 'Flash sale',
      headers: sql.json([{ key: 'List-Unsubscribe' }]),
    });
    const link = await arrive(past, { subject: 'Your sign-in link' });
    const keep = await arrive(past, { subject: 'Your login code', is_starred: true });
    const receipt = await arrive(past, { subject: 'Receipt for your flash sale purchase' });
    const ordinary = await arrive(past, { subject: 'Your project update' });
    await sql`INSERT INTO message_ai SELECT id, 'completed', 'inbox', 'normal' FROM messages`;
    expect((await open(code)).expires_at).toBeNull();
    await putEmailExpiry(sql, other, { emailExpiry: days });
    expect((await open(code)).expires_at).toBeNull();
    expect((await save(days)).status).toBe(200);
    for (const [id, duration] of [
      [code, 1],
      [link, 3],
      [promo, 7],
    ]) {
      const date = Date.parse((await open(id)).expires_at);
      expect(Math.abs(date - Date.now() - duration * 86400000)).toBeLessThan(30000);
    }
    for (const id of [keep, receipt, ordinary]) expect((await open(id)).expires_at).toBeNull();
    await sweep();
    expect((await open(code)).id).toBe(code);
    await sql`UPDATE users SET prefs = jsonb_set(prefs, '{emailExpiry,codes,since}',
      to_jsonb(extract(epoch FROM now() - interval '2 days'))) WHERE id = ${owner}`;
    await save({ ...days, links: 0 });
    expect((await open(link)).expires_at).toBeNull();
    await sweep();
    const removed = await sql`SELECT id, search_indexed_at FROM messages WHERE is_deleted`;
    expect(removed).toEqual([{ id: code, search_indexed_at: null }]);
    await sql`UPDATE users SET prefs = '{}'`;
  });

  it('starts unread and keeps the exact arrival time it is given', async () => {
    const before = await open();
    expect(before.thread_read_through).toBeNull();
    expect(before.thread.map((message) => message.received_at)).toEqual([FIRST]);

    const response = await read(FIRST);
    expect(await response.json()).toEqual({ thread: { id: thread, read_through: FIRST } });
    expect(await readThrough()).toBe(FIRST);
  });

  it('leaves a later arrival new, whatever date its sender put on it', async () => {
    await read(FIRST);
    const late = await arrive(SECOND, { sent_at: '2020-01-01T00:00:00Z' });
    const body = await open(late);
    const unseen = body.thread.filter((message) => message.received_at > body.thread_read_through);
    expect(unseen.map((message) => message.id)).toEqual([late]);
  });

  it('keeps a late arrival with an old date in a conversation over the limit', async () => {
    await sql`
      INSERT INTO messages (user_id, thread_id, sent_at, created_at)
      SELECT ${owner}, ${thread}, at, at
      FROM generate_series(1, 60) n, LATERAL (SELECT ${FIRST}::text::timestamptz + n * interval '1 minute' AS at) t`;
    const before = await open();
    expect(before.thread).toHaveLength(50);
    await read(before.thread.at(-1).received_at);
    const late = await arrive(SECOND, { sent_at: '2020-01-01T00:00:00Z' });
    const { thread: shown } = await open();
    expect(shown).toHaveLength(50);
    expect(shown[0]).toMatchObject({ id: late, received_at: SECOND });
  });

  it('counts mail released from screening as new, though it was stored earlier', async () => {
    const held = await arrive(FIRST, { screening_status: 'held' });
    await arrive(SECOND);
    await read(SECOND);
    await sql`UPDATE messages SET screening_status = 'blocked' WHERE id = ${held}`;
    expect((await open()).thread.map((message) => message.id)).not.toContain(held);

    await sql`UPDATE messages SET screening_status = 'allowed'`;
    const body = await open();
    const unseen = body.thread.filter((message) => message.received_at > body.thread_read_through);
    expect(unseen.map((message) => message.id)).toEqual([held]);
    await read(unseen[0].received_at);
    expect(await readThrough()).toBe(unseen[0].received_at);
  });

  it('never moves back, nor past the present', async () => {
    await read(SECOND);
    await read(FIRST);
    expect(await readThrough()).toBe(SECOND);
    await read('2999-01-01T00:00:00.000000Z');
    expect(Date.parse(await readThrough())).toBeLessThanOrEqual(Date.now() + 60_000);
  });

  it('keeps another account away from the mark', async () => {
    expect((await read(FIRST, { user: other })).status).toBe(404);
    expect(await readThrough()).toBeNull();
  });
});
