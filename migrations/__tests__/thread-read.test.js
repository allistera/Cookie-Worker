import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { insertMessage, insertThread, insertUser } from '../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../test/database/index.js';
import { getMessage, postMessage } from '../../workers/cookie-web-messages/src/messages.js';

const owner = crypto.randomUUID();
const other = crypto.randomUUID();
const FIRST = '2026-12-14T09:00:00.123456Z';
const SECOND = '2026-12-15T09:00:00.123999Z';

describe.skipIf(!hasTestDatabase())('reading a conversation on PostgreSQL', () => {
  let db;
  let sql;
  let thread;
  let first;

  beforeAll(async () => {
    db = await createMigratedDatabase('thread read');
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
    first = await arrive(FIRST);
  });
  afterEach(() => sql`TRUNCATE threads CASCADE`);

  async function arrive(createdAt, values = {}) {
    const id = await insertMessage(sql, {
      user_id: owner,
      thread_id: thread,
      sent_at: createdAt,
      ...values,
    });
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
      INSERT INTO messages (user_id, thread_id, from_address, sent_at, created_at)
      SELECT ${owner}, ${thread}, 'sender@example.com', at, at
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
