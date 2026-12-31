import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { insertUser } from '../../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../../test/database/index.js';
import { handleCommandPlan } from '../src/commandPlan.js';

describe.skipIf(!hasTestDatabase())('planning a command on PostgreSQL', () => {
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;
  beforeAll(async () => {
    db = await createMigratedDatabase('command plan');
    sql = postgres(db.url, { max: 1, onnotice: () => undefined });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });

  it('finds the tasks to move by text with LIKE wildcards in it', async () => {
    const owner = await insertUser(sql);
    await sql`INSERT INTO task_items (user_id, content, kind)
      VALUES (${owner}, 'Send q3_report', 'task'), (${owner}, 'Send q3 report', 'task')`;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          output_text: JSON.stringify({
            kind: 'move_tasks',
            summary: 'Move the report.',
            textFilter: 'q3_report',
            toDate: '2027-01-01',
          }),
        }),
      ),
    );
    const response = await handleCommandPlan(
      sql,
      owner,
      { instruction: 'Move q3_report to Friday', today: '2026-12-29' },
      { OPENAI_API_KEY: 'test-key' },
    );
    const { plan } = await response.json();
    expect(plan.tasks.map((/** @type {any} */ task) => task.content)).toEqual(['Send q3_report']);
  });
});
