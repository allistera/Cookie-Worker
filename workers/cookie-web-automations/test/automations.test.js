import { describe, expect, test, vi } from 'vitest';
import {
  createAutomation,
  deleteAutomation,
  listAutomations,
  listRuns,
  runAutomationNow,
  updateAutomation,
} from '../src/automations.js';
import { createMockSql, createTasksService } from './helpers.js';

const NOW = new Date('2026-11-28T15:00:00Z');
const USER = '22222222-2222-4222-8222-222222222222';
const ID = '11111111-1111-4111-8111-111111111111';
const TRIGGER = {
  type: 'schedule',
  time: '00:00',
  days: ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'],
  timeZone: 'Europe/London',
};
const NEXT_MIDNIGHT = new Date('2026-11-29T00:00:00Z');

describe('listAutomations', () => {
  test('answers with the caller’s own automations, uncached, system ones last', async () => {
    const rows = [{ id: ID, name: 'Reschedule Overdue Tasks to Today', system: false }];
    // The Todoist connections, the existing system rows, then the list.
    const sql = createMockSql([[], [], rows]);

    const response = await listAutomations(sql, USER, {}, NOW, vi.fn());

    expect(await response.json()).toEqual({ automations: rows });
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(sql.calls[2].values).toEqual([USER]);
    expect(sql.calls[2].text).toContain('ORDER BY system, created_at, id');
  });

  test('brings the caller’s system automations in step with Settings before listing', async () => {
    const sql = createMockSql([
      [{ userId: USER, enabled: true, timeZone: 'Europe/London' }],
      [],
      [], // the insert of the missing Todoist automation
      [{ id: 'system-1', handler: 'todoist_sync', system: true }],
    ]);

    const response = await listAutomations(sql, USER, {}, NOW, vi.fn());

    // Only this person's settings are read.
    expect(sql.calls[0].values).toEqual([USER, USER]);
    expect(sql.calls[2].text).toContain('INSERT INTO automations');
    expect((await response.json()).automations).toEqual([
      { id: 'system-1', handler: 'todoist_sync', system: true },
    ]);
  });

  test('still answers with the list when that upkeep fails, and reports it', async () => {
    const rows = [{ id: ID }];
    const sql = createMockSql([rows]);
    const answer = sql.getMockImplementation();
    sql.mockImplementation((strings, ...values) =>
      strings.join('?').includes('FROM todoist_connections')
        ? Promise.reject(new Error('connection lost'))
        : answer(strings, ...values),
    );
    const report = vi.fn();

    const response = await listAutomations(sql, USER, {}, NOW, report);

    expect(await response.json()).toEqual({ automations: rows });
    expect(report).toHaveBeenCalledWith('system_automations', expect.any(Error));
  });
});

