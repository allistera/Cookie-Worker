import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { insertUser } from '../../../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../../../test/database/index.js';
import { getTaskProgress, putTaskGoals } from '../../src/tasks/taskActivity.js';

const USER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const TASK = '44444444-4444-4444-8444-444444444444';

describe.skipIf(!hasTestDatabase())('progress queries on PostgreSQL', () => {
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;
  beforeAll(async () => {
    db = await createMigratedDatabase('task progress');
    sql = postgres(db.url, { max: 1 });
  });
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });
  beforeEach(async () => {
    await sql`TRUNCATE users CASCADE`;
    for (const id of [USER, OTHER]) await insertUser(sql, { id });
  });

  it.each(['UTC', 'Europe/London', 'America/New_York', 'Pacific/Kiritimati'])(
    'counts local days and weeks in %s, excluding other owners and future events',
    async (timeZone) => {
      await sql.begin(async (tx) => {
        await tx`INSERT INTO task_activity(user_id, task_id, task_title, action, occurred_at) VALUES
          (${USER}, ${TASK}, 'Task', 'completed', now()),
          (${USER}, ${TASK}, 'Task', 'created', now()),
          (${OTHER}, ${TASK}, 'Task', 'completed', now()),
          (${USER}, ${TASK}, 'Task', 'completed', now() + interval '1 day'),
          (${USER}, ${TASK}, 'Task', 'completed', (date_trunc('day', now() AT TIME ZONE ${timeZone}) AT TIME ZONE ${timeZone}) - interval '1 second'),
          (${USER}, ${TASK}, 'Task', 'completed', (date_trunc('week', now() AT TIME ZONE ${timeZone}) AT TIME ZONE ${timeZone}) - interval '1 second')`;
        const [calendar] =
          await tx`SELECT extract(isodow FROM now() AT TIME ZONE ${timeZone})::integer AS weekday`;
        const url = new URL(`https://x/task-progress?${new URLSearchParams({ timeZone })}`);
        const result = await (await getTaskProgress(/** @type {any} */ (tx), USER, url)).json();
        expect(result.summary).toEqual({ daily: 1, weekly: calendar.weekday > 1 ? 2 : 1 });
        expect(result.goals).toEqual({ daily: 0, weekly: 0 });
        await putTaskGoals(/** @type {any} */ (tx), USER, { daily: 5, weekly: 25 });
        const updated = await (await getTaskProgress(/** @type {any} */ (tx), USER, url)).json();
        expect(updated.goals).toEqual({ daily: 5, weekly: 25 });
        const empty = await (
          await getTaskProgress(
            /** @type {any} */ (tx),
            '33333333-3333-4333-8333-333333333333',
            url,
          )
        ).json();
        expect(empty.summary).toEqual({ daily: 0, weekly: 0 });
        expect(empty.goals).toEqual({ daily: 0, weekly: 0 });
      });
    },
  );
});
