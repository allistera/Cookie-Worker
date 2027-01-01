import { describe, expect, it, vi } from 'vitest';
import {
  batchCompleteTaskItems,
  createTaskItem,
  deleteTaskItem,
  getTaskItems,
  MAX_TREE_TASKS,
  reorderTaskItems,
  updateTaskItem,
} from '../../src/tasks/taskItems.js';
import { createMockSql } from '../helpers.js';

const USER_ID = '99999999-9999-9999-9999-999999999999';
const ITEM_ID = '11111111-1111-4111-8111-111111111111';
const PROJECT_ID = '22222222-2222-4222-8222-222222222222';

const url = (query) => new URL(`https://example.test/task-items${query}`);

describe('GET /task-items', () => {
  it('lists a project, oldest first, hiding completed tasks', async () => {
    const sql = createMockSql([[{ id: ITEM_ID, projectId: PROJECT_ID, content: 'Ship it' }]]);

    const response = await getTaskItems(sql, USER_ID, url(`?project=${PROJECT_ID}`));

    expect(response.status).toBe(200);
    expect((await response.json()).items).toHaveLength(1);
    expect(sql.calls[0].text).toContain('FROM task_items t');
    // Arranged order first (drag and drop), creation order as the tiebreak.
    expect(sql.calls[0].text).toContain('t.position ASC, t.created_at ASC');
    expect(sql.calls[0].text).toContain('t.position, t.today_position AS "todayPosition"');
    expect(sql.calls[0].values).toEqual([
      USER_ID,
      false,
      null,
      USER_ID,
      null,
      false,
      PROJECT_ID,
      false,
      false,
      false,
    ]);
  });

  // Inbox is a rule, not a row: it means "belongs to no project".
  it('treats project=inbox as project_id IS NULL', async () => {
    const sql = createMockSql([[]]);
    await getTaskItems(sql, USER_ID, url('?project=inbox'));

    expect(sql.calls[0].values).toEqual([
      USER_ID,
      false,
      null,
      USER_ID,
      null,
      true,
      null,
      false,
      false,
      false,
    ]);
    expect(sql.calls[0].values).not.toContain('inbox');
  });

  it('includes completed tasks when asked', async () => {
    const sql = createMockSql([[]]);
    await getTaskItems(sql, USER_ID, url('?project=inbox&completed=1'));

    expect(sql.calls[0].values).toEqual([
      USER_ID,
      false,
      null,
      USER_ID,
      null,
      true,
      null,
      true,
      false,
      false,
    ]);
  });

  it('400s a project that is neither a uuid nor inbox', async () => {
    const sql = createMockSql([]);
    const response = await getTaskItems(sql, USER_ID, url('?project=nonsense'));
    expect(response.status).toBe(400);
  });
});

describe('POST /task-items', () => {
  it('creates a task in a project', async () => {
    const sql = createMockSql([
      [{ id: PROJECT_ID }],
      [{ id: ITEM_ID, projectId: PROJECT_ID, content: 'Ship it' }],
    ]);

    const response = await createTaskItem(sql, USER_ID, {
      content: 'Ship it',
      projectId: PROJECT_ID,
    });

    expect(response.status).toBe(201);
    expect((await response.json()).item.content).toBe('Ship it');
  });

  it('creates an Inbox task when no project is given', async () => {
    const sql = createMockSql([[{ id: ITEM_ID, projectId: null, content: 'Ship it' }]]);

    const response = await createTaskItem(sql, USER_ID, { content: 'Ship it' });

    expect(response.status).toBe(201);
    expect((await response.json()).item.projectId).toBeNull();
  });

  it('stores a local due time, its time zone, and normalized labels', async () => {
    const sql = createMockSql([
      [], // label registration
      [
        {
          id: ITEM_ID,
          content: 'Call plumber',
          dueDate: '2026-09-11',
          dueTime: '15:00',
          timeZone: 'Europe/London',
          labels: ['home'],
        },
      ],
    ]);

    const response = await createTaskItem(sql, USER_ID, {
      content: 'Call plumber',
      dueDate: '2026-09-11',
      dueTime: '15:00',
      timeZone: 'Europe/London',
      labels: ['@Home', 'home'],
    });

    expect(response.status).toBe(201);
    const register = sql.calls.find((call) => call.text.includes('INSERT INTO task_labels'));
    expect(register.text).toContain('ON CONFLICT (user_id, name) DO NOTHING');
    expect(register.values).toEqual(expect.arrayContaining([USER_ID, ['home']]));
    const insert = sql.calls.find((call) => call.text.includes('INSERT INTO task_items'));
    expect(insert.text).toContain('due_time, time_zone, labels');
    expect(insert.values).toEqual(expect.arrayContaining(['15:00', 'Europe/London', ['home']]));
  });

  it('registers no labels when a task is created without any', async () => {
    const sql = createMockSql([[{ id: ITEM_ID, projectId: null, content: 'Ship it' }]]);

    await createTaskItem(sql, USER_ID, { content: 'Ship it' });

    expect(sql.calls.some((call) => call.text.includes('INSERT INTO task_labels'))).toBe(false);
  });

  it('estimates a new task at 30 minutes unless the request says otherwise', async () => {
    const durationOf = async (/** @type {any} */ body) => {
      const sql = createMockSql([[{ id: ITEM_ID, projectId: null, content: 'Ship it' }]]);
      await createTaskItem(sql, USER_ID, { content: 'Ship it', ...body });
      return sql.calls.find((call) => call.text.includes('INSERT INTO task_items')).values.at(-3);
    };

    expect(await durationOf({})).toBe(30);
    expect(await durationOf({ durationMinutes: 45 })).toBe(45);
    expect(await durationOf({ durationMinutes: null })).toBeNull();
  });

  it('rejects a due time without a date', async () => {
    const response = await createTaskItem(createMockSql([]), USER_ID, {
      content: 'Call plumber',
      dueTime: '15:00',
      timeZone: 'Europe/London',
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining('requires a due date'),
    });
  });

  it('rejects a blank content', async () => {
    const sql = createMockSql([]);
    const response = await createTaskItem(sql, USER_ID, { content: '   ' });
    expect(response.status).toBe(400);
  });

  it('404s a project the caller does not own', async () => {
    const sql = createMockSql([[]]);
    const response = await createTaskItem(sql, USER_ID, {
      content: 'Ship it',
      projectId: PROJECT_ID,
    });
    expect(response.status).toBe(404);
  });

  // A sub-task always lands in its parent's project — the body's projectId
  // is ignored so the two can never disagree.
  it("creates a sub-task in its parent's project, ignoring any projectId", async () => {
    const sql = createMockSql([
      [{ id: ITEM_ID, projectId: PROJECT_ID }],
      [
        {
          id: '33333333-3333-4333-8333-333333333333',
          projectId: PROJECT_ID,
          parentId: ITEM_ID,
          content: 'Step one',
        },
      ],
    ]);

    const response = await createTaskItem(sql, USER_ID, {
      content: 'Step one',
      parentId: ITEM_ID,
      projectId: '44444444-4444-4444-8444-444444444444',
    });

    expect(response.status).toBe(201);
    expect((await response.json()).item.parentId).toBe(ITEM_ID);
    // Call 1 looks up the parent; the INSERT carries the parent's project.
    expect(sql.calls[1].values).toContain(PROJECT_ID);
    expect(sql.calls[1].values).toContain(ITEM_ID);
  });

  it('404s a parentId the caller does not own', async () => {
    const sql = createMockSql([[]]);
    const response = await createTaskItem(sql, USER_ID, {
      content: 'Step one',
      parentId: ITEM_ID,
    });
    expect(response.status).toBe(404);
  });

  it('404s a parentId that is not a uuid without touching the database', async () => {
    const sql = createMockSql([]);
    const response = await createTaskItem(sql, USER_ID, {
      content: 'Step one',
      parentId: 'nonsense',
    });
    expect(response.status).toBe(404);
    expect(sql.calls).toHaveLength(0);
  });
});