describe('createAutomation', () => {
  test('stores a built-in automation under its own name with its first run time', async () => {
    const sql = createMockSql([[], [{ count: 0 }], [{ id: ID }]]);

    const response = await createAutomation(
      sql,
      'user-1',
      { handler: 'reschedule_overdue', trigger: TRIGGER },
      NOW,
    );

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ automation: { id: ID } });
    expect(sql.calls[2].values).toEqual([
      'user-1',
      'Reschedule Overdue Tasks to Today',
      'reschedule_overdue',
      TRIGGER,
      NEXT_MIDNIGHT,
    ]);
  });

  test('keeps a name the person gave it', async () => {
    const sql = createMockSql([[], [{ count: 0 }], [{ id: ID }]]);

    await createAutomation(
      sql,
      'user-1',
      { handler: 'reschedule_overdue', trigger: TRIGGER, name: '  Clean slate  ' },
      NOW,
    );

    expect(sql.calls[2].values[1]).toBe('Clean slate');
  });

  test.each([
    ['an unknown job', { handler: 'send_everything', trigger: TRIGGER }],
    ['an inherited property name as the job', { handler: 'toString', trigger: TRIGGER }],
    [
      'a schedule with no days',
      { handler: 'reschedule_overdue', trigger: { ...TRIGGER, days: [] } },
    ],
    ['a blank name', { handler: 'reschedule_overdue', trigger: TRIGGER, name: '   ' }],
    // Jobs Cookie schedules itself are not for creating here.
    ['the Todoist sync', { handler: 'todoist_sync', trigger: TRIGGER }],
    ['the AI Today refresh', { handler: 'ai_today', trigger: TRIGGER }],
  ])('refuses %s before touching the database', async (_label, body) => {
    const sql = createMockSql();

    const response = await createAutomation(sql, 'user-1', body, NOW);

    expect(response.status).toBe(400);
    expect(sql.calls).toEqual([]);
  });

  test('refuses another automation once the account has its limit', async () => {
    const sql = createMockSql([[], [{ count: 20 }]]);

    const response = await createAutomation(
      sql,
      'user-1',
      { handler: 'reschedule_overdue', trigger: TRIGGER },
      NOW,
    );

    expect(response.status).toBe(409);
    expect(sql.calls).toHaveLength(2);
  });

  test('does not count system automations towards the account’s limit', async () => {
    const sql = createMockSql([[], [{ count: 19 }], [{ id: ID }]]);

    await createAutomation(sql, 'user-1', { handler: 'reschedule_overdue', trigger: TRIGGER }, NOW);

    expect(sql.calls[1].text).toContain('AND NOT system');
  });

  test('counts and inserts in one transaction, under a lock on the account', async () => {
    const sql = createMockSql([[], [{ count: 19 }], [{ id: ID }]]);

    await createAutomation(sql, 'user-1', { handler: 'reschedule_overdue', trigger: TRIGGER }, NOW);

    expect(sql.begin).toHaveBeenCalledTimes(1);
    expect(sql.calls.map((call) => call.text.trim().split(/\s+/).slice(0, 2).join(' '))).toEqual([
      'SELECT pg_advisory_xact_lock(hashtextextended(?,',
      'SELECT count(*)::int',
      'INSERT INTO',
    ]);
    expect(sql.calls[0].values).toEqual(['user-1']);
  });
});

