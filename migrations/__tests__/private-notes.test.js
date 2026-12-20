import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { insertMessage, insertThread, insertUser } from '../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../test/database/index.js';
import { handlePrivateNotes } from '../../workers/cookie-web-messages/src/privateNotes.js';

const owner = crypto.randomUUID();
const other = crypto.randomUUID();

describe.skipIf(!hasTestDatabase())('private notes on PostgreSQL', () => {
  let db;
  let sql;
  let thread;
  let first;
  let second;
  let elsewhere;

  beforeAll(async () => {
    db = await createMigratedDatabase('private notes');
    sql = postgres(db.url, { max: 1 });
    await insertUser(sql, { id: owner });
    await insertUser(sql, { id: other });
  });
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });
  beforeEach(async () => {
    thread = await insertThread(sql, { user_id: owner });
    const another = await insertThread(sql, { user_id: owner });
    first = await insertMessage(sql, { user_id: owner, thread_id: thread });
    second = await insertMessage(sql, { user_id: owner, thread_id: thread });
    elsewhere = await insertMessage(sql, { user_id: owner, thread_id: another });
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