describe('PATCH /task-items', () => {
  it('renames a task', async () => {
    const sql = createMockSql([[{ id: ITEM_ID }], [{ id: ITEM_ID, content: 'Renamed' }]]);

    const response = await updateTaskItem(sql, USER_ID, { id: ITEM_ID, content: 'Renamed' });

    expect(response.status).toBe(200);
    expect((await response.json()).item.content).toBe('Renamed');
  });

  describe('preconditions from a caller that chose the task earlier', () => {
    const overdue = { id: ITEM_ID, kind: 'task', dueDate: '2026-11-20', completedAt: null };
    const move = { id: ITEM_ID, dueDate: '2026-11-28', ifDueDate: '2026-11-20', ifOpen: true };

    it('moves the task when it is still open on the date the caller saw', async () => {
      const sql = createMockSql([[overdue], [{ id: ITEM_ID, dueDate: '2026-11-28' }]]);

      const response = await updateTaskItem(sql, USER_ID, move);

      expect(response.status).toBe(200);
      // The write also refuses a change made after this handler's own read.
      expect(sql.calls[1].text).toContain('t.due_date IS NOT DISTINCT FROM');
    });

    it('keeps a date the person set after the caller chose the task', async () => {
      // Moved to next week between the automation's read and its PATCH.
      const sql = createMockSql([[{ ...overdue, dueDate: '2026-12-05' }]]);

      const response = await updateTaskItem(sql, USER_ID, move);

      expect(response.status).toBe(409);
      expect(sql.calls).toHaveLength(1);
    });

    it('keeps a cleared date, and matches a task that had none', async () => {
      const cleared = createMockSql([[{ ...overdue, dueDate: null }]]);
      expect((await updateTaskItem(cleared, USER_ID, move)).status).toBe(409);

      const undated = createMockSql([[{ ...overdue, dueDate: null }], [{ id: ITEM_ID }]]);
      const response = await updateTaskItem(undated, USER_ID, { ...move, ifDueDate: null });
      expect(response.status).toBe(200);
    });

    it('leaves a task completed after the caller chose it', async () => {
      const sql = createMockSql([[{ ...overdue, completedAt: '2026-11-27 09:00:00+00' }]]);

      const response = await updateTaskItem(sql, USER_ID, move);

      expect(response.status).toBe(409);
      expect(sql.calls).toHaveLength(1);
    });

    it('asks nothing of a request that names no precondition', async () => {
      const sql = createMockSql([
        [{ ...overdue, dueDate: '2026-12-05', completedAt: '2026-11-27 09:00:00+00' }],
        [{ id: ITEM_ID, dueDate: '2026-11-28' }],
      ]);

      const response = await updateTaskItem(sql, USER_ID, { id: ITEM_ID, dueDate: '2026-11-28' });

      expect(response.status).toBe(200);
    });
  });

  // Completion stamps a time rather than deleting, so history survives and
  // un-completing is clearing the column.
  it('stamps completed_at when completed is true and clears it when false', async () => {
    const done = createMockSql([[{ id: ITEM_ID }], [{ id: ITEM_ID, completedAt: 't1' }]]);
    await updateTaskItem(done, USER_ID, { id: ITEM_ID, completed: true });
    const doneUpdate = done.calls.find((call) => call.text.includes('UPDATE task_items'));
    expect(doneUpdate.text).toContain('completed_at');
    expect(doneUpdate.text).not.toContain('DELETE');

    const undone = createMockSql([[{ id: ITEM_ID }], [{ id: ITEM_ID, completedAt: null }]]);
    const response = await updateTaskItem(undone, USER_ID, { id: ITEM_ID, completed: false });
    expect((await response.json()).item.completedAt).toBeNull();
  });

  it('404s an id the caller does not own', async () => {
    const sql = createMockSql([[]]);
    const response = await updateTaskItem(sql, USER_ID, { id: ITEM_ID, content: 'Stolen' });
    expect(response.status).toBe(404);
  });

  // A task mirrored from Todoist is closed or reopened there too: the change
  // is recorded on the row and sent once the write has committed
  // (todoistPush.js).
  describe('a task mirrored from Todoist', () => {
    const mirror = {
      id: ITEM_ID,
      kind: 'task',
      parentId: null,
      recurrence: null,
      dueDate: null,
      completedAt: null,
      todoistId: 'td-1',
    };
    /** Whether the update records a change for Todoist, and which. */
    const pendingChange = (sql) => {
      const update = sql.calls.find((call) => call.text.includes('UPDATE task_items t SET'));
      const index = update.text
        .split('?')
        .findIndex((part) => part.includes('todoist_pending = CASE WHEN '));
      return update.values.slice(index, index + 2);
    };
    const pushKey = `todoist-push:${ITEM_ID}`;

    it('records a close and queues its send when the task is completed', async () => {
      const sql = createMockSql([[mirror], [{ id: ITEM_ID, completedAt: 't1' }]]);
      const deferSearchSync = vi.fn();

      const response = await updateTaskItem(
        sql,
        USER_ID,
        { id: ITEM_ID, completed: true },
        { deferSearchSync },
      );

      expect(response.status).toBe(200);
      expect(sql.calls[0].text).toContain('todoist_id AS "todoistId"');
      expect(pendingChange(sql)).toEqual([true, 'close']);
      expect(deferSearchSync).toHaveBeenCalledWith(expect.any(Function), pushKey);
    });

    it('records a reopen when a completed task is marked not done again', async () => {
      const sql = createMockSql([
        [{ ...mirror, completedAt: '2026-10-14 09:00:00.123456+00' }],
        [{ id: ITEM_ID, completedAt: null }],
      ]);
      const deferSearchSync = vi.fn();

      await updateTaskItem(sql, USER_ID, { id: ITEM_ID, completed: false }, { deferSearchSync });

      expect(pendingChange(sql)).toEqual([true, 'reopen']);
      expect(deferSearchSync).toHaveBeenCalledWith(expect.any(Function), pushKey);
    });

    it('records a close for a repeating task moved on to its next occurrence', async () => {
      const repeating = { ...mirror, recurrence: 'every 3 days', dueDate: '2026-09-05' };
      const sql = createMockSql([[repeating], [{ ...repeating, dueDate: '2026-09-08' }]]);

      await updateTaskItem(sql, USER_ID, {
        id: ITEM_ID,
        completed: true,
        today: '2026-09-05',
        expectedDueDate: '2026-09-05',
      });

      expect(pendingChange(sql)).toEqual([true, 'close']);
    });

    it('records nothing when the completion does not change', async () => {
      const renamed = createMockSql([[mirror], [{ id: ITEM_ID, content: 'Renamed' }]]);
      const deferSearchSync = vi.fn();
      await updateTaskItem(
        renamed,
        USER_ID,
        { id: ITEM_ID, content: 'Renamed' },
        { deferSearchSync },
      );
      expect(pendingChange(renamed)).toEqual([false, null]);

      // Marking an open task not done again is no news to Todoist.
      const stillOpen = createMockSql([[mirror], [{ id: ITEM_ID, completedAt: null }]]);
      await updateTaskItem(
        stillOpen,
        USER_ID,
        { id: ITEM_ID, completed: false },
        { deferSearchSync },
      );
      expect(pendingChange(stillOpen)).toEqual([false, null]);

      expect(deferSearchSync).not.toHaveBeenCalledWith(expect.any(Function), pushKey);
    });

    it('leaves a task written in Cookie out of it', async () => {
      const sql = createMockSql([
        [{ ...mirror, todoistId: null }],
        [{ id: ITEM_ID, completedAt: 't1' }],
      ]);
      const deferSearchSync = vi.fn();

      await updateTaskItem(sql, USER_ID, { id: ITEM_ID, completed: true }, { deferSearchSync });

      expect(pendingChange(sql)).toEqual([false, null]);
      expect(deferSearchSync).not.toHaveBeenCalledWith(expect.any(Function), pushKey);
    });
  });

  it('rejects a move that would make a task its own descendant', async () => {
    const sql = createMockSql([
      [{ id: ITEM_ID }], // the task exists
      [{ id: '33333333-3333-4333-8333-333333333333' }], // the proposed parent exists
      [{ ok: 1 }], // ancestry walk finds the task above the parent
    ]);

    const response = await updateTaskItem(sql, USER_ID, {
      id: ITEM_ID,
      parentId: '33333333-3333-4333-8333-333333333333',
    });

    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain('own descendant');
    expect(sql.calls.some((call) => call.text.includes('UPDATE task_items'))).toBe(false);
  });

  it('moves a task to the Inbox with projectId null', async () => {
    const sql = createMockSql([[{ id: ITEM_ID }], [{ id: ITEM_ID, projectId: null }]]);

    const response = await updateTaskItem(sql, USER_ID, { id: ITEM_ID, projectId: null });

    expect(response.status).toBe(200);
    expect((await response.json()).item.projectId).toBeNull();
  });

  it('updates due time and labels together', async () => {
    const existing = {
      id: ITEM_ID,
      projectId: null,
      parentId: null,
      kind: 'task',
      dueDate: '2026-09-11',
      dueTime: null,
      timeZone: null,
      labels: [],
      recurrence: null,
      completedAt: null,
    };
    const sql = createMockSql([
      [existing],
      [], // label registration
      [[{ ...existing, dueTime: '15:00', timeZone: 'Europe/London', labels: ['home'] }]].flat(),
    ]);

    const response = await updateTaskItem(sql, USER_ID, {
      id: ITEM_ID,
      dueTime: '15:00',
      timeZone: 'Europe/London',
      labels: ['Home'],
    });

    expect(response.status).toBe(200);
    const register = sql.calls.find((call) => call.text.includes('INSERT INTO task_labels'));
    expect(register.values).toEqual(expect.arrayContaining([USER_ID, ['home']]));
    const update = sql.calls.find((call) => call.text.includes('UPDATE task_items t SET'));
    expect(update.text).toContain('due_time');
    expect(update.text).toContain('labels');
    expect(update.values).toEqual(expect.arrayContaining(['15:00', 'Europe/London', ['home']]));
  });

  it('does not register labels on an update that leaves them alone', async () => {
    const existing = {
      id: ITEM_ID,
      projectId: null,
      parentId: null,
      kind: 'task',
      dueDate: null,
      dueTime: null,
      timeZone: null,
      labels: ['home'],
      recurrence: null,
      completedAt: null,
    };
    const sql = createMockSql([[existing], [{ ...existing, content: 'Renamed' }]]);

    const response = await updateTaskItem(sql, USER_ID, { id: ITEM_ID, content: 'Renamed' });

    expect(response.status).toBe(200);
    expect(sql.calls.some((call) => call.text.includes('INSERT INTO task_labels'))).toBe(false);
  });

  it('clears due time and zone when the due date is removed', async () => {
    const existing = {
      id: ITEM_ID,
      projectId: null,
      parentId: null,
      kind: 'task',
      dueDate: '2026-09-11',
      dueTime: '15:00',
      timeZone: 'Europe/London',
      labels: [],
      recurrence: null,
      completedAt: null,
    };
    const sql = createMockSql([
      [existing],
      [{ ...existing, dueDate: null, dueTime: null, timeZone: null }],
    ]);

    const response = await updateTaskItem(sql, USER_ID, { id: ITEM_ID, dueDate: null });

    expect(response.status).toBe(200);
    const update = sql.calls.find((call) => call.text.includes('UPDATE task_items t SET'));
    expect(update.values).toContain(null);
  });
});

