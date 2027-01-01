// GET /tasks and POST /tasks reschedule against PostgreSQL: postgres.js
// parses DATE as a JS Date, so due dates must be rendered in SQL.
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { insertUser } from '../../../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../../../test/database/index.js';
import { getTasks, postTasks } from '../../src/tasks/tasks.js';

const USER = crypto.randomUUID();
const DAY = '2026-03-02';

describe.skipIf(!hasTestDatabase())('GET /tasks due dates on PostgreSQL', () => {
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;

  beforeAll(async () => {
    db = await createMigratedDatabase('today due dates');
    sql = postgres(db.url, { max: 1, onnotice: () => undefined });
    await insertUser(sql, { id: USER });
  });
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });

  it('returns YYYY-MM-DD due dates, including a gathered task with no date', async () => {
    const [gathered] = await sql`
      INSERT INTO tasks (user_id, source, external_id, content, due_date)
      VALUES (${USER}, 'email', 'mail-1', 'Reply to Ana', ${DAY})
      RETURNING id`;
    const [undated] = await sql`
      INSERT INTO tasks (user_id, source, external_id, content, due_date)
      VALUES (${USER}, 'email', 'mail-2', 'Follow up', NULL)
      RETURNING id`;
    const [item] = await sql`
      INSERT INTO task_items (user_id, content, due_date)
      VALUES (${USER}, 'Book trains', ${DAY})
      RETURNING id`;

    const response = await getTasks(
      sql,
      USER,
      new URL(`https://cookie-web-tasks.example/tasks?date=${DAY}`),
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    const byId = Object.fromEntries(body.tasks.map((/** @type {any} */ task) => [task.id, task]));

    expect(byId[gathered.id].due_date).toBe(DAY);
    expect(byId[item.id].due_date).toBe(DAY);
    expect(byId[undated.id].due_date).toBeNull();
    for (const task of body.tasks) {
      expect(task.due_date === null || /^\d{4}-\d{2}-\d{2}$/.test(task.due_date)).toBe(true);
    }
  });

  it('returns a YYYY-MM-DD due date after rescheduling a gathered task', async () => {
    const [gathered] = await sql`
      INSERT INTO tasks (user_id, source, external_id, content, due_date)
      VALUES (${USER}, 'email', 'mail-3', 'Send the deck', ${DAY})
      RETURNING id`;

    const response = await postTasks(
      sql,
      USER,
      { id: gathered.id, action: 'reschedule', due_date: '2026-03-05' },
      {},
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      task: { id: gathered.id, due_date: '2026-03-05' },
    });
  });
});
