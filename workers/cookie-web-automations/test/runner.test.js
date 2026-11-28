import { describe, expect, test, vi } from 'vitest';
import { executeRun, runDueAutomations } from '../src/runner.js';
import { createMockSql, createTasksService } from './helpers.js';

const NOW = new Date('2026-11-28T00:00:00Z');
const TRIGGER = {
  type: 'schedule',
  time: '00:00',
  days: ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'],
  timeZone: 'Europe/London',
};
const AUTOMATION = {
  id: 'automation-1',
  userId: 'user-1',
  email: 'owner@example.com',
  handler: 'reschedule_overdue',
  trigger: TRIGGER,
};
const ONE_TASK = [[{ mirrored: 0, own: 1 }], [{ id: 'task-1', dueDate: '2026-11-20' }]];
// One claim: the due row, moving its schedule on, and its run row.
const claim = (automation, runId) => [[automation], [], [{ id: runId }]];

// What every tick does before it claims anything: settle unfinished runs,
// drop old ones, then read the Todoist connections and the system
// automations (none here; test/systemAutomations.test.js covers those).
const START = [[], [], [], []];

describe('runDueAutomations', () => {
  test('claims a due automation, moves its schedule on, runs it and records the outcome', async () => {
    const sql = createMockSql([
      ...START,
      ...claim(AUTOMATION, 'run-1'),
      ...ONE_TASK,
      [], // settle the run
      [], // nothing else is due
    ]);
    const tasks = createTasksService();
    const report = vi.fn();

    await expect(runDueAutomations(sql, { TASKS: tasks }, NOW, report)).resolves.toBe(1);

    const calls = sql.calls.slice(START.length);
    expect(calls[0].text).toContain('FOR UPDATE OF a SKIP LOCKED');
    expect(calls[0].values[0]).toEqual(NOW);
    // The schedule moves to the next midnight, never staying due.
    expect(calls[1].values).toEqual([new Date('2026-11-29T00:00:00Z'), true, 'automation-1']);
    expect(calls[2].values).toEqual(['automation-1', 'user-1']);
    expect(tasks.calls).toHaveLength(1);
    expect(calls[5].values).toEqual(['succeeded', 'Moved 1 overdue task to today.', 'run-1']);
    expect(report).not.toHaveBeenCalled();
  });

  test('does nothing more when no automation is due', async () => {
    const sql = createMockSql([...START, []]);
    const tasks = createTasksService();

    await expect(runDueAutomations(sql, { TASKS: tasks }, NOW, vi.fn())).resolves.toBe(0);
    expect(sql.calls).toHaveLength(START.length + 1);
    expect(tasks.calls).toEqual([]);
  });

  test('marks runs that never finished as failed before claiming anything', async () => {
    const sql = createMockSql([...START, []]);
    await runDueAutomations(sql, { TASKS: createTasksService() }, NOW, vi.fn());

    expect(sql.calls[0].text).toContain("status = 'running'");
    expect(sql.calls[0].text).toContain("SET status = 'failed'");
    // Then runs past their keep, then the system automations, then claims.
    expect(sql.calls[1].text).toContain(
      "DELETE FROM automation_runs WHERE started_at < now() - interval '30 days'",
    );
    expect(sql.calls[2].text).toContain('FROM todoist_connections');
  });

  test('claims each automation in a transaction of its own, only when its turn comes', async () => {
    const second = { ...AUTOMATION, id: 'automation-2', userId: 'user-2' };
    const sql = createMockSql([
      ...START,
      ...claim(AUTOMATION, 'run-1'),
      ...ONE_TASK,
      [],
      ...claim(second, 'run-2'),
      ...ONE_TASK,
      [],
      [],
    ]);
    const tasks = createTasksService();

    await expect(runDueAutomations(sql, { TASKS: tasks }, NOW, vi.fn())).resolves.toBe(2);

    // Two claims and the look that found nothing left.
    expect(sql.begin).toHaveBeenCalledTimes(3);
    // The second automation's schedule moved only after the first had run.
    const firstSettled = sql.calls.findIndex((call) => call.values.includes('run-1'));
    const secondClaimed = sql.calls.findIndex((call) => call.values.includes('automation-2'));
    expect(firstSettled).toBeGreaterThan(-1);
    expect(secondClaimed).toBeGreaterThan(firstSettled);
  });

  test('still runs the next automation when recording the first one’s outcome fails', async () => {
    const second = { ...AUTOMATION, id: 'automation-2', userId: 'user-2' };
    const sql = createMockSql([
      ...START,
      ...claim(AUTOMATION, 'run-1'),
      ...ONE_TASK,
      [], // the write that fails below
      ...claim(second, 'run-2'),
      ...ONE_TASK,
      [],
      [],
    ]);
    const answer = sql.getMockImplementation();
    sql.mockImplementation((strings, ...values) => {
      const result = answer(strings, ...values);
      return values.includes('run-1')
        ? result.then(() => Promise.reject(new Error('connection lost')))
        : result;
    });
    const tasks = createTasksService();
    const report = vi.fn();

    await expect(runDueAutomations(sql, { TASKS: tasks }, NOW, report)).resolves.toBe(2);

    expect(tasks.calls.map(({ identity }) => identity.userId)).toEqual(['user-1', 'user-2']);
    expect(sql.calls.at(-2).values).toEqual([
      'succeeded',
      'Moved 1 overdue task to today.',
      'run-2',
    ]);
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith('run_outcome', expect.any(Error), {
      handler: 'reschedule_overdue',
    });
  });

  test('leaves the automations it never reached due when a claim fails', async () => {
    const sql = createMockSql([...START, ...claim(AUTOMATION, 'run-1'), ...ONE_TASK, []]);
    let claims = 0;
    sql.begin.mockImplementation(async (callback) => {
      claims += 1;
      if (claims === 2) throw new Error('connection lost');
      return callback(sql);
    });
    const tasks = createTasksService();

    await expect(runDueAutomations(sql, { TASKS: tasks }, NOW, vi.fn())).rejects.toThrow(
      'connection lost',
    );

    // Only the first automation's schedule was moved on; nothing was written
    // for the ones behind it, so the next tick finds them still due.
    expect(tasks.calls).toHaveLength(1);
    expect(sql.calls.filter((call) => call.text.includes('UPDATE automations'))).toHaveLength(1);
  });

  test('still runs what is due when bringing the system automations in step fails', async () => {
    const sql = createMockSql([[], [], ...claim(AUTOMATION, 'run-1'), ...ONE_TASK, [], []]);
    const answer = sql.getMockImplementation();
    sql.mockImplementation((strings, ...values) =>
      // The upkeep's own read of the connections, not the job's.
      strings.join('?').includes('SELECT user_id AS "userId", enabled')
        ? Promise.reject(new Error('connection lost'))
        : answer(strings, ...values),
    );
    const tasks = createTasksService();
    const report = vi.fn();

    await expect(runDueAutomations(sql, { TASKS: tasks }, NOW, report)).resolves.toBe(1);

    expect(tasks.calls).toHaveLength(1);
    expect(report).toHaveBeenCalledWith('system_automations', expect.any(Error));
  });

  test('switches off an automation whose stored schedule cannot be read, and fails its run', async () => {
    const sql = createMockSql([
      ...START,
      ...claim({ ...AUTOMATION, trigger: { type: 'schedule', time: 'whenever' } }, 'run-1'),
      [],
      [],
    ]);
    const report = vi.fn();

    await runDueAutomations(sql, { TASKS: createTasksService() }, NOW, report);

    const calls = sql.calls.slice(START.length);
    expect(calls[1].values).toEqual([null, false, 'automation-1']);
    expect(calls[3].values).toEqual(['failed', 'The run failed.', 'run-1']);
    expect(report).toHaveBeenCalledWith('schedule', expect.any(Error), {
      handler: 'reschedule_overdue',
    });
  });
});