describe('DELETE /task-items', () => {
  const TREE_ROW = { id: ITEM_ID, kind: 'task', parentId: null, row: { content: 'Task' } };

  it('deletes an owned task', async () => {
    // The owner's attachment keys are read first, so a cascaded thread's
    // objects can be removed afterwards; none here, so nothing is read back.
    const sql = createMockSql([[], [TREE_ROW], [{ id: 'bin' }], [], [{ id: ITEM_ID }]]);
    const response = await deleteTaskItem(sql, USER_ID, { id: ITEM_ID });

    expect(response.status).toBe(200);
    expect((await response.json()).ok).toBe(true);
    expect(sql.calls[0].text).toContain('FROM task_comments');
    // The copy goes to the Recycle Bin before the row goes.
    expect(sql.calls[2].text).toContain('INSERT INTO recycle_bin');
    expect(sql.calls[4].text).toContain('DELETE FROM task_items');
    expect(sql.calls).toHaveLength(5);
  });

  it('removes the attachment objects of the threads that cascaded', async () => {
    const sql = createMockSql([
      [{ object_key: 'u/kept' }, { object_key: 'u/gone' }],
      [TREE_ROW],
      [{ id: 'bin' }],
      [],
      [{ id: ITEM_ID, kind: 'task', parentId: null }],
      [{ object_key: 'u/kept' }],
    ]);
    const FILES = { delete: vi.fn(async () => undefined) };
    const response = await deleteTaskItem(sql, USER_ID, { id: ITEM_ID }, { FILES });

    expect(response.status).toBe(200);
    expect(FILES.delete).toHaveBeenCalledTimes(1);
    expect(FILES.delete).toHaveBeenCalledWith('u/gone');
  });

  it('404s an id the caller does not own', async () => {
    const sql = createMockSql([[]]);
    const response = await deleteTaskItem(sql, USER_ID, { id: ITEM_ID });
    expect(response.status).toBe(404);
  });
});

// A malformed date used to collapse to null and be written, wiping whatever
// date the task already had. Phase 2 puts a date control on this field.
// A Today rank (today_position) is scoped to the day it was arranged on;
// changing the due date must drop it, or the task would carry an old rank
// into the new day and displace rows arranged there.
describe('changing the due date clears the Today rank', () => {
  it('nulls today_position in the same UPDATE as the date', async () => {
    const sql = createMockSql([[{ id: ITEM_ID }], [{ id: ITEM_ID, dueDate: '2026-09-05' }]]);

    await updateTaskItem(sql, USER_ID, { id: ITEM_ID, dueDate: '2026-09-05' });

    const update = sql.calls.find((call) => call.text.includes('UPDATE task_items'));
    expect(update.text).toContain(
      'today_position = CASE WHEN ?::boolean THEN NULL ELSE t.today_position END',
    );
  });

  it('leaves today_position alone for other edits', async () => {
    const sql = createMockSql([[{ id: ITEM_ID }], [{ id: ITEM_ID, content: 'Renamed' }]]);

    await updateTaskItem(sql, USER_ID, { id: ITEM_ID, content: 'Renamed' });

    const update = sql.calls.find((call) => call.text.includes('UPDATE task_items'));
    // The hasDueDate flag drives both the date and the rank reset.
    const flagIndex = update.text
      .split('?')
      .findIndex((part) => part.includes('due_date     = CASE WHEN '));
    expect(update.values[flagIndex]).toBe(false);
  });
});

describe('dueDate validation', () => {
  it('rejects a malformed dueDate instead of clearing the date', async () => {
    const sql = createMockSql([[{ id: ITEM_ID }]]);

    const response = await updateTaskItem(sql, USER_ID, { id: ITEM_ID, dueDate: 'tomorrow' });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: 'dueDate must be a YYYY-MM-DD date',
    });
    // The refusal must come before the UPDATE, not after it.
    expect(sql.calls).toHaveLength(1);
  });

  // DATE_RE alone admits this; Postgres then throws at the ::date cast.
  it('rejects a date that does not exist in the calendar', async () => {
    const sql = createMockSql([[{ id: ITEM_ID }]]);

    const response = await updateTaskItem(sql, USER_ID, { id: ITEM_ID, dueDate: '2026-02-31' });

    expect(response.status).toBe(400);
    expect(sql.calls).toHaveLength(1);
  });

  it('accepts an explicit null dueDate as clearing the date', async () => {
    const sql = createMockSql([[{ id: ITEM_ID }], [{ id: ITEM_ID, dueDate: null }]]);

    const response = await updateTaskItem(sql, USER_ID, { id: ITEM_ID, dueDate: null });

    expect(response.status).toBe(200);
    expect(sql.calls[1].values).toContain(null);
  });

  it('accepts a well-formed dueDate', async () => {
    const sql = createMockSql([[{ id: ITEM_ID }], [{ id: ITEM_ID, dueDate: '2026-09-01' }]]);

    const response = await updateTaskItem(sql, USER_ID, { id: ITEM_ID, dueDate: '2026-09-01' });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ item: { dueDate: '2026-09-01' } });
    expect(sql.calls[1].values).toContain('2026-09-01');
  });

  it('rejects a malformed dueDate on create', async () => {
    const sql = createMockSql([]);

    const response = await createTaskItem(sql, USER_ID, {
      content: 'Ship it',
      dueDate: '01/09/2026',
    });

    expect(response.status).toBe(400);
    expect(sql.calls).toHaveLength(0);
  });

  it('still creates a task with no dueDate at all', async () => {
    const sql = createMockSql([[{ id: ITEM_ID, content: 'Ship it', dueDate: null }]]);

    const response = await createTaskItem(sql, USER_ID, { content: 'Ship it' });

    expect(response.status).toBe(201);
  });
});

