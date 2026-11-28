import { describe, expect, test } from 'vitest';
import { HANDLERS, MAX_MOVES_PER_RUN, RunError } from '../src/handlers.js';
import { createMockSql, createTasksService } from './helpers.js';

const identity = { userId: 'user-1', email: 'owner@example.com' };
const NOW = new Date('2026-11-28T00:02:00Z');

/** @param {any} sql @param {any} tasks @param {string} [timeZone] */
function run(sql, tasks, timeZone = 'Europe/London') {
  return HANDLERS.reschedule_overdue.run({ sql, tasks, identity, timeZone, now: NOW });
}

/**
 * The two reads a run makes: how many overdue tasks there are of each kind,
 * then the ones it may move.
 *
 * @param {{id: string, dueDate: string}[]} own
 * @param {{mirrored?: number, waiting?: number}} [counts]
 */
function overdue(own, { mirrored = 0, waiting = own.length } = {}) {
  return createMockSql([[{ mirrored, own: waiting }], own]);
}

/** @param {string} id @param {string} [dueDate] */
const task = (id, dueDate = '2026-11-20') => ({ id, dueDate });

describe('reschedule_overdue', () => {
  test('moves each overdue task to today through the tasks API, as the owner', async () => {
    const sql = overdue([task('task-1', '2026-11-20'), task('task-2', '2026-11-27')]);
    const tasks = createTasksService();

    await expect(run(sql, tasks)).resolves.toBe('Moved 2 overdue tasks to today.');

    // Overdue means due before today where the person is.
    expect(sql.calls[0].values).toEqual(['user-1', '2026-11-28']);
    expect(sql.calls[1].values).toEqual(['user-1', '2026-11-28', MAX_MOVES_PER_RUN]);
    expect(tasks.calls).toEqual([
      {
        identity,
        call: {
          method: 'PATCH',
          path: '/task-items',
          body: { id: 'task-1', dueDate: '2026-11-28', ifDueDate: '2026-11-20', ifOpen: true },
        },
      },
      {
        identity,
        call: {
          method: 'PATCH',
          path: '/task-items',
          body: { id: 'task-2', dueDate: '2026-11-28', ifDueDate: '2026-11-27', ifOpen: true },
        },
      },
    ]);
  });

  test('takes today from the automation’s time zone', async () => {
    const tasks = createTasksService();

    await run(overdue([task('task-1')]), tasks, 'America/Los_Angeles');

    expect(tasks.calls[0].call.body.dueDate).toBe('2026-11-27');
  });

  test('says so when nothing was overdue, without reading any rows', async () => {
    const sql = overdue([]);
    const tasks = createTasksService();

    await expect(run(sql, tasks)).resolves.toBe('Nothing was overdue.');
    expect(sql.calls).toHaveLength(1);
    expect(tasks.calls).toEqual([]);
  });

  test('chooses the tasks it may move before any limit, leaving Todoist mirrors out', async () => {
    // However many mirrors are overdue, they are counted, never fetched: the
    // rows that come back are all tasks this run can move.
    const sql = overdue([task('task-2')], { mirrored: 5000 });
    const tasks = createTasksService();

    await expect(run(sql, tasks)).resolves.toBe(
      'Moved 1 overdue task to today. Left 5000 Todoist tasks as they are.',
    );
    expect(sql.calls[1].text).toMatch(/AND NOT \(t\.todoist_id IS NOT NULL[\s\S]*LIMIT/);
    expect(tasks.calls.map(({ call }) => call.body.id)).toEqual(['task-2']);
  });

  test('says when one Todoist mirror was all there was', async () => {
    await expect(run(overdue([], { mirrored: 1 }), createTasksService())).resolves.toBe(
      'Nothing was overdue. Left 1 Todoist task as it is.',
    );
  });

  test('leaves a task the person re-dated or completed since it was chosen as they left it', async () => {
    // The Tasks Worker answers 409 when ifDueDate or ifOpen no longer holds.
    const sql = overdue([task('redated'), task('gone'), task('task-3')]);
    const tasks = createTasksService(({ body }) => ({
      status: body.id === 'redated' ? 409 : body.id === 'gone' ? 404 : 200,
    }));

    await expect(run(sql, tasks)).resolves.toBe('Moved 1 overdue task to today.');
    expect(tasks.calls).toHaveLength(3);
  });

  test('fails the run, with what it managed, when the tasks API refuses a move', async () => {
    const sql = overdue([task('task-1'), task('task-2')]);
    const tasks = createTasksService(({ body }) => ({ status: body.id === 'task-2' ? 500 : 200 }));

    const failure = await run(sql, tasks).catch((error) => error);
    expect(failure).toBeInstanceOf(RunError);
    expect(failure.message).toBe('Moved 1 task to today; 1 could not be moved.');
  });

  test('moves a bounded number per run and leaves the rest for the next one', async () => {
    const rows = Array.from({ length: MAX_MOVES_PER_RUN }, (_, index) => task(`task-${index}`));
    const tasks = createTasksService();

    await expect(run(overdue(rows, { waiting: MAX_MOVES_PER_RUN + 3 }), tasks)).resolves.toBe(
      `Moved ${MAX_MOVES_PER_RUN} overdue tasks to today. 3 more tasks will move on the next run.`,
    );
    expect(tasks.calls).toHaveLength(MAX_MOVES_PER_RUN);
  });
});
