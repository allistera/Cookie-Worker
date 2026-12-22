import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMigratedDatabase, hasTestDatabase } from '../../../test/database/index.js';
import { insertMessage, insertThread, insertUser } from '../../../test/database/fixtures.js';
import { handleCommitments } from '../src/commitments.js';

describe.skipIf(!hasTestDatabase())('commitments list on PostgreSQL', () => {
  const owner = crypto.randomUUID();
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;
  beforeAll(async () => {
    db = await createMigratedDatabase('commitments list');
    sql = postgres(db.url, { max: 1, onnotice: () => undefined });
    await insertUser(sql, { id: owner });
  });
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });

  it('names the task a commitment was made into, and forgets it when the task goes', async () => {
    const message = await insertMessage(sql, {
      user_id: owner,
      thread_id: await insertThread(sql, { user_id: owner }),
      screening_status: 'allowed',
    });
    const [{ id }] = await sql`
      INSERT INTO commitments (user_id, message_id, quote, due_on)
      VALUES (${owner}, ${message}, 'I will send it', '2026-03-04') RETURNING id`;
    const list = async () =>
      (await (await handleCommitments(new Request('https://x/'), sql, owner, '')).json())
        .commitments;
    expect((await list())[0].taskId).toBeNull();
    const [task] = await sql`
      INSERT INTO task_items (user_id, content, source_commitment_id)
      VALUES (${owner}, 'I will send it', ${id}) RETURNING id`;
    expect((await list())[0].taskId).toBe(task.id);
    await sql`DELETE FROM task_items WHERE id = ${task.id}`;
    expect((await list())[0]).toMatchObject({ taskId: null, status: 'open' });
  });
});