// postgres.js parses OID 1082 (date) with `new Date(x)`, so an unqualified
// due_date leaves the Worker as "2026-09-01T00:00:00.000Z" once JSON has had
// it — which <input type="date"> refuses, showing an empty dd/mm/yyyy. The
// mock sql cannot reproduce the driver's parsing, so the guard is on the
// query text: the column has to be rendered to text in SQL.
describe('dueDate is returned as a YYYY-MM-DD string, not a timestamp', () => {
  it('renders due_date to text when listing', async () => {
    const sql = createMockSql([[]]);

    await getTaskItems(sql, USER_ID, url('?project=inbox'));

    expect(sql.calls[0].text).toContain(`to_char(t.due_date, 'YYYY-MM-DD') AS "dueDate"`);
    expect(sql.calls[0].text).not.toContain('t.due_date AS "dueDate"');
  });

  it('renders due_date to text when creating', async () => {
    const sql = createMockSql([[{ id: ITEM_ID }]]);

    await createTaskItem(sql, USER_ID, { content: 'Ship it' });

    expect(sql.calls[0].text).toContain(`to_char(due_date, 'YYYY-MM-DD') AS "dueDate"`);
  });

  it('renders due_date to text when updating', async () => {
    const sql = createMockSql([[{ id: ITEM_ID }], [{ id: ITEM_ID }]]);

    await updateTaskItem(sql, USER_ID, { id: ITEM_ID, content: 'Renamed' });

    expect(sql.calls[1].text).toContain(`to_char(t.due_date, 'YYYY-MM-DD') AS "dueDate"`);
  });
});

// Today spans every project, so it is a third branch of the same flat query
// rather than a project filter. The date is supplied by the caller: the
// Worker has no idea what "today" is where the person is standing, and
// guessing UTC would show the wrong day for most of the world.
// The calendar shows every task that is due inside the visible window,
// across every project, so it is a range read rather than a project list.
// Open tasks always come back; completed ones only when asked for, so the
// calendar can strike them through on their day while the Someday row
// keeps to open tasks.
describe('GET /task-items?view=calendar', () => {
  it('returns open tasks due inside the window across every project', async () => {
    const rows = [{ id: ITEM_ID, content: 'Renew insurance', dueDate: '2026-09-22' }];
    const sql = createMockSql([rows]);

    const response = await getTaskItems(
      sql,
      USER_ID,
      url('?view=calendar&from=2026-09-21&to=2026-10-04'),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ items: rows });
    expect(sql.calls[0].values).toEqual([USER_ID, false, '2026-09-21', '2026-10-04']);
    expect(sql.calls[0].text).toContain('t.due_date BETWEEN');
    expect(sql.calls[0].text).toContain('::boolean OR t.completed_at IS NULL');
    expect(sql.calls[0].text).toContain("t.kind = 'task'");
    expect(sql.calls[0].text).toContain(`to_char(t.due_time, 'HH24:MI') AS "dueTime"`);
  });

  it('includes completed tasks, with when they were completed, when asked', async () => {
    const rows = [
      { id: ITEM_ID, content: 'Renew insurance', dueDate: '2026-09-22', completedAt: null },
      {
        id: PROJECT_ID,
        content: 'Pay the bill',
        dueDate: '2026-09-23',
        completedAt: '2026-09-23T09:00:00.000Z',
      },
    ];
    const sql = createMockSql([rows]);

    const response = await getTaskItems(
      sql,
      USER_ID,
      url('?view=calendar&from=2026-09-21&to=2026-10-04&completed=1'),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ items: rows });
    expect(sql.calls[0].values).toEqual([USER_ID, true, '2026-09-21', '2026-10-04']);
    expect(sql.calls[0].text).toContain('t.completed_at AS "completedAt"');
  });

  it('rejects a missing or malformed window', async () => {
    const sql = createMockSql([]);

    for (const query of [
      '?view=calendar',
      '?view=calendar&from=2026-09-21',
      '?view=calendar&from=21/09/2026&to=2026-10-04',
    ]) {
      const response = await getTaskItems(sql, USER_ID, url(query));
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: 'calendar requires from=YYYY-MM-DD and to=YYYY-MM-DD',
      });
    }
    expect(sql.calls).toHaveLength(0);
  });

  it('rejects a window that runs backwards or spans more than 100 days', async () => {
    const sql = createMockSql([]);

    for (const query of [
      '?view=calendar&from=2026-10-04&to=2026-09-21',
      '?view=calendar&from=2026-01-01&to=2026-06-01',
    ]) {
      const response = await getTaskItems(sql, USER_ID, url(query));
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: 'calendar window must run forwards and span at most 100 days',
      });
    }
    expect(sql.calls).toHaveLength(0);
  });
});

describe('GET /task-items?project=today', () => {
  it('matches tasks due on or before the given date across every project', async () => {
    const sql = createMockSql([[]]);

    const response = await getTaskItems(sql, USER_ID, url('?project=today&date=2026-08-29'));

    expect(response.status).toBe(200);
    expect(sql.calls[0].values).toEqual([
      USER_ID,
      true,
      '2026-08-29',
      USER_ID,
      '2026-08-29',
      false,
      null,
      false,
      true,
      true,
    ]);
    // Overdue tasks belong in Today: a task due last week and still not done
    // would otherwise be visible only inside its own project.
    expect(sql.calls[0].text).toContain('t.due_date <= ');
    expect(sql.calls[0].text).not.toMatch(/t\.due_date = /);
  });

  // With overdue tasks mixed in, created_at ordering would scatter them
  // through the list; the oldest thing owed belongs at the top.
  it('orders by due date first, then by age', async () => {
    const sql = createMockSql([[]]);

    await getTaskItems(sql, USER_ID, url('?project=today&date=2026-08-29'));

    const orderBy = sql.calls[0].text.slice(sql.calls[0].text.indexOf('ORDER BY'));
    expect(orderBy).toContain('t.due_date');
    expect(orderBy.indexOf('t.due_date')).toBeLessThan(orderBy.indexOf('t.created_at'));
  });

  it('requires a date', async () => {
    const sql = createMockSql([]);

    const response = await getTaskItems(sql, USER_ID, url('?project=today'));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: 'today requires a date=YYYY-MM-DD',
    });
    expect(sql.calls).toHaveLength(0);
  });

  it('rejects a malformed date', async () => {
    const sql = createMockSql([]);

    const response = await getTaskItems(sql, USER_ID, url('?project=today&date=29-08-2026'));

    expect(response.status).toBe(400);
    expect(sql.calls).toHaveLength(0);
  });

  it('rejects a date that does not exist in the calendar', async () => {
    const sql = createMockSql([]);

    const response = await getTaskItems(sql, USER_ID, url('?project=today&date=2026-02-31'));

    expect(response.status).toBe(400);
  });

  it('still hides completed tasks unless asked for them', async () => {
    const sql = createMockSql([[]]);

    await getTaskItems(sql, USER_ID, url('?project=today&date=2026-08-29&completed=1'));

    expect(sql.calls[0].values).toEqual([
      USER_ID,
      true,
      '2026-08-29',
      USER_ID,
      '2026-08-29',
      false,
      null,
      true,
      true,
      true,
    ]);
  });

  it('does not treat today as a project id', async () => {
    const sql = createMockSql([[]]);

    await getTaskItems(sql, USER_ID, url('?project=today&date=2026-08-29'));

    expect(sql.calls[0].values).not.toContain('today');
  });
});

