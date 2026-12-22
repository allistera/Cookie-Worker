import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { insertUser } from '../../../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../../../test/database/index.js';
import {
  deleteHabit,
  listHabits,
  saveHabit,
  setHabitCompletion,
} from '../../src/tasks/taskHabits.js';

const owner = crypto.randomUUID();
const other = crypto.randomUUID();
const draft = {
  name: '  Read  ',
  days: [5, 1, 3],
  startDate: '2026-03-02',
  timeZone: 'America/New_York',
};
const monday = '2026-03-09';
const check = { timeZone: draft.timeZone, date: monday, completed: true, revision: 1 };

/** @param {Response} response */
async function read(response) {
  return /** @type {any} */ (await response.json());
}

describe.skipIf(!hasTestDatabase())('habits', () => {
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;
  beforeAll(async () => {
    db = await createMigratedDatabase('task habits');
    sql = postgres(db.url, { max: 3, onnotice: () => undefined });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-03-10T02:00:00Z')); // Still Monday in New York
  });
  afterAll(async () => {
    vi.useRealTimers();
    await sql?.end();
    await db?.drop();
  });
  beforeEach(async () => {
    await sql`TRUNCATE users CASCADE`;
    for (const id of [owner, other]) await insertUser(sql, { id });
  });

  async function create() {
    const response = await saveHabit(sql, owner, draft);
    expect(response.status).toBe(201);
    return (await read(response)).habit;
  }

  it('keeps one check-in per scheduled day, ordered by local date, independent of tasks', async () => {
    const habit = await create();
    const { id } = habit;
    expect(habit).toMatchObject({
      name: 'Read',
      schedules: [{ from: draft.startDate, days: [1, 3, 5], paused: false }],
      completions: [],
    });
    const results = await Promise.all([1, 2].map(() => setHabitCompletion(sql, owner, id, check)));
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    const old = await setHabitCompletion(sql, owner, id, { ...check, date: '2026-03-06' });
    expect((await read(old)).habit.completions).toEqual(['2026-03-06', monday]);
    for (let i = 0; i < 2; i++) {
      const undo = await setHabitCompletion(sql, owner, id, { ...check, completed: false });
      expect((await read(undo)).habit.completions).toEqual(['2026-03-06']);
    }
    expect((await read(await listHabits(sql, owner))).habits[0].completions).toEqual([
      '2026-03-06',
    ]);
    expect(await sql`SELECT * FROM task_items`).toHaveLength(0);
  });

  it('can pause immediately after checking in without changing the completed day', async () => {
    const { id } = await create();
    await setHabitCompletion(sql, owner, id, check);
    const { habit } = await read(
      await saveHabit(sql, owner, { ...draft, paused: true, revision: 1 }, id),
    );
    expect(habit.schedules.at(-1)).toMatchObject({ from: '2026-03-10', paused: true });
    expect(habit.completions).toEqual([monday]);
    const undo = await setHabitCompletion(sql, owner, id, {
      ...check,
      completed: false,
      revision: 2,
    });
    expect((await read(undo)).habit.completions).toEqual([]);
  });

  it('preserves the original schedule and guards stale writes', async () => {
    const { id } = await create();
    const edit = { ...draft, name: 'Book', days: [2, 4], revision: 1 };
    const { habit } = await read(await saveHabit(sql, owner, edit, id));
    expect(habit.schedules).toEqual([
      { from: draft.startDate, days: [1, 3, 5], paused: false },
      { from: monday, days: [2, 4], paused: false },
    ]);
    expect(habit.name).toBe('Book');
    expect((await saveHabit(sql, owner, edit, id)).status).toBe(409);
    expect((await setHabitCompletion(sql, owner, id, check)).status).toBe(409);
    expect((await deleteHabit(sql, owner, id, check)).status).toBe(409);
    const paused = await read(
      await saveHabit(sql, owner, { ...edit, paused: true, revision: 2 }, id),
    );
    expect(paused.habit.schedules).toHaveLength(2);
    expect((await setHabitCompletion(sql, owner, id, { ...check, revision: 3 })).status).toBe(400);
    expect(
      (await setHabitCompletion(sql, owner, id, { ...check, date: '2026-03-06', revision: 3 }))
        .status,
    ).toBe(200);
    const resumed = await read(await saveHabit(sql, owner, { ...draft, revision: 3 }, id));
    expect(resumed.habit.schedules).toHaveLength(1);
    expect(resumed.habit.completions).toEqual(['2026-03-06']);
  });

  it('isolates owners and cascades only the deleted habit’s check-ins', async () => {
    const { id } = await create();
    await setHabitCompletion(sql, owner, id, check);
    expect((await read(await listHabits(sql, other))).habits).toEqual([]);
    expect((await setHabitCompletion(sql, other, id, { ...check, completed: false })).status).toBe(
      404,
    );
    expect((await saveHabit(sql, other, { ...draft, revision: 1 }, id)).status).toBe(404);
    expect((await deleteHabit(sql, other, id, check)).status).toBe(409);
    expect(await sql`SELECT * FROM task_habit_completions`).toHaveLength(1);
    expect((await deleteHabit(sql, owner, id, check)).status).toBe(200);
    expect(await sql`SELECT * FROM task_habit_completions`).toHaveLength(0);
  });

  it('rejects invalid names, dates, time zones, revisions, future and unscheduled check-ins', async () => {
    const { id } = await create();
    for (const fields of [
      { name: '' },
      { name: 'a'.repeat(101) },
      { days: [] },
      { days: [1, 1] },
      { days: [0] },
      { days: [8] },
      { days: ['1'] },
      { paused: 'no' },
      { timeZone: 'Mars' },
      { startDate: '2026-02-29' },
      { startDate: '2026-03-10' },
    ]) {
      expect((await saveHabit(sql, owner, { ...draft, ...fields })).status).toBe(400);
    }
    for (const fields of [
      { date: '2026-02-27' },
      { date: '2026-03-08' },
      { date: '2026-03-11' },
      { date: '2026-02-29' },
      { timeZone: '' },
      { completed: 1 },
      { revision: 0 },
    ]) {
      expect((await setHabitCompletion(sql, owner, id, { ...check, ...fields })).status).toBe(400);
    }
    expect((await deleteHabit(sql, owner, id, {})).status).toBe(400);
    expect(await sql`SELECT * FROM task_habit_completions`).toHaveLength(0);
  });
});
