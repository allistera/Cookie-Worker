import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMigratedDatabase, hasTestDatabase } from '../../../test/database/index.js';
import { insertMessage, insertThread, insertUser } from '../../../test/database/fixtures.js';
import { listReadLater, removeReadLater, saveReadLater } from '../src/readLater.js';

describe.skipIf(!hasTestDatabase())('Read Later on PostgreSQL', () => {
  const owner = crypto.randomUUID();
  const other = crypto.randomUUID();
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;
  beforeAll(async () => {
    db = await createMigratedDatabase('read later');
    sql = postgres(db.url, { max: 2, onnotice: () => undefined });
    await insertUser(sql, { id: owner });
    await insertUser(sql, { id: other });
  });
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });

  async function issue() {
    return insertMessage(sql, {
      user_id: owner,
      thread_id: await insertThread(sql, { user_id: owner }),
      from_name: 'Daily Bites',
      subject: 'An old issue',
      sent_at: new Date('2024-01-03T10:00:00Z'),
      is_archived: true,
      is_unread: true,
      screening_status: 'allowed',
    });
  }
  async function list(params = {}, user = owner) {
    return (await listReadLater(sql, user, new URLSearchParams(params))).json();
  }

  it('saves individual links and their issue independently without changing the mail', async () => {
    const messageId = await issue();
    const newsletter = await (await saveReadLater(sql, owner, { messageId })).json();
    const article = { messageId, url: 'https://example.com/a?' + 'a'.repeat(4000), title: 'A' };
    const [a, b] = await Promise.all([
      saveReadLater(sql, owner, article),
      saveReadLater(sql, owner, article),
    ]);
    const { item } = await a.json();
    expect(item).toMatchObject(article);
    expect(await b.json()).toEqual({ item });
    await saveReadLater(sql, owner, { ...article, url: 'https://example.com/b', title: 'B' });
    const result = await list({ messages: messageId });
    expect(result.items).toHaveLength(3);
    expect(result.items).toContainEqual({
      ...newsletter.item,
      sender: 'Daily Bites',
      subject: 'An old issue',
    });
    expect(await list({ messages: crypto.randomUUID() })).toMatchObject({ items: [] });
    expect(await list({}, other)).toMatchObject({ items: [] });
    expect((await saveReadLater(sql, other, article)).status).toBe(404);
    await removeReadLater(sql, other, item.id);
    expect((await list()).items).toHaveLength(3);
    await removeReadLater(sql, owner, item.id);
    await removeReadLater(sql, owner, item.id);
    expect((await list()).items.map((entry) => entry.url).sort()).toEqual([
      '',
      'https://example.com/b',
    ]);
    const [row] = await sql`SELECT is_archived, is_unread FROM messages WHERE id = ${messageId}`;
    expect(row).toEqual({ is_archived: true, is_unread: true });
    await sql`UPDATE messages SET is_deleted = true WHERE id = ${messageId}`;
    expect((await list()).items).toHaveLength(0);
    expect((await saveReadLater(sql, owner, article)).status).toBe(404);
    await sql`DELETE FROM messages WHERE id = ${messageId}`;
    expect(await sql`SELECT id FROM read_later WHERE message_id = ${messageId}`).toHaveLength(0);
  });

  it('pages tied timestamps without duplicates even if the cursor item is removed', async () => {
    const id = await issue();
    await sql`INSERT INTO read_later(user_id, message_id, url)
      SELECT ${owner}, ${id}, 'https://example.org/' || n FROM generate_series(1, 53) AS n`;
    const first = await list({ messages: id });
    expect(first.items).toHaveLength(50);
    await removeReadLater(sql, owner, first.items[49].id);
    const rest = await list({ messages: id, cursor: first.nextCursor });
    expect(rest.nextCursor).toBeNull();
    expect(rest.items).toHaveLength(3);
    expect(new Set([...first.items, ...rest.items].map((item) => item.id)).size).toBe(53);
  });
});