// Todoist-style: 1 is the most urgent, 4 is the default and reads as "no
// priority". Like dueDate, a bad value is refused rather than coerced — a
// silently clamped or nulled priority would overwrite what the task had.
describe('priority', () => {
  it('defaults a new task to priority 4', async () => {
    const sql = createMockSql([[{ id: ITEM_ID, content: 'Ship it', priority: 4 }]]);

    const response = await createTaskItem(sql, USER_ID, { content: 'Ship it' });

    expect(response.status).toBe(201);
    expect(sql.calls[0].text).toContain('priority');
    expect(sql.calls[0].values).toContain(4);
  });

  it('creates a task with the given priority', async () => {
    const sql = createMockSql([[{ id: ITEM_ID, content: 'Ship it', priority: 1 }]]);

    const response = await createTaskItem(sql, USER_ID, { content: 'Ship it', priority: 1 });

    expect(response.status).toBe(201);
    expect(sql.calls[0].values).toContain(1);
    await expect(response.json()).resolves.toMatchObject({ item: { priority: 1 } });
  });

  it.each([0, 5, 2.5, '2', 'high', true])('rejects %j on create', async (priority) => {
    const sql = createMockSql([]);

    const response = await createTaskItem(sql, USER_ID, { content: 'Ship it', priority });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: 'priority must be an integer from 1 to 4',
    });
    expect(sql.calls).toHaveLength(0);
  });

  it('sets a priority', async () => {
    const sql = createMockSql([[{ id: ITEM_ID }], [{ id: ITEM_ID, priority: 2 }]]);

    const response = await updateTaskItem(sql, USER_ID, { id: ITEM_ID, priority: 2 });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ item: { priority: 2 } });
    const update = sql.calls[1];
    expect(update.text).toContain('priority     = CASE WHEN');
    expect(update.values).toContain(2);
  });

  it('resets to the default when priority is null', async () => {
    const sql = createMockSql([[{ id: ITEM_ID }], [{ id: ITEM_ID, priority: 4 }]]);

    const response = await updateTaskItem(sql, USER_ID, { id: ITEM_ID, priority: null });

    expect(response.status).toBe(200);
    expect(sql.calls[1].values).toContain(4);
  });

  it.each([0, 5, 2.5, '2', 'high', true])(
    'rejects %j on update before touching the row',
    async (priority) => {
      const sql = createMockSql([[{ id: ITEM_ID }]]);

      const response = await updateTaskItem(sql, USER_ID, { id: ITEM_ID, priority });

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: 'priority must be an integer from 1 to 4',
      });
      // Only the ownership lookup ran; no UPDATE.
      expect(sql.calls).toHaveLength(1);
    },
  );

  it('counts priority alone as a change', async () => {
    const sql = createMockSql([[{ id: ITEM_ID }], [{ id: ITEM_ID, priority: 3 }]]);

    const response = await updateTaskItem(sql, USER_ID, { id: ITEM_ID, priority: 3 });

    expect(response.status).toBe(200);
  });

  it('leaves priority alone when the body does not mention it', async () => {
    const sql = createMockSql([[{ id: ITEM_ID }], [{ id: ITEM_ID, content: 'Renamed' }]]);

    await updateTaskItem(sql, USER_ID, { id: ITEM_ID, content: 'Renamed' });

    // The CASE guard is false, so the column keeps t.priority.
    const update = sql.calls[1];
    const guardIndex = update.text
      .split('?')
      .findIndex((part) => part.includes('priority     = CASE WHEN'));
    expect(update.values[guardIndex]).toBe(false);
  });

  it('returns priority on every read path', async () => {
    const list = createMockSql([[]]);
    await getTaskItems(list, USER_ID, url('?project=inbox'));
    expect(list.calls[0].text).toContain('t.priority');

    const create = createMockSql([[{ id: ITEM_ID }]]);
    await createTaskItem(create, USER_ID, { content: 'Ship it' });
    expect(create.calls[0].text).toMatch(/RETURNING[\s\S]*priority/);

    const update = createMockSql([[{ id: ITEM_ID }], [{ id: ITEM_ID }]]);
    await updateTaskItem(update, USER_ID, { id: ITEM_ID, content: 'Renamed' });
    expect(update.calls[1].text).toMatch(/RETURNING[\s\S]*t\.priority/);
  });
});

// Drag-and-drop ordering: the request's validation. What the reorder does to
// real rows (dealt positions, ties, Today ranks) is in taskTree.database.test.js.
describe('POST /task-items/reorder', () => {
  it('refuses a view other than today', async () => {
    const sql = createMockSql([]);
    const response = await reorderTaskItems(sql, USER_ID, { ids: [ITEM_ID], view: 'inbox' });
    expect(response.status).toBe(400);
    expect(sql.calls).toHaveLength(0);
  });

  it.each([
    [{}, 'no ids'],
    [{ ids: [] }, 'an empty list'],
    [{ ids: ['nope'] }, 'a non-uuid'],
    [{ ids: [ITEM_ID, ITEM_ID] }, 'a repeated id'],
    [{ ids: Array.from({ length: 501 }, () => ITEM_ID) }, 'too many ids'],
  ])('400s %j (%s) without touching the database', async (body, _label) => {
    const sql = createMockSql([]);
    const response = await reorderTaskItems(sql, USER_ID, body);
    expect(response.status).toBe(400);
    expect(sql.calls).toHaveLength(0);
  });
});

// A divider (kind = 'divider', migration 0064) is a rule between rows: it
// takes a place in the list's order and moves between projects, and that is
// all. It has no content to search for, so it never reaches Meilisearch.
describe('dividers', () => {
  const DIVIDER = { id: ITEM_ID, kind: 'divider', projectId: PROJECT_ID, content: '' };
  const env = { MEILISEARCH_HOST: 'https://meili.test', MEILISEARCH_API_KEY: 'k' };

  it('creates a divider with no content in the given project, without indexing it', async () => {
    const sql = createMockSql([[{ id: PROJECT_ID }], [DIVIDER]]);

    const response = await createTaskItem(
      sql,
      USER_ID,
      { kind: 'divider', projectId: PROJECT_ID },
      env,
    );

    expect(response.status).toBe(201);
    expect((await response.json()).item.kind).toBe('divider');
    const insert = sql.calls.find((call) => call.text.includes('INSERT INTO task_items'));
    expect(insert.text).toContain("'divider', ?");
    expect(insert.values).toEqual([USER_ID, PROJECT_ID, '']);
    expect(sql.calls.some((call) => call.text.includes('WITH RECURSIVE'))).toBe(false);
  });

  it('stores a trimmed heading on a new divider', async () => {
    const sql = createMockSql([[{ ...DIVIDER, projectId: null, content: 'Later' }]]);

    const response = await createTaskItem(sql, USER_ID, { kind: 'divider', content: '  Later ' });

    expect(response.status).toBe(201);
    const insert = sql.calls.find((call) => call.text.includes('INSERT INTO task_items'));
    expect(insert.values).toEqual([USER_ID, null, 'Later']);
  });

  it('creates an Inbox divider when no project is given', async () => {
    const sql = createMockSql([[{ ...DIVIDER, projectId: null }]]);
    const response = await createTaskItem(sql, USER_ID, { kind: 'divider' });
    expect(response.status).toBe(201);
    expect(sql.calls).toHaveLength(1);
  });

  it('404s a divider in a project the caller does not own', async () => {
    const sql = createMockSql([[]]);
    const response = await createTaskItem(sql, USER_ID, { kind: 'divider', projectId: PROJECT_ID });
    expect(response.status).toBe(404);
  });

  it('refuses a divider as a sub-task', async () => {
    const sql = createMockSql([]);
    const response = await createTaskItem(sql, USER_ID, { kind: 'divider', parentId: ITEM_ID });
    expect(response.status).toBe(400);
    expect(sql.calls).toHaveLength(0);
  });

  it('refuses a kind it does not know', async () => {
    const sql = createMockSql([]);
    const response = await createTaskItem(sql, USER_ID, { kind: 'section', content: 'x' });
    expect(response.status).toBe(400);
  });

  it('refuses a sub-task under a divider, on create and on reparent', async () => {
    const created = await createTaskItem(createMockSql([[DIVIDER]]), USER_ID, {
      content: 'Step one',
      parentId: ITEM_ID,
    });
    expect(created.status).toBe(400);
    expect((await created.json()).error).toContain('sub-tasks');

    const other = '33333333-3333-4333-8333-333333333333';
    const moved = await updateTaskItem(
      createMockSql([[{ id: other, kind: 'task' }], [DIVIDER]]),
      USER_ID,
      {
        id: other,
        parentId: ITEM_ID,
      },
    );
    expect(moved.status).toBe(400);
  });

  it('moves a divider between projects without a search sync', async () => {
    const sql = createMockSql([[DIVIDER], [{ id: PROJECT_ID }], [{ ...DIVIDER }]]);

    const response = await updateTaskItem(
      sql,
      USER_ID,
      { id: ITEM_ID, projectId: PROJECT_ID },
      env,
    );

    expect(response.status).toBe(200);
    expect(sql.calls.some((call) => call.text.includes('UPDATE task_items'))).toBe(true);
    expect(sql.calls.some((call) => call.text.includes('WITH RECURSIVE'))).toBe(false);
  });

  it('gives a divider a heading, and clears it with blank text', async () => {
    const sql = createMockSql([[DIVIDER], [{ ...DIVIDER, content: 'Later' }]]);

    const response = await updateTaskItem(sql, USER_ID, { id: ITEM_ID, content: ' Later ' });

    expect(response.status).toBe(200);
    expect((await response.json()).item.content).toBe('Later');
    const update = sql.calls.find((call) => call.text.includes('UPDATE task_items t SET'));
    expect(update.values).toContain('Later');
    expect(sql.calls.some((call) => call.text.includes('WITH RECURSIVE'))).toBe(false);

    const clearing = createMockSql([[{ ...DIVIDER, content: 'Later' }], [DIVIDER]]);
    const cleared = await updateTaskItem(clearing, USER_ID, { id: ITEM_ID, content: '' });

    expect(cleared.status).toBe(200);
    const clear = clearing.calls.find((call) => call.text.includes('UPDATE task_items t SET'));
    expect(clear.values).toContain('');
  });

  it('still requires a title on a task', async () => {
    const sql = createMockSql([[{ id: ITEM_ID, kind: 'task', content: 'Ship it' }]]);
    const response = await updateTaskItem(sql, USER_ID, { id: ITEM_ID, content: '   ' });
    expect(response.status).toBe(400);
  });

  it.each([
    [{ dueDate: '2026-09-04' }],
    [{ completed: true }],
    [{ priority: 1 }],
    [{ parentId: '33333333-3333-4333-8333-333333333333' }],
  ])('refuses any other change to a divider: %j', async (change) => {
    const sql = createMockSql([[DIVIDER]]);
    const response = await updateTaskItem(sql, USER_ID, { id: ITEM_ID, ...change });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain('divider');
    expect(sql.calls.some((call) => call.text.includes('UPDATE task_items'))).toBe(false);
  });

  it('deletes a divider without touching the search index', async () => {
    // The attachment-key read comes first (no keys, so nothing is read back).
    const divider = { id: ITEM_ID, kind: 'divider', parentId: null };
    const sql = createMockSql([[], [divider], [divider]]);
    vi.stubGlobal('fetch', vi.fn());

    const response = await deleteTaskItem(sql, USER_ID, { id: ITEM_ID }, env);

    expect(response.status).toBe(200);
    expect(fetch).not.toHaveBeenCalled();
    expect(sql.calls.some((call) => call.text.includes('recycle_bin'))).toBe(false);
    vi.unstubAllGlobals();
  });

  it('lists the kind of every row', async () => {
    const sql = createMockSql([[DIVIDER]]);
    await getTaskItems(sql, USER_ID, url(`?project=${PROJECT_ID}`));
    expect(sql.calls[0].text).toContain('SELECT t.id, t.kind,');
  });
});

