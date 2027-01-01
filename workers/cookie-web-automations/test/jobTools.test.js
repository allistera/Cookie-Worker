import { describe, expect, test } from 'vitest';
import { JOB_TOOLS, MAX_MOVES_PER_RUN, RunError } from '../src/jobTools.js';
import { createMockSql, createTasksService } from './helpers.js';

const identity = { userId: 'user-1', email: 'owner@example.com' };
const NOW = new Date('2026-11-28T00:02:00Z');

/**
 * Calls one job tool the way tools.js does, and answers with the sentence it
 * gave back. The tools take no arguments and use no API client.
 *
 * @param {string} name @param {any} sql @param {any} tasks @param {string} [timeZone]
 */
async function callJob(name, sql, tasks, timeZone = 'Europe/London') {
  const tool = JOB_TOOLS.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`No job tool named ${name}`);
  const result = await tool.run({}, null, {
    sql,
    services: { TASKS: tasks },
    identity,
    timeZone,
    now: NOW,
  });
  expect(Object.keys(result)).toEqual(['done']);
  return /** @type {string} */ (result.done);
}

/** @param {any} sql @param {any} tasks @param {string} [timeZone] */
function run(sql, tasks, timeZone = 'Europe/London') {
  return callJob('cookie_reschedule_overdue_tasks', sql, tasks, timeZone);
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

describe('cookie_reschedule_overdue_tasks', () => {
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

describe('cookie_sync_todoist', () => {
  /** @param {any} tasks */
  const sync = (tasks) => callJob('cookie_sync_todoist', createMockSql(), tasks);

  test('runs the same sync as Settings does, as the owner, and says what it brought', async () => {
    const tasks = createTasksService(() => ({
      status: 200,
      body: { todoist: { lastSyncSummary: { tasks: 12, projects: 3, pushed: 0 } } },
    }));

    await expect(sync(tasks)).resolves.toBe('Synced 12 tasks and 3 projects from Todoist.');

    expect(tasks.calls).toEqual([
      { identity, call: { method: 'POST', path: '/tasks/todoist/sync' } },
    ]);
  });

  test('mentions the completions it sent to Todoist', async () => {
    const tasks = createTasksService(() => ({
      status: 200,
      body: { todoist: { lastSyncSummary: { tasks: 1, projects: 1, pushed: 2 } } },
    }));

    await expect(sync(tasks)).resolves.toBe(
      'Synced 1 task and 1 project from Todoist. Sent 2 completions to Todoist.',
    );
  });

  test.each([
    [404, { error: 'Connect Todoist first' }, 'Todoist is not connected.'],
    [
      409,
      { error: 'Todoist rejected the saved token. Enter a new one.' },
      'Todoist rejected the saved token. Enter a new one.',
    ],
    [502, { error: 'Todoist responded 503.' }, 'Todoist responded 503.'],
    [429, { error: 'Too many syncs. Try again shortly.' }, 'Too many syncs. Try again shortly.'],
    [502, null, 'The Todoist sync failed.'],
  ])('fails the run in words the person can act on for a %i', async (status, body, message) => {
    const failure = await sync(createTasksService(() => ({ status, body }))).catch(
      (error) => error,
    );

    expect(failure).toBeInstanceOf(RunError);
    expect(failure.message).toBe(message);
  });

  test('treats any other answer as a fault to report, not one to explain', async () => {
    const failure = await sync(createTasksService(() => ({ status: 500 }))).catch((error) => error);

    expect(failure).not.toBeInstanceOf(RunError);
    expect(failure.message).toBe('Todoist sync responded 500');
  });
});

describe('cookie_refresh_ai_today', () => {
  /** @param {any} tasks */
  const refresh = (tasks) => callJob('cookie_refresh_ai_today', createMockSql(), tasks);

  test('asks the Tasks Worker for a scheduled rebuild, as the owner', async () => {
    const tasks = createTasksService(() => ({ status: 200, body: { ok: true } }));

    await expect(refresh(tasks)).resolves.toBe('Rebuilt AI Today.');

    // scheduled=1 keeps a news round-up already built today.
    expect(tasks.calls).toEqual([
      { identity, call: { method: 'POST', path: '/tasks/refresh?scheduled=1' } },
    ]);
  });

  test.each([
    [
      403,
      { error: 'Refresh is limited to the mailbox owner' },
      'AI Today is limited to the mailbox owner.',
    ],
    [
      429,
      { error: 'Too many refreshes. Try again shortly.' },
      'Too many refreshes. Try again shortly.',
    ],
    [
      501,
      { error: 'Refresh is not configured for this deployment' },
      'Refresh is not configured for this deployment',
    ],
    [502, { error: 'Failed to refresh' }, 'AI Today could not be rebuilt.'],
  ])('fails the run in words the person can act on for a %i', async (status, body, message) => {
    const failure = await refresh(createTasksService(() => ({ status, body }))).catch(
      (error) => error,
    );

    expect(failure).toBeInstanceOf(RunError);
    expect(failure.message).toBe(message);
  });
});

describe('cookie_refresh_news_picks', () => {
  /** @param {number} status @param {unknown} body */
  const refresh = (status, body) => {
    const tasks = createTasksService(() => ({ status, body }));
    return { tasks, result: callJob('cookie_refresh_news_picks', createMockSql(), tasks) };
  };

  test('asks the Tasks Worker for the picks, as the owner', async () => {
    const { tasks, result } = refresh(200, { stories: 8, failedSources: [] });
    await result;
    expect(tasks.calls).toEqual([
      { identity, call: { method: 'POST', path: '/tasks/news-picks/refresh' } },
    ]);
  });

  test.each([
    [{ stories: 8, failedSources: [] }, 'Picked 8 stories.'],
    [{ stories: 1, failedSources: [] }, 'Picked 1 story.'],
    [
      { stories: 8, failedSources: ['GitHub Blog', 'Hugging Face'] },
      'Picked 8 stories. Could not read GitHub Blog, Hugging Face.',
    ],
    [
      { stories: 8, failedSources: [], summariesFailed: true },
      'Picked 8 stories. Their summaries could not be written.',
    ],
    [{ stories: 0, failedSources: [] }, 'No stories were worth picking today.'],
  ])('reports what it picked: %j', async (body, message) => {
    await expect(refresh(200, body).result).resolves.toBe(message);
  });

  test.each([
    [
      502,
      { error: 'Failed to refresh', reason: 'sources' },
      'None of the news sources could be read.',
    ],
    [502, { error: 'Failed to refresh', reason: 'scoring' }, 'The stories could not be scored.'],
    [502, { error: 'Failed to refresh', reason: 'timeout' }, 'Picking the news took too long.'],
    [502, { error: 'Failed to refresh', reason: 'unknown' }, 'The news could not be picked.'],
    [403, { error: 'x' }, 'News picks are limited to the mailbox owner.'],
    [
      429,
      { error: 'Too many refreshes. Try again shortly.' },
      'Too many refreshes. Try again shortly.',
    ],
  ])('explains a failure: %i %j', async (status, body, message) => {
    const failure = await refresh(status, body).result.catch((error) => error);
    expect(failure).toBeInstanceOf(RunError);
    expect(failure.message).toBe(message);
  });
});

describe('the job tools', () => {
  test('are the four whole jobs, each taking no arguments', () => {
    expect(JOB_TOOLS.map((tool) => tool.name)).toEqual([
      'cookie_reschedule_overdue_tasks',
      'cookie_sync_todoist',
      'cookie_refresh_ai_today',
      'cookie_refresh_news_picks',
    ]);
    for (const tool of JOB_TOOLS) {
      expect(tool.inputSchema.safeParse({}).success).toBe(true);
      expect(tool.description).not.toBe('');
    }
  });
});
