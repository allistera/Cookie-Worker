import { readFile } from 'node:fs/promises';
import process from 'node:process';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { handlePrivateNotes } from '../../workers/cookie-web-messages/src/privateNotes.js';

const database = process.env.PRIVATE_NOTES_TEST_DATABASE_URL;
if (process.env.CI && !database) throw new Error('CI must provide the private notes test database');
if (database) {
  const url = new URL(database);
  if (
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    url.pathname !== '/cookie_private_notes_test'
  )
    throw new Error('Use an isolated local cookie_private_notes_test database');
}
const owner = crypto.randomUUID();
const other = crypto.randomUUID();

describe.skipIf(!database)('private notes on PostgreSQL', () => {
  let sql;
  let created = false;
  let thread;
  let first;
  let second;
  let elsewhere;

  beforeAll(async () => {
    sql = postgres(database, { max: 1 });
    await sql.unsafe(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF;
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF;
      END $$;
      CREATE TABLE users (id uuid PRIMARY KEY);
      CREATE TABLE threads (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid REFERENCES users(id));
      CREATE TABLE messages (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid REFERENCES users(id),
        thread_id uuid NOT NULL REFERENCES threads(id) ON DELETE CASCADE);
    `);
    created = true;
    await sql`INSERT INTO users (id) VALUES (${owner}), (${other})`;
    await sql.unsafe(await readFile(new URL('../0129_private_notes.sql', import.meta.url), 'utf8'));
  });
  afterAll(async () => {
    if (created) await sql.unsafe('DROP TABLE IF EXISTS private_notes, messages, threads, users');
    await sql?.end();
  });
  beforeEach(async () => {
    const threads = await sql`
      INSERT INTO threads (user_id) VALUES (${owner}), (${owner}) RETURNING id`;
    thread = threads[0].id;
    const messages = await sql`
      INSERT INTO messages (user_id, thread_id)
      VALUES (${owner}, ${thread}), (${owner}, ${thread}), (${owner}, ${threads[1].id})
      RETURNING id`;
    [first, second, elsewhere] = messages.map(({ id }) => id);
  });
  afterEach(() => sql`TRUNCATE threads CASCADE`);

  function call(method, { query = '', body, user = owner } = {}) {
    return handlePrivateNotes(
      new Request(`https://example.test/messages/notes${query}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
      sql,
      user,
    );
  }
  async function add(body, values = {}) {
    const response = await call('POST', {
      body: { messageId: first, scope: 'message', body, ...values },
    });
    expect(response.status).toBe(201);
    return (await response.json()).note;
  }
  async function notes(messageId = first) {
    return (await (await call('GET', { query: `?messageId=${messageId}` })).json()).notes;
  }

  it('shows message and conversation notes from anywhere in the conversation', async () => {
    const onMessage = await add('  Ask about the price\nbefore Friday ');
    const onThread = await add('Use the new supplier', { scope: 'conversation' });
    expect(onMessage).toMatchObject({
      messageId: first,
      body: 'Ask about the price\nbefore Friday',
    });
    expect(onThread.messageId).toBeNull();
    expect(await notes(first)).toEqual(
      [onMessage, onThread].map((n) => expect.objectContaining(n)),
    );
    expect(await notes(second)).toHaveLength(2);
    expect(await notes(elsewhere)).toEqual([]);
  });

  it('edits and deletes a note, and deleting it twice is fine', async () => {
    const note = await add('Draft');
    const response = await call('PATCH', { body: { id: note.id, body: 'Final' } });
    expect((await response.json()).note).toMatchObject({ id: note.id, body: 'Final' });
    for (let time = 0; time < 2; time += 1)
      expect((await call('DELETE', { query: `?id=${note.id}` })).status).toBe(204);
    expect(await notes()).toEqual([]);
    expect((await call('PATCH', { body: { id: note.id, body: 'Back' } })).status).toBe(404);
  });

  it('keeps another account away from the notes and the mail', async () => {
    const note = await add('Mine');
    const user = other;
    expect((await call('GET', { query: `?messageId=${first}`, user })).status).toBe(404);
    const intrusion = { messageId: first, scope: 'conversation', body: 'Hello' };
    expect((await call('POST', { body: intrusion, user })).status).toBe(404);
    expect((await call('PATCH', { body: { id: note.id, body: 'Yours' }, user })).status).toBe(404);
    await call('DELETE', { query: `?id=${note.id}`, user });
    expect(await notes()).toMatchObject([{ body: 'Mine' }]);
  });

  it('goes with the mail it is about', async () => {
    await add('On the message');
    await add('On the conversation', { scope: 'conversation' });
    await sql`DELETE FROM messages WHERE id = ${first}`;
    expect(await notes(second)).toMatchObject([{ body: 'On the conversation' }]);
    await sql`DELETE FROM threads WHERE id = ${thread}`;
    expect(await sql`SELECT id FROM private_notes`).toHaveLength(0);
  });

  it('accepts the longest note and closes the table to browser roles', async () => {
    expect((await add('🍪'.repeat(5000))).body).toHaveLength(10_000);
    expect((await add('a\u0000b')).body).toBe('ab');
    const [access] = await sql`
      SELECT has_table_privilege('anon', 'private_notes', 'SELECT') AS anon,
             has_table_privilege('authenticated', 'private_notes', 'SELECT') AS authenticated,
             relrowsecurity AS rls FROM pg_class WHERE relname = 'private_notes'`;
    expect(access).toEqual({ anon: false, authenticated: false, rls: true });
  });
});