describe('task project invariants', () => {
  it('refuses an independent project move of a still-attached child', async () => {
    const sql = createMockSql([
      [{ id: ITEM_ID, parentId: PROJECT_ID, projectId: PROJECT_ID }],
      [{ id: PROJECT_ID, projectId: PROJECT_ID }],
    ]);
    const response = await updateTaskItem(sql, USER_ID, { id: ITEM_ID, projectId: null });
    expect(response.status).toBe(400);
    expect(sql.calls.some(({ text }) => text.includes('UPDATE task_items'))).toBe(false);
  });
});

describe('recurring task items', () => {
  const existing = {
    id: ITEM_ID,
    kind: 'task',
    parentId: null,
    recurrence: 'every 3 days',
    dueDate: '2026-09-05',
    completedAt: null,
  };
  function valueAfter(query, text) {
    return query.values[query.text.split('?').findIndex((part) => part.includes(text))];
  }

  it('creates and returns a normalized recurring task with its first matching date', async () => {
    const item = { ...existing, recurrence: 'every 2nd tuesday', dueDate: '2026-09-08' };
    const sql = createMockSql([[item]]);
    const response = await createTaskItem(sql, USER_ID, {
      content: 'Pay bills',
      recurrence: 'every 2nd Tuesday',
      today: '2026-09-05',
    });
    expect(response.status).toBe(201);
    expect((await response.json()).item).toEqual(item);
    expect(sql.calls[0].values).toContain('2026-09-08');
    expect(sql.calls[0].values).toContain('every 2nd tuesday');
  });

  it.each(['every zero days', {}, 3])(
    'rejects unsupported recurrence %s without inserting',
    async (recurrence) => {
      const sql = createMockSql([]);
      const response = await createTaskItem(sql, USER_ID, {
        content: 'Repeat',
        recurrence,
        today: '2026-09-05',
      });
      expect(response.status).toBe(400);
      expect(sql.calls).toHaveLength(0);
    },
  );

  it('requires a local date when creating a recurring task without a due date', async () => {
    const sql = createMockSql([]);
    expect(
      (await createTaskItem(sql, USER_ID, { content: 'Repeat', recurrence: 'every Monday' }))
        .status,
    ).toBe(400);
  });

  it('uses an explicit due date as the starting date', async () => {
    const sql = createMockSql([[existing]]);
    await createTaskItem(sql, USER_ID, {
      content: 'Repeat',
      recurrence: 'every 3 days',
      dueDate: '2026-10-01',
      today: '2026-09-05',
    });
    expect(sql.calls[0].values).toContain('2026-10-01');
  });

  it('advances overdue tasks along the original schedule and keeps them open', async () => {
    const updated = { ...existing, dueDate: '2026-09-14' };
    const sql = createMockSql([[existing], [updated]]);
    const response = await updateTaskItem(sql, USER_ID, {
      id: ITEM_ID,
      completed: true,
      today: '2026-09-12',
      expectedDueDate: '2026-09-05',
    });
    expect((await response.json()).item).toEqual(updated);
    const query = sql.calls[1];
    expect(valueAfter(query, 'due_date     = CASE WHEN ')).toBe(true);
    expect(query.values).toContain('2026-09-14');
    expect(valueAfter(query, 'completed_at = CASE\n        WHEN ')).toBe(true);
    expect(valueAfter(query, 'today_position = CASE WHEN ')).toBe(true);
    expect(query.text).toContain('t.due_date IS NOT DISTINCT FROM');
    expect(query.text).toContain('t.recurrence IS NOT DISTINCT FROM');
    expect(query.text).toContain('t.user_id =');
  });

  it('rejects a stale completion before updating', async () => {
    const sql = createMockSql([[{ ...existing, dueDate: '2026-09-08' }]]);
    const response = await updateTaskItem(sql, USER_ID, {
      id: ITEM_ID,
      completed: true,
      today: '2026-09-05',
      expectedDueDate: '2026-09-05',
    });
    expect(response.status).toBe(409);
    expect(sql.calls).toHaveLength(1);
  });

  it('reports a concurrent schedule change instead of skipping another occurrence', async () => {
    const sql = createMockSql([[existing], []]);
    const response = await updateTaskItem(sql, USER_ID, {
      id: ITEM_ID,
      completed: true,
      today: '2026-09-05',
      expectedDueDate: '2026-09-05',
    });
    expect(response.status).toBe(409);
  });

  it.each([
    { completed: true },
    { completed: 'true' },
    { completed: true, today: '2026-02-30', expectedDueDate: '2026-09-05' },
    {
      completed: true,
      today: '2026-09-05',
      expectedDueDate: '2026-09-05',
      recurrence: 'every Monday',
    },
    { recurrence: 'whenever' },
  ])('rejects invalid recurring updates %s', async (change) => {
    const sql = createMockSql([[existing]]);
    expect((await updateTaskItem(sql, USER_ID, { id: ITEM_ID, ...change })).status).toBe(400);
    expect(sql.calls).toHaveLength(1);
  });

  it('sets recurrence on an undated task using the caller local date', async () => {
    const sql = createMockSql([[{ ...existing, dueDate: null, recurrence: null }], [existing]]);
    await updateTaskItem(sql, USER_ID, {
      id: ITEM_ID,
      recurrence: 'every Monday',
      today: '2026-09-05',
    });
    expect(sql.calls[1].values).toContain('2026-09-07');
    expect(sql.calls[1].values).toContain('every monday');
  });

  it('removes recurrence without clearing the due date', async () => {
    const sql = createMockSql([[existing], [{ ...existing, recurrence: null }]]);
    const response = await updateTaskItem(sql, USER_ID, { id: ITEM_ID, recurrence: null });
    expect((await response.json()).item.dueDate).toBe('2026-09-05');
    expect(valueAfter(sql.calls[1], 'due_date     = CASE WHEN ')).toBe(false);
    expect(valueAfter(sql.calls[1], 'recurrence = CASE WHEN ')).toBe(true);
  });

  it('clears recurrence when the date is removed', async () => {
    const sql = createMockSql([[existing], [{ ...existing, dueDate: null, recurrence: null }]]);
    await updateTaskItem(sql, USER_ID, { id: ITEM_ID, dueDate: null });
    const query = sql.calls[1];
    const index = query.text
      .split('?')
      .findIndex((part) => part.includes('recurrence = CASE WHEN '));
    expect(query.values.slice(index, index + 2)).toEqual([true, null]);
  });

  it('does not allow recurrence on a divider', async () => {
    const sql = createMockSql([[{ id: ITEM_ID, kind: 'divider' }]]);
    expect(
      (await updateTaskItem(sql, USER_ID, { id: ITEM_ID, recurrence: 'every day' })).status,
    ).toBe(400);
  });
});