describe('updateAutomation', () => {
  const STORED_NEXT = new Date('2026-11-28T23:00:00Z');
  /** @param {Partial<{trigger: unknown, enabled: boolean, nextRunAt: Date | null, system: boolean}>} [row] */
  const stored = (row = {}) => [
    { trigger: TRIGGER, enabled: true, nextRunAt: STORED_NEXT, ...row },
  ];
  // The UPDATE's parameters: hasName, name, hasTrigger, trigger, enabled, next, id, userId.
  const written = (sql) => sql.calls[1].values;

  test('reads and writes the row inside one transaction, with the row locked', async () => {
    const sql = createMockSql([stored(), [{ id: ID }]]);

    await updateAutomation(sql, 'user-1', { id: ID, name: 'Clean slate' }, NOW);

    expect(sql.begin).toHaveBeenCalledTimes(1);
    expect(sql.calls[0].text).toContain('FOR UPDATE');
  });

  test('a rename leaves the schedule, the switch and the next run exactly as stored', async () => {
    // Renamed between the scheduled time and the tick that would run it: the
    // run must still be due, not pushed to the next day.
    const due = new Date('2026-11-28T14:59:00Z');
    const sql = createMockSql([stored({ nextRunAt: due }), [{ id: ID }]]);

    await updateAutomation(sql, 'user-1', { id: ID, name: ' Clean slate ' }, NOW);

    expect(written(sql)).toEqual([true, 'Clean slate', false, null, true, due, ID, 'user-1']);
  });

  test('a rename keeps a switch-off that landed just before it', async () => {
    // The locked read sees the automation already off; the rename writes that
    // back rather than the value an earlier read would have carried.
    const sql = createMockSql([stored({ enabled: false, nextRunAt: null }), [{ id: ID }]]);

    await updateAutomation(sql, 'user-1', { id: ID, name: 'Clean slate' }, NOW);

    expect(written(sql).slice(4, 6)).toEqual([false, null]);
  });

  test('a rename works on an automation whose stored schedule can no longer be read', async () => {
    const sql = createMockSql([
      stored({ trigger: { type: 'schedule', time: 'whenever' } }),
      [{ id: ID, name: 'Clean slate' }],
    ]);

    const response = await updateAutomation(sql, 'user-1', { id: ID, name: 'Clean slate' }, NOW);

    expect(response.status).toBe(200);
  });

  test('switching one off clears its next run', async () => {
    const sql = createMockSql([stored(), [{ id: ID, enabled: false }]]);

    const response = await updateAutomation(sql, 'user-1', { id: ID, enabled: false }, NOW);

    expect(await response.json()).toEqual({ automation: { id: ID, enabled: false } });
    expect(written(sql)).toEqual([false, '', false, null, false, null, ID, 'user-1']);
  });

  test('switching one back on schedules it from now, not from when it was switched off', async () => {
    const sql = createMockSql([stored({ enabled: false, nextRunAt: null }), [{ id: ID }]]);

    await updateAutomation(sql, 'user-1', { id: ID, enabled: true }, NOW);

    expect(written(sql).slice(4, 6)).toEqual([true, NEXT_MIDNIGHT]);
  });

  test('switching on an automation that is already on keeps its next run', async () => {
    const sql = createMockSql([stored(), [{ id: ID }]]);

    await updateAutomation(sql, 'user-1', { id: ID, enabled: true }, NOW);

    expect(written(sql).slice(4, 6)).toEqual([true, STORED_NEXT]);
  });

  test('a new time moves the next run and leaves a switched-off automation off', async () => {
    const evening = { ...TRIGGER, time: '18:00' };
    const on = createMockSql([stored(), [{ id: ID }]]);
    await updateAutomation(on, 'user-1', { id: ID, trigger: evening }, NOW);
    expect(written(on).slice(2, 6)).toEqual([
      true,
      evening,
      true,
      new Date('2026-11-28T18:00:00Z'),
    ]);

    const off = createMockSql([stored({ enabled: false, nextRunAt: null }), [{ id: ID }]]);
    await updateAutomation(off, 'user-1', { id: ID, trigger: evening }, NOW);
    expect(written(off).slice(2, 6)).toEqual([true, evening, false, null]);
  });

  test('refuses to switch on an automation whose stored schedule cannot be read', async () => {
    const sql = createMockSql([
      stored({ enabled: false, nextRunAt: null, trigger: { type: 'schedule', time: 'whenever' } }),
    ]);

    const response = await updateAutomation(sql, 'user-1', { id: ID, enabled: true }, NOW);

    expect(response.status).toBe(400);
    expect(sql.calls).toHaveLength(1);
  });

  test.each([
    ['no id', { enabled: false }],
    ['a malformed id', { id: 'automation-1', enabled: false }],
    ['no change', { id: ID }],
    ['a blank name', { id: ID, name: '' }],
    ['enabled that is not a boolean', { id: ID, enabled: 'yes' }],
    ['a bad schedule', { id: ID, trigger: { ...TRIGGER, time: 'noon' } }],
  ])('refuses %s before touching the database', async (_label, body) => {
    const sql = createMockSql();

    const response = await updateAutomation(sql, 'user-1', body, NOW);

    expect(response.status).toBe(400);
    expect(sql.calls).toEqual([]);
  });

  test.each([
    ['switching', { enabled: false }],
    ['rescheduling', { trigger: TRIGGER }],
    ['renaming', { name: 'Mine now' }],
  ])('refuses %s a system automation, whose settings live elsewhere', async (_label, change) => {
    const sql = createMockSql([stored({ system: true })]);

    const response = await updateAutomation(sql, 'user-1', { id: ID, ...change }, NOW);

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'This automation is managed in Settings' });
    // Read under the lock, never written.
    expect(sql.calls).toHaveLength(1);
  });

  test('answers 404 for an automation that is not the caller’s', async () => {
    const sql = createMockSql([[]]);

    const response = await updateAutomation(sql, 'user-2', { id: ID, enabled: false }, NOW);

    expect(response.status).toBe(404);
    expect(sql.calls[0].values).toEqual([ID, 'user-2']);
    expect(sql.calls).toHaveLength(1);
  });
});

