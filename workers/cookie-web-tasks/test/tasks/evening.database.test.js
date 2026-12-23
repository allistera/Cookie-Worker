import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMigratedDatabase, hasTestDatabase } from '../../../../test/database/index.js';
import { insertMessage, insertThread, insertUser } from '../../../../test/database/fixtures.js';
import { expectContractResponse } from '../../../../shared/test/contracts.js';
import { eveningReview } from '../../src/tasks/evening.js';
import { updateTaskItem } from '../../src/tasks/taskItems.js';

describe.skipIf(!hasTestDatabase())('Evening Edition', () => {
  const owner = crypto.randomUUID(),
    other = crypto.randomUUID();
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;
  beforeAll(async () => {
    db = await createMigratedDatabase('evening');
    sql = postgres(db.url, { max: 1, onnotice: () => undefined });
    for (const id of [owner, other]) await insertUser(sql, { id });
  });
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });
  const url = new URL('https://example.org/tasks/evening?date=2025-03-30&timeZone=Europe/London');
  const review = async () =>
    expectContractResponse('tasks.evening', await eveningReview(sql, owner, url));
  it('counts only this account within the 23-hour day and omits hidden messages', async () => {
    const thread = await insertThread(sql, { user_id: owner });
    const fields = {
      user_id: owner,
      thread_id: thread,
      is_archived: true,
      archived_at: new Date('2025-03-30T22:59:00Z'),
    };
    const id = await insertMessage(sql, fields);
    await insertMessage(sql, { ...fields, archived_at: new Date('2025-03-30T23:00:00Z') });
    await insertMessage(sql, { ...fields, is_sent: true });
    const hidden = await insertMessage(sql, { ...fields, screening_status: 'blocked' });
    await sql`INSERT INTO commitments(user_id,message_id,quote,status) VALUES
     (${owner},${id},'Promised','open'),(${owner},${hidden},'Hidden','open'),(${owner},${id},'Done','completed')`;
    await sql`INSERT INTO task_activity(user_id,task_id,task_title,action,occurred_at) VALUES
     (${owner},gen_random_uuid(),'A','completed','2025-03-30 00:00Z'),
     (${owner},gen_random_uuid(),'B','completed','2025-03-30 23:00Z'),
     (${other},gen_random_uuid(),'C','completed','2025-03-30 01:00Z')`;
    expect(await review()).toMatchObject({
      completed: 1,
      cleared: 1,
      outstanding: 1,
      reminder: null,
    });
    expect(
      (await eveningReview(sql, owner, new URL('https://example.org/tasks/evening?date=invalid')))
        .status,
    ).toBe(400);
  });
  it('shows a reopened promise even if its linked task was completed', async () => {
    const thread = await insertThread(sql, { user_id: owner });
    const message = await insertMessage(sql, { user_id: owner, thread_id: thread });
    const [promise] =
      await sql`INSERT INTO commitments(user_id,message_id,quote,status,due_on) VALUES
      (${owner},${message},'Send notes','open','2025-04-01') RETURNING id`;
    await sql`INSERT INTO task_items(user_id,content,source_commitment_id,completed_at) VALUES
      (${owner},'Notes',${promise.id},now())`;
    expect((await review()).reminder).toEqual({ title: 'Send notes', date: '2025-04-01' });
  });
  it('prioritises bills, protects existing times and refuses a task changed after review', async () => {
    const [ready, blocked, blocker] =
      await sql`INSERT INTO task_items(user_id,content,due_date) VALUES
     (${owner},'Write notes','2025-03-30'),(${owner},'Wait','2025-03-31'),(${owner},'First',NULL),
     (${owner},'Electricity bill','2025-04-03'),(${other},'Private payment','2025-03-31') RETURNING id`;
    await sql`INSERT INTO task_dependencies(user_id,task_id,blocker_id) VALUES (${owner},${blocked.id},${blocker.id})`;
    await sql`INSERT INTO task_items(user_id,content,due_date,due_time,time_zone) VALUES
     (${owner},'Existing','2025-03-31','09:00','Europe/London'),
     (${owner},'Fixed offset','2025-03-31','15:30','+05:30'),
     (${owner},'Overseas','2025-04-01','00:00','Asia/Tokyo')`;
    const result = await review();
    expect(result.reminder).toEqual({ title: 'Electricity bill', date: '2025-04-03' });
    expect(result.candidates.map((row) => row.id)).toEqual([ready.id]);
    expect(result.reserved).toMatchObject([
      { dueTime: '09:00' },
      { dueDate: '2025-03-31', dueTime: '11:00' },
      { dueDate: '2025-03-31', dueTime: '16:00' },
    ]);
    const plan = {
      dueDate: '2025-03-31',
      dueTime: '10:00',
      timeZone: 'Europe/London',
      ifOpen: true,
      ifUnscheduled: true,
    };
    expect((await updateTaskItem(sql, owner, { ...plan, id: blocked.id }, {})).status).toBe(409);
    expect(
      (await updateTaskItem(sql, owner, { ...plan, id: ready.id, ifDueDate: '2025-03-30' }, {}))
        .status,
    ).toBe(200);
    expect(
      (await updateTaskItem(sql, owner, { ...plan, id: ready.id, dueTime: '11:00' }, {})).status,
    ).toBe(409);
  });
});