it('preserves database timestamp precision for reopening completed tasks', async () => {
  const completedAt = '2026-09-05 12:34:56.123456+00';
  const sql = createMockSql([[{ id: ITEM_ID, completedAt }], [{ id: ITEM_ID, completedAt: null }]]);
  expect((await updateTaskItem(sql, USER_ID, { id: ITEM_ID, completed: false })).status).toBe(200);
  expect(sql.calls[0].text).toContain('completed_at::text AS "completedAt"');
  expect(sql.calls[1].values).toContain(completedAt);
});

it('rejects completing a stale recurring occurrence after recurrence was removed', async () => {
  const sql = createMockSql([[{ id: ITEM_ID, recurrence: null, dueDate: '2026-09-05' }]]);
  const response = await updateTaskItem(sql, USER_ID, {
    id: ITEM_ID,
    completed: true,
    today: '2026-09-05',
    expectedDueDate: '2026-09-05',
  });
  expect(response.status).toBe(409);
  expect(sql.calls).toHaveLength(1);
});

describe('estimated task duration', () => {
  it.each([null, 1, 90, 1440])(
    'creates an unscheduled task with duration %s',
    async (durationMinutes) => {
      const sql = createMockSql([[{ id: ITEM_ID, content: 'Plan', durationMinutes }]]);
      const response = await createTaskItem(sql, USER_ID, { content: 'Plan', durationMinutes });
      expect(response.status).toBe(201);
      expect((await response.json()).item.durationMinutes).toBe(durationMinutes);
      expect(sql.calls[0].text).toContain('duration_minutes');
      expect(sql.calls[0].values.at(-3)).toBe(durationMinutes);
    },
  );

  it.each([0, -1, 1.5, 1441, '30', '', true])(
    'rejects invalid duration %s on create and update',
    async (durationMinutes) => {
      const createSql = createMockSql();
      expect(
        (await createTaskItem(createSql, USER_ID, { content: 'Plan', durationMinutes })).status,
      ).toBe(400);
      expect(createSql.calls).toHaveLength(0);
      const updateSql = createMockSql([[{ id: ITEM_ID, kind: 'task' }]]);
      expect(
        (await updateTaskItem(updateSql, USER_ID, { id: ITEM_ID, durationMinutes })).status,
      ).toBe(400);
      expect(updateSql.calls).toHaveLength(1);
    },
  );

  it.each([60, null])('updates or clears an estimate with %s', async (durationMinutes) => {
    const sql = createMockSql([
      [{ id: ITEM_ID, kind: 'task' }],
      [{ id: ITEM_ID, durationMinutes }],
    ]);
    const response = await updateTaskItem(sql, USER_ID, { id: ITEM_ID, durationMinutes });
    expect(response.status).toBe(200);
    const update = sql.calls.find((call) => call.text.includes('UPDATE task_items t SET'));
    const before = update.text.split('duration_minutes = CASE WHEN ')[0];
    const index = (before.match(/\?/g) || []).length;
    expect(update.values.slice(index, index + 2)).toEqual([true, durationMinutes]);
  });

  it('preserves an estimate when editing another field', async () => {
    const sql = createMockSql([[{ id: ITEM_ID, kind: 'task' }], [{ id: ITEM_ID }]]);
    expect((await updateTaskItem(sql, USER_ID, { id: ITEM_ID, content: 'Changed' })).status).toBe(
      200,
    );
    const update = sql.calls.find((call) => call.text.includes('UPDATE task_items t SET'));
    const index = (update.text.split('duration_minutes = CASE WHEN ')[0].match(/\?/g) || []).length;
    expect(update.values[index]).toBe(false);
  });

  it.each([30, null])('refuses duration %s when creating dividers', async (durationMinutes) => {
    const sql = createMockSql();
    expect((await createTaskItem(sql, USER_ID, { kind: 'divider', durationMinutes })).status).toBe(
      400,
    );
    expect(sql.calls).toHaveLength(0);
  });

  it.each([30, null])('refuses duration %s when updating dividers', async (durationMinutes) => {
    const sql = createMockSql([[{ id: ITEM_ID, kind: 'divider' }]]);
    expect((await updateTaskItem(sql, USER_ID, { id: ITEM_ID, durationMinutes })).status).toBe(400);
    expect(sql.calls).toHaveLength(1);
  });

  it('includes estimates in calendar results', async () => {
    const sql = createMockSql([[{ id: ITEM_ID, durationMinutes: 90 }]]);
    const response = await getTaskItems(
      sql,
      USER_ID,
      url('?view=calendar&from=2026-10-01&to=2026-10-31'),
    );
    expect((await response.json()).items[0].durationMinutes).toBe(90);
    expect(sql.calls[0].text).toContain('t.duration_minutes AS "durationMinutes"');
  });
});

describe('project deletion count', () => {
  it('counts tasks across projects in one owner-scoped query, including completed tasks', async () => {
    const sql = createMockSql([[{ count: 603 }]]);
    const response = await getTaskItems(
      sql,
      USER_ID,
      url(`?view=count&projects=${PROJECT_ID},${ITEM_ID}`),
    );
    expect(await response.json()).toEqual({ count: 603 });
    expect(sql.calls).toHaveLength(1);
    expect(sql.calls[0].values).toEqual([USER_ID, [PROJECT_ID, ITEM_ID]]);
    expect(sql.calls[0].text).toContain("kind = 'task'");
    expect(sql.calls[0].text).not.toContain('completed_at IS NULL');
  });
  it('rejects invalid project ids without querying', async () => {
    const sql = createMockSql();
    expect((await getTaskItems(sql, USER_ID, url('?view=count&projects=bad'))).status).toBe(400);
    expect(sql.calls).toHaveLength(0);
  });
});

describe('anchored divider insertion', () => {
  it('refuses a missing or foreign anchor before inserting', async () => {
    const sql = createMockSql([[]]);
    const response = await createTaskItem(sql, USER_ID, { kind: 'divider', afterId: ITEM_ID });
    expect(response.status).toBe(404);
    expect(sql.calls.some((call) => call.text.includes('INSERT'))).toBe(false);
  });
});