describe('deleteAutomation', () => {
  test('deletes the caller’s automation', async () => {
    const sql = createMockSql([[{ id: ID }]]);

    const response = await deleteAutomation(sql, 'user-1', { id: ID });

    expect(response.status).toBe(204);
    expect(sql.calls[0].values).toEqual([ID, 'user-1']);
  });

  test('answers 404 when there is nothing of the caller’s to delete', async () => {
    const response = await deleteAutomation(createMockSql([[], []]), 'user-2', { id: ID });
    expect(response.status).toBe(404);
  });

  test('refuses to delete a system automation', async () => {
    const sql = createMockSql([[], [{ system: true }]]);

    const response = await deleteAutomation(sql, 'user-1', { id: ID });

    expect(response.status).toBe(409);
    expect(sql.calls[0].text).toContain('AND NOT system');
  });
});

describe('runAutomationNow', () => {
  test('runs the automation, records it as a manual run and answers with the outcome', async () => {
    const sql = createMockSql([
      [
        {
          id: ID,
          name: 'Clean slate',
          userId: 'user-1',
          email: 'owner@example.com',
          handler: 'reschedule_overdue',
          trigger: TRIGGER,
        },
      ],
      [{ id: 'run-1', startedAt: '2026-11-28T15:00:00.000Z' }],
      [{ mirrored: 0, own: 1 }],
      [{ id: 'task-1', dueDate: '2026-11-20' }],
      [],
    ]);
    const tasks = createTasksService();

    const response = await runAutomationNow(
      sql,
      'user-1',
      { id: ID },
      { TASKS: tasks },
      NOW,
      vi.fn(),
    );

    expect(await response.json()).toEqual({
      run: {
        id: 'run-1',
        automationId: ID,
        automationName: 'Clean slate',
        trigger: 'manual',
        startedAt: '2026-11-28T15:00:00.000Z',
        status: 'succeeded',
        summary: 'Moved 1 overdue task to today.',
      },
    });
    expect(sql.calls[1].text).toContain("'manual'");
    expect(tasks.calls[0].identity).toEqual({ userId: 'user-1', email: 'owner@example.com' });
  });

  test('answers 404, and runs nothing, for an automation that is not the caller’s', async () => {
    const sql = createMockSql([[]]);
    const tasks = createTasksService();

    const response = await runAutomationNow(
      sql,
      'user-2',
      { id: ID },
      { TASKS: tasks },
      NOW,
      vi.fn(),
    );

    expect(response.status).toBe(404);
    expect(sql.calls).toHaveLength(1);
    expect(tasks.calls).toEqual([]);
  });
});

describe('listRuns', () => {
  test('answers with the caller’s latest runs, uncached', async () => {
    const rows = [{ id: 'run-1', automationName: 'Clean slate', status: 'succeeded' }];
    const sql = createMockSql([rows]);

    const response = await listRuns(sql, 'user-1');

    expect(await response.json()).toEqual({ runs: rows });
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(sql.calls[0].values).toEqual(['user-1', 5, 30]);
  });

  test('takes at most a few runs from each automation, so an hourly one cannot fill the list', async () => {
    const sql = createMockSql([[]]);

    await listRuns(sql, 'user-1');

    expect(sql.calls[0].text).toMatch(
      /PARTITION BY recent\.automation_id[\s\S]*WHERE r\.place <= \?/,
    );
  });
});