describe('executeRun', () => {
  test('records a failure the person can act on in the handler’s own words', async () => {
    const sql = createMockSql([...ONE_TASK, []]);
    const tasks = createTasksService(() => ({ status: 500 }));
    const report = vi.fn();

    await expect(
      executeRun(sql, { TASKS: tasks }, AUTOMATION, 'run-1', NOW, report),
    ).resolves.toEqual({
      status: 'failed',
      summary: 'Moved 0 tasks to today; 1 could not be moved.',
    });
    expect(sql.calls[2].values).toEqual([
      'failed',
      'Moved 0 tasks to today; 1 could not be moved.',
      'run-1',
    ]);
    // A failure the run explains is not also an error report.
    expect(report).not.toHaveBeenCalled();
  });

  test('reports an unexpected failure and keeps its detail out of the summary', async () => {
    const sql = createMockSql([...ONE_TASK, []]);
    const tasks = {
      call: vi.fn(async () => {
        throw new Error('binding exploded: postgres://secret');
      }),
    };
    const report = vi.fn();

    const outcome = await executeRun(sql, { TASKS: tasks }, AUTOMATION, 'run-1', NOW, report);

    expect(outcome).toEqual({ status: 'failed', summary: 'The run failed.' });
    expect(report).toHaveBeenCalledWith('run', expect.any(Error), {
      handler: 'reschedule_overdue',
    });
  });

  test('fails a run whose job no longer exists without calling anything', async () => {
    const sql = createMockSql([[]]);
    const tasks = createTasksService();

    const outcome = await executeRun(
      sql,
      { TASKS: tasks },
      { ...AUTOMATION, handler: 'constructor' },
      'run-1',
      NOW,
      vi.fn(),
    );

    expect(outcome).toEqual({
      status: 'failed',
      summary: 'This automation is no longer available.',
    });
    expect(tasks.calls).toEqual([]);
  });
});