describe('a task made from a document', () => {
  const DOCUMENT_ID = '99999999-9999-4999-8999-999999999999';

  it('remembers the document it was suggested from', async () => {
    const sql = createMockSql([
      [{ id: DOCUMENT_ID, title: 'Kick-off' }],
      [{ id: ITEM_ID, content: 'Send it' }],
    ]);
    const response = await createTaskItem(sql, USER_ID, {
      content: 'Send it',
      sourceDocumentId: DOCUMENT_ID,
    });
    expect(response.status).toBe(201);
    expect((await response.json()).item.sourceDocument).toEqual({
      id: DOCUMENT_ID,
      title: 'Kick-off',
    });
    expect(sql.calls[0].text).toContain('FROM documents');
    expect(sql.calls[0].values).toEqual([DOCUMENT_ID, USER_ID]);
    expect(sql.calls[1].text).toContain('source_document_id');
    expect(sql.calls[1].values.at(-2)).toBe(DOCUMENT_ID);
  });

  it('has no source unless one is named', async () => {
    const sql = createMockSql([[{ id: ITEM_ID, content: 'Send it' }]]);
    await createTaskItem(sql, USER_ID, { content: 'Send it' });
    expect(sql.calls[0].values.at(-1)).toBeNull();
  });

  it.each([
    ['a document that is not the caller’s', DOCUMENT_ID, 1],
    ['an id that is not one', 'nope', 0],
  ])('refuses %s', async (_name, sourceDocumentId, reads) => {
    const sql = createMockSql([[]]);
    const response = await createTaskItem(sql, USER_ID, { content: 'Send it', sourceDocumentId });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Document not found' });
    expect(sql.calls).toHaveLength(reads);
  });
});

describe('a task made from a commitment', () => {
  const COMMITMENT_ID = '88888888-8888-4888-8888-888888888888';
  const MESSAGE_ID = '77777777-7777-4777-8777-777777777777';
  const found = {
    id: COMMITMENT_ID,
    messageId: MESSAGE_ID,
    subject: 'Deck',
    status: 'open',
    taken: false,
  };

  it('remembers the commitment it was made from', async () => {
    const sql = createMockSql([[found], [{ id: ITEM_ID, content: 'Send the deck' }]]);
    const response = await createTaskItem(sql, USER_ID, {
      content: 'Send the deck',
      sourceCommitmentId: COMMITMENT_ID,
    });
    expect(response.status).toBe(201);
    expect((await response.json()).item.sourceCommitment).toEqual({
      id: COMMITMENT_ID,
      messageId: MESSAGE_ID,
      subject: 'Deck',
    });
    expect(sql.calls[0].text).toContain('FROM commitments');
    expect(sql.calls[0].values).toContain(COMMITMENT_ID);
    expect(sql.calls[0].values).toContain(USER_ID);
    expect(sql.calls[1].text).toContain('source_commitment_id');
    expect(sql.calls[1].values.at(-1)).toBe(COMMITMENT_ID);
  });

  it('has no commitment unless one is named', async () => {
    const sql = createMockSql([[{ id: ITEM_ID, content: 'Send it' }]]);
    await createTaskItem(sql, USER_ID, { content: 'Send it' });
    expect(sql.calls[0].text).toContain('source_commitment_id');
    expect(sql.calls[0].values.at(-1)).toBeNull();
  });

  it.each([
    ['a commitment that is not the caller’s', COMMITMENT_ID, 1],
    ['an id that is not one', 'nope', 0],
  ])('refuses %s', async (_name, sourceCommitmentId, reads) => {
    const sql = createMockSql([[]]);
    const response = await createTaskItem(sql, USER_ID, { content: 'Send it', sourceCommitmentId });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Commitment not found' });
    expect(sql.calls).toHaveLength(reads);
  });

  it('refuses a commitment that already has a task', async () => {
    const sql = createMockSql([[{ ...found, taken: true }]]);
    const response = await createTaskItem(sql, USER_ID, {
      content: 'Send it',
      sourceCommitmentId: COMMITMENT_ID,
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'This commitment already has a task' });
    expect(sql.calls).toHaveLength(1);
  });

  it.each(['completed', 'dismissed'])('refuses a commitment that is %s', async (status) => {
    const sql = createMockSql([[{ ...found, status }]]);
    const response = await createTaskItem(sql, USER_ID, {
      content: 'Send it',
      sourceCommitmentId: COMMITMENT_ID,
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'This commitment is no longer open' });
    expect(sql.calls).toHaveLength(1);
  });

  it('refuses the second of two tasks made at once', async () => {
    const race = Object.assign(new Error('duplicate key'), {
      code: '23505',
      constraint_name: 'task_items_source_commitment_idx',
    });
    const sql = createMockSql([[found], race]);
    const response = await createTaskItem(sql, USER_ID, {
      content: 'Send it',
      sourceCommitmentId: COMMITMENT_ID,
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'This commitment already has a task' });
  });
});

describe('Projects tree API additions', () => {
  const CHILD_ID = '33333333-3333-4333-8333-333333333333';

  it('GET /task-items?view=tree returns all tasks including completed', async () => {
    const sql = createMockSql([
      [
        {
          id: ITEM_ID,
          projectId: PROJECT_ID,
          parentId: null,
          content: 'Parent',
          completedAt: null,
        },
        {
          id: CHILD_ID,
          projectId: PROJECT_ID,
          parentId: ITEM_ID,
          content: 'Child',
          completedAt: '2026-07-14T10:00:00Z',
        },
      ],
    ]);

    const response = await getTaskItems(sql, USER_ID, url('?view=tree'));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.items).toHaveLength(2);
    expect(body.truncated).toBe(false);
    expect(sql.calls[0].text).toContain("t.kind = 'task'");
    expect(sql.calls[0].text).not.toContain('completed_at IS NULL');
    expect(sql.calls[0].values).toContain(MAX_TREE_TASKS + 1);
  });

  it('GET /task-items?view=tree reports truncated when the cap cuts the tree', async () => {
    const rows = Array.from({ length: MAX_TREE_TASKS + 1 }, (_, index) => ({
      id: `11111111-1111-4111-8111-${String(index).padStart(12, '0')}`,
      projectId: PROJECT_ID,
      parentId: null,
      content: `Task ${index}`,
      completedAt: null,
    }));
    const sql = createMockSql([rows]);

    const response = await getTaskItems(sql, USER_ID, url('?view=tree'));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.items).toHaveLength(MAX_TREE_TASKS);
    expect(body.truncated).toBe(true);
    expect(body.items.at(-1).content).toBe(`Task ${MAX_TREE_TASKS - 1}`);
  });

  it('PATCH /task-items with cascade=true completes open descendants and reports changedIds', async () => {
    const sql = createMockSql([
      [{ id: ITEM_ID, kind: 'task', parentId: null, projectId: PROJECT_ID, completedAt: null }],
      [
        {
          id: ITEM_ID,
          kind: 'task',
          parentId: null,
          projectId: PROJECT_ID,
          completedAt: '2026-07-14T10:00:00Z',
        },
      ],
      [{ id: CHILD_ID }],
    ]);

    const response = await updateTaskItem(sql, USER_ID, {
      id: ITEM_ID,
      completed: true,
      cascade: true,
    });

    expect(response.status).toBe(200);
    expect((await response.json()).changedIds).toEqual([ITEM_ID, CHILD_ID]);
  });

  it('PATCH /task-items with cascade=true reopens completed ancestors and reports changedIds', async () => {
    const sql = createMockSql([
      [
        {
          id: CHILD_ID,
          kind: 'task',
          parentId: ITEM_ID,
          projectId: PROJECT_ID,
          completedAt: '2026-07-14T10:00:00Z',
        },
      ],
      [{ id: CHILD_ID, kind: 'task', parentId: ITEM_ID, projectId: PROJECT_ID, completedAt: null }],
      [{ id: ITEM_ID }],
    ]);

    const response = await updateTaskItem(sql, USER_ID, {
      id: CHILD_ID,
      completed: false,
      cascade: true,
    });

    expect(response.status).toBe(200);
    expect((await response.json()).changedIds).toEqual([CHILD_ID, ITEM_ID]);
  });

  it('POST /task-items/batch-complete updates exact ids atomically', async () => {
    const sql = createMockSql([
      [
        { id: ITEM_ID, completedAt: null },
        { id: CHILD_ID, completedAt: null },
      ],
    ]);

    const response = await batchCompleteTaskItems(sql, USER_ID, {
      ids: [ITEM_ID, CHILD_ID],
      completed: false,
    });
    expect(response.status).toBe(200);
    expect((await response.json()).items).toHaveLength(2);
    expect((await batchCompleteTaskItems(sql, USER_ID, { ids: [], completed: true })).status).toBe(
      400,
    );
    expect(
      (await batchCompleteTaskItems(sql, USER_ID, { ids: [ITEM_ID], completed: 'yes' })).status,
    ).toBe(400);
  });
});
