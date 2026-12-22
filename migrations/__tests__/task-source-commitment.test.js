import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { insertMessage, insertThread, insertUser } from '../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../test/database/index.js';

describe.skipIf(!hasTestDatabase())('0147 a task made from a commitment', () => {
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;
  let owner = '';
  let commitment = '';

  beforeAll(async () => {
    db = await createMigratedDatabase('task source commitment');
    sql = postgres(db.url, { max: 1, onnotice: () => undefined });
  });
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });
  beforeEach(async () => {
    await sql`TRUNCATE users CASCADE`;
    owner = await insertUser(sql);
    const thread = await insertThread(sql, { user_id: owner });
    const message = await insertMessage(sql, { user_id: owner, thread_id: thread });
    [{ id: commitment }] = await sql`
      INSERT INTO commitments (user_id, message_id, quote, due_on)
      VALUES (${owner}, ${message}, 'I will send the deck', current_date) RETURNING id`;
  });

  async function task() {
    const [{ id }] = await sql`
      INSERT INTO task_items (user_id, content, source_commitment_id)
      VALUES (${owner}, 'I will send the deck', ${commitment}) RETURNING id`;
    return id;
  }
  const status = async () =>
    (await sql`SELECT status FROM commitments WHERE id = ${commitment}`)[0].status;

  it('completes the commitment when its task is completed', async () => {
    const id = await task();
    await sql`UPDATE task_items SET completed_at = now() WHERE id = ${id}`;
    expect(await status()).toBe('completed');
  });

  it('reopens the commitment when its task is reopened', async () => {
    const id = await task();
    await sql`UPDATE task_items SET completed_at = now() WHERE id = ${id}`;
    await sql`UPDATE task_items SET completed_at = NULL WHERE id = ${id}`;
    expect(await status()).toBe('open');
  });

  it('leaves a dismissed commitment dismissed', async () => {
    const id = await task();
    await sql`UPDATE commitments SET status = 'dismissed' WHERE id = ${commitment}`;
    await sql`UPDATE task_items SET completed_at = now() WHERE id = ${id}`;
    await sql`UPDATE task_items SET completed_at = NULL WHERE id = ${id}`;
    expect(await status()).toBe('dismissed');
  });

  it('reopens only a commitment its task completed', async () => {
    const id = await task();
    await sql`UPDATE commitments SET status = 'completed' WHERE id = ${commitment}`;
    await sql`UPDATE task_items SET completed_at = now() WHERE id = ${id}`;
    await sql`UPDATE task_items SET completed_at = NULL WHERE id = ${id}`;
    expect(await status()).toBe('completed');
  });

  it('completes the commitment when an occurrence of its repeating task is done', async () => {
    const id = await task();
    await sql`UPDATE task_items SET last_occurrence_completed_at = now(),
      due_date = current_date + 1 WHERE id = ${id}`;
    expect(await status()).toBe('completed');
  });

  it('forgets that the task completed it once the commitment is reopened by hand', async () => {
    const id = await task();
    await sql`UPDATE task_items SET completed_at = now() WHERE id = ${id}`;
    await sql`UPDATE commitments SET status = 'open' WHERE id = ${commitment}`;
    await sql`UPDATE commitments SET status = 'completed' WHERE id = ${commitment}`;
    await sql`UPDATE task_items SET completed_at = NULL WHERE id = ${id}`;
    expect(await status()).toBe('completed');
  });

  it('keeps the commitment open when its task is deleted', async () => {
    const id = await task();
    await sql`DELETE FROM task_items WHERE id = ${id}`;
    expect(await status()).toBe('open');
  });

  it('forgets the link when the commitment goes', async () => {
    const id = await task();
    await sql`DELETE FROM commitments WHERE id = ${commitment}`;
    const [row] = await sql`SELECT source_commitment_id FROM task_items WHERE id = ${id}`;
    expect(row.source_commitment_id).toBeNull();
  });

  it('allows one task per commitment', async () => {
    await task();
    await expect(task()).rejects.toMatchObject({
      code: '23505',
      constraint_name: 'task_items_source_commitment_idx',
    });
  });
});
