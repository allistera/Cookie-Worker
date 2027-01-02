import { expectContractResponse } from '../../../shared/test/contracts.js';
import { describe, expect, test, vi } from 'vitest';
import {
  createAutomation,
  deleteAutomation,
  dryRunAutomation,
  listAutomationRuns,
  listAutomations,
  listRuns,
  runAutomationNow,
  updateAutomation,
} from '../src/automations.js';
import {
  createMockSql,
  createResponsesApi,
  createTasksService,
  modelAnswer,
  modelToolCall,
} from './helpers.js';

const NOW = new Date('2026-11-28T15:00:00Z');
const USER = '22222222-2222-4222-8222-222222222222';
const ID = '11111111-1111-4111-8111-111111111111';
const TRIGGER = { type: 'cron', expression: '0 0 * * *', timeZone: 'Europe/London' };
// The same schedule in the shape this Worker stored before cron.
const EARLIER_TRIGGER = {
  type: 'schedule',
  time: '00:00',
  days: ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'],
  timeZone: 'Europe/London',
};
const NEXT_MIDNIGHT = new Date('2026-11-29T00:00:00Z');
const INSTRUCTION = 'Move every overdue task to today.';
const BODY = { name: 'Clean slate', instruction: INSTRUCTION, trigger: TRIGGER };

describe('listAutomations', () => {
  test('answers with the caller’s own automations and their AI Tasks, uncached, system ones last', async () => {
    const rows = [
      { id: ID, name: 'Clean slate', instruction: INSTRUCTION, trigger: TRIGGER, system: false },
    ];
    // The Todoist connections, the existing system rows, then the list.
    const sql = createMockSql([[], [], rows]);

    const response = await listAutomations(sql, USER, {}, NOW, vi.fn());

    expect(await response.json()).toEqual({ automations: rows });
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(sql.calls[2].values).toEqual([USER]);
    expect(sql.calls[2].text).toContain('instruction');
    expect(sql.calls[2].text).toContain('ORDER BY system, created_at, id');
  });

  test('answers a schedule stored in an earlier shape as the cron trigger it is', async () => {
    const unreadable = { type: 'schedule', time: 'whenever' };
    const sql = createMockSql([
      [],
      [],
      [
        { id: ID, trigger: EARLIER_TRIGGER },
        { id: 'other', trigger: unreadable },
      ],
    ]);

    const response = await listAutomations(sql, USER, {}, NOW, vi.fn());

    expect((await response.json()).automations).toEqual([
      { id: ID, trigger: TRIGGER },
      // One this code cannot read is answered as it is stored.
      { id: 'other', trigger: unreadable },
    ]);
  });

  test('adds the caller’s missing system automations before listing', async () => {
    const sql = createMockSql([
      [{ userId: USER, enabled: true, timeZone: 'Europe/London' }],
      [],
      [], // the insert of the missing Todoist automation
      [{ id: 'system-1', handler: 'todoist_sync', system: true }],
    ]);

    const response = await listAutomations(sql, USER, {}, NOW, vi.fn());

    // Only this person's connection is read.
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
    sql.mockImplementation((/** @type {any} */ strings, /** @type {any[]} */ ...values) =>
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
  test('saves a new automation with Cookie disabled in the same transaction', async () => {
    const created = { id: ID, trigger: TRIGGER, useCookieMcp: true };
    const sql = createMockSql([[], [{ count: 0 }], [created], []]);

    const response = await createAutomation(sql, USER, { ...BODY, useCookieMcp: false }, NOW);

    expect(await response.json()).toEqual({ automation: { ...created, useCookieMcp: false } });
    expect(sql.begin).toHaveBeenCalledTimes(1);
    expect(sql.calls[3].text).toContain('SET use_cookie_mcp = ?');
    expect(sql.calls[3].values).toEqual([false, ID, USER]);
  });

  test('stores the name, the AI Task and the schedule with its first run time', async () => {
    const created = { id: ID, name: 'Clean slate', instruction: INSTRUCTION, trigger: TRIGGER };
    const sql = createMockSql([[], [{ count: 0 }], [created]]);

    const response = await createAutomation(sql, 'user-1', BODY, NOW);

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ automation: created });
    // Every automation a person makes is carried out by the model.
    expect(sql.calls[2].text).toContain("'agent'");
    expect(sql.calls[2].values).toEqual([
      'user-1',
      'Clean slate',
      INSTRUCTION,
      TRIGGER,
      NEXT_MIDNIGHT,
      [],
    ]);
  });

  test('keeps the MCP connections it is given, each once', async () => {
    const sql = createMockSql([[], [{ count: 0 }], [{ id: ID }]]);

    await createAutomation(sql, 'user-1', { ...BODY, mcpServers: ['todoist', 'todoist'] }, NOW);

    expect(sql.calls[2].values.at(-1)).toEqual(['todoist']);
  });

  test.each([
    ['a server not in the directory', ['nope']],
    ['something that is not a list', 'todoist'],
  ])('refuses %s as its MCP connections', async (_what, mcpServers) => {
    const sql = createMockSql();
    const response = await createAutomation(sql, 'user-1', { ...BODY, mcpServers }, NOW);

    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe(
      'mcpServers must be a list of servers from Connections',
    );
    expect(sql.calls).toHaveLength(0);
  });

  test('trims the name, the AI Task and the schedule', async () => {
    const sql = createMockSql([[], [{ count: 0 }], [{ id: ID }]]);

    await createAutomation(
      sql,
      'user-1',
      {
        name: '  Clean slate  ',
        instruction: `  ${INSTRUCTION}\n`,
        trigger: { type: 'cron', expression: ' 0  0 * * * ', timeZone: ' Europe/London ' },
      },
      NOW,
    );

    expect(sql.calls[2].values.slice(1, 4)).toEqual(['Clean slate', INSTRUCTION, TRIGGER]);
  });

  test('takes an AI Task of exactly the longest length', async () => {
    const sql = createMockSql([[], [{ count: 0 }], [{ id: ID }]]);

    const response = await createAutomation(
      sql,
      'user-1',
      { ...BODY, instruction: 'x'.repeat(2000) },
      NOW,
    );

    expect(response.status).toBe(201);
  });

  test.each([
    ['no name', { instruction: INSTRUCTION, trigger: TRIGGER }, 'name cannot be empty'],
    ['a blank name', { ...BODY, name: '   ' }, 'name cannot be empty'],
    [
      'no AI Task',
      { name: 'Clean slate', trigger: TRIGGER },
      'instruction must be 1 to 2000 characters',
    ],
    ['a blank AI Task', { ...BODY, instruction: '  ' }, 'instruction must be 1 to 2000 characters'],
    [
      'an AI Task that is not text',
      { ...BODY, instruction: ['do it'] },
      'instruction must be 1 to 2000 characters',
    ],
    [
      'an AI Task too long to keep whole',
      { ...BODY, instruction: 'x'.repeat(2001) },
      'instruction must be 1 to 2000 characters',
    ],
    [
      'no schedule',
      { name: 'Clean slate', instruction: INSTRUCTION },
      'trigger must be a cron schedule',
    ],
    [
      'a schedule that runs more than once an hour',
      { ...BODY, trigger: { ...TRIGGER, expression: '*/15 * * * *' } },
      'The minute must be one number from 0 to 59: an automation runs at most once an hour',
    ],
    [
      'a schedule that never falls on a real date',
      { ...BODY, trigger: { ...TRIGGER, expression: '0 9 30 2 *' } },
      'That schedule never falls on a real date',
    ],
  ])('refuses %s before touching the database, saying why', async (_label, body, message) => {
    const sql = createMockSql();

    const response = await createAutomation(sql, 'user-1', body, NOW);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: message });
    expect(sql.calls).toEqual([]);
  });

  test('refuses another automation once the account has its limit', async () => {
    const sql = createMockSql([[], [{ count: 20 }]]);

    const response = await createAutomation(sql, 'user-1', BODY, NOW);

    expect(response.status).toBe(409);
    expect(sql.calls).toHaveLength(2);
  });

  test('does not count system automations towards the account’s limit', async () => {
    const sql = createMockSql([[], [{ count: 19 }], [{ id: ID }]]);

    await createAutomation(sql, 'user-1', BODY, NOW);

    expect(sql.calls[1].text).toContain('AND NOT system');
  });

  test('counts and inserts in one transaction, under a lock on the account', async () => {
    const sql = createMockSql([[], [{ count: 19 }], [{ id: ID }]]);

    await createAutomation(sql, 'user-1', BODY, NOW);

    expect(sql.begin).toHaveBeenCalledTimes(1);
    expect(
      sql.calls.map((/** @type {{text: string}} */ call) =>
        call.text.trim().split(/\s+/).slice(0, 2).join(' '),
      ),
    ).toEqual([
      'SELECT pg_advisory_xact_lock(hashtextextended(?,',
      'SELECT count(*)::int',
      'INSERT INTO',
    ]);
    expect(sql.calls[0].values).toEqual(['user-1']);
  });
});

describe('updateAutomation', () => {
  test('changes Cookie access independently of the third-party connections and schedule', async () => {
    const existing = { trigger: TRIGGER, enabled: true, nextRunAt: NEXT_MIDNIGHT };
    const updated = { id: ID, ...existing, useCookieMcp: false, mcpServers: ['todoist'] };
    const sql = createMockSql([[existing], [], [updated]]);

    const response = await updateAutomation(sql, USER, { id: ID, useCookieMcp: false }, NOW);

    expect(await response.json()).toEqual({
      automation: { ...updated, nextRunAt: NEXT_MIDNIGHT.toISOString() },
    });
    expect(sql.calls[1].values).toEqual([false, ID, USER]);
    expect(sql.calls[2].values).toContain(NEXT_MIDNIGHT);
  });

  const STORED_NEXT = new Date('2026-11-28T23:00:00Z');
  /** @param {Partial<{trigger: unknown, enabled: boolean, nextRunAt: Date | null}>} [row] */
  const stored = (row = {}) => [
    { trigger: TRIGGER, enabled: true, nextRunAt: STORED_NEXT, ...row },
  ];
  // The UPDATE's parameters: hasName, name, hasInstruction, instruction,
  // hasTrigger, trigger, enabled, next, hasMcpServers, mcpServers, id, userId.
  /** @param {any} sql */
  const written = (sql) => sql.calls[1].values;

  test('reads and writes the row inside one transaction, with the row locked', async () => {
    const sql = createMockSql([stored(), [{ id: ID }]]);

    await updateAutomation(sql, 'user-1', { id: ID, name: 'Clean slate' }, NOW);

    expect(sql.begin).toHaveBeenCalledTimes(1);
    expect(sql.calls[0].text).toContain('FOR UPDATE');
  });

  test('a rename leaves the AI Task, the schedule, the switch and the next run exactly as stored', async () => {
    // Renamed between the scheduled time and the tick that would run it: the
    // run must still be due, not pushed to the next day.
    const due = new Date('2026-11-28T14:59:00Z');
    const sql = createMockSql([stored({ nextRunAt: due }), [{ id: ID }]]);

    await updateAutomation(sql, 'user-1', { id: ID, name: ' Clean slate ' }, NOW);

    expect(written(sql)).toEqual([
      true,
      'Clean slate',
      false,
      '',
      false,
      null,
      true,
      due,
      false,
      [],
      ID,
      'user-1',
    ]);
  });

  test('changes only the MCP connections when those are all that is sent', async () => {
    const sql = createMockSql([stored(), [{ id: ID, mcpServers: ['todoist'] }]]);

    const response = await updateAutomation(
      sql,
      'user-1',
      { id: ID, mcpServers: ['todoist'] },
      NOW,
    );

    expect(await response.json()).toEqual({ automation: { id: ID, mcpServers: ['todoist'] } });
    expect(written(sql).slice(6, 10)).toEqual([true, STORED_NEXT, true, ['todoist']]);

    const refused = await updateAutomation(
      createMockSql(),
      'user-1',
      { id: ID, mcpServers: ['nope'] },
      NOW,
    );
    expect(refused.status).toBe(400);
  });

  test('a new AI Task is stored trimmed and leaves the next run as it was', async () => {
    const sql = createMockSql([stored(), [{ id: ID, instruction: 'Rebuild AI Today.' }]]);

    const response = await updateAutomation(
      sql,
      'user-1',
      { id: ID, instruction: '  Rebuild AI Today. ' },
      NOW,
    );

    expect(await response.json()).toEqual({
      automation: { id: ID, instruction: 'Rebuild AI Today.' },
    });
    expect(written(sql)).toEqual([
      false,
      '',
      true,
      'Rebuild AI Today.',
      false,
      null,
      true,
      STORED_NEXT,
      false,
      [],
      ID,
      'user-1',
    ]);
  });

  test('a rename keeps a switch-off that landed just before it', async () => {
    // The locked read sees the automation already off; the rename writes that
    // back rather than the value an earlier read would have carried.
    const sql = createMockSql([stored({ enabled: false, nextRunAt: null }), [{ id: ID }]]);

    await updateAutomation(sql, 'user-1', { id: ID, name: 'Clean slate' }, NOW);

    expect(written(sql).slice(6, 8)).toEqual([false, null]);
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
    expect(written(sql)).toEqual([
      false,
      '',
      false,
      '',
      false,
      null,
      false,
      null,
      false,
      [],
      ID,
      'user-1',
    ]);
  });

  test('switching one back on schedules it from now, not from when it was switched off', async () => {
    const sql = createMockSql([stored({ enabled: false, nextRunAt: null }), [{ id: ID }]]);

    await updateAutomation(sql, 'user-1', { id: ID, enabled: true }, NOW);

    expect(written(sql).slice(6, 8)).toEqual([true, NEXT_MIDNIGHT]);
  });

  test('switching on one stored in an earlier shape reads that schedule and leaves it stored', async () => {
    const sql = createMockSql([
      stored({ enabled: false, nextRunAt: null, trigger: EARLIER_TRIGGER }),
      [{ id: ID, trigger: EARLIER_TRIGGER }],
    ]);

    const response = await updateAutomation(sql, 'user-1', { id: ID, enabled: true }, NOW);

    expect(written(sql).slice(4, 8)).toEqual([false, null, true, NEXT_MIDNIGHT]);
    // The answer shows it as the cron trigger it amounts to.
    expect(await response.json()).toEqual({ automation: { id: ID, trigger: TRIGGER } });
  });

  test('switching on an automation that is already on keeps its next run', async () => {
    const sql = createMockSql([stored(), [{ id: ID }]]);

    await updateAutomation(sql, 'user-1', { id: ID, enabled: true }, NOW);

    expect(written(sql).slice(6, 8)).toEqual([true, STORED_NEXT]);
  });

  test('a new schedule moves the next run and leaves a switched-off automation off', async () => {
    const evening = { ...TRIGGER, expression: '0 18 * * *' };
    const on = createMockSql([stored(), [{ id: ID }]]);
    await updateAutomation(on, 'user-1', { id: ID, trigger: evening }, NOW);
    expect(written(on).slice(4, 8)).toEqual([
      true,
      evening,
      true,
      new Date('2026-11-28T18:00:00Z'),
    ]);

    const off = createMockSql([stored({ enabled: false, nextRunAt: null }), [{ id: ID }]]);
    await updateAutomation(off, 'user-1', { id: ID, trigger: evening }, NOW);
    expect(written(off).slice(4, 8)).toEqual([true, evening, false, null]);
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
    ['a blank AI Task', { id: ID, instruction: ' ' }],
    ['an AI Task too long to keep whole', { id: ID, instruction: 'x'.repeat(2001) }],
    ['enabled that is not a boolean', { id: ID, enabled: 'yes' }],
    ['a bad schedule', { id: ID, trigger: { ...TRIGGER, expression: 'noon' } }],
  ])('refuses %s before touching the database', async (_label, body) => {
    const sql = createMockSql();

    const response = await updateAutomation(sql, 'user-1', body, NOW);

    expect(response.status).toBe(400);
    expect(sql.calls).toEqual([]);
  });

  test('passes the reason a schedule is refused on to the person', async () => {
    const response = await updateAutomation(
      createMockSql(),
      'user-1',
      { id: ID, trigger: { ...TRIGGER, expression: '0 25 * * *' } },
      NOW,
    );

    expect(await response.json()).toEqual({ error: 'The hour "25" is not a cron value' });
  });

  test.each([
    ['switching off', { enabled: false }],
    ['rescheduling', { trigger: TRIGGER }],
    ['renaming', { name: 'Mine now' }],
    ['giving a new AI Task', { instruction: 'Sync Todoist twice.' }],
  ])('allows %s an automation Cookie set up itself', async (_label, change) => {
    const sql = createMockSql([stored(), [{ id: ID, system: true }]]);

    const response = await updateAutomation(sql, 'user-1', { id: ID, ...change }, NOW);

    expect(response.status).toBe(200);
    expect(sql.calls).toHaveLength(2);
    expect(sql.calls[1].text).not.toContain('NOT system');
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

  test('refuses to delete an automation Cookie set up itself, and says to switch it off', async () => {
    const sql = createMockSql([[], [{ system: true }]]);

    const response = await deleteAutomation(sql, 'user-1', { id: ID });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'Cookie sets this automation up itself. Switch it off instead.',
    });
    expect(sql.calls[0].text).toContain('AND NOT system');
  });
});

describe('runAutomationNow', () => {
  test('refuses a second run while one is active', async () => {
    const sql = createMockSql([[{ id: ID }], []]);
    const response = await runAutomationNow(
      sql,
      'user-1',
      { id: ID },
      /** @type {any} */ ({}),
      NOW,
      vi.fn(),
    );
    expect(response.status).toBe(409);
    expect(sql.calls[0].text).toContain('FOR UPDATE OF a');
    expect(sql.calls[1].text).toContain("status = 'running'");
  });
  test('runs the automation’s AI Task, records it as a manual run and answers with the outcome', async () => {
    const runId = crypto.randomUUID();
    const sql = createMockSql([
      [
        {
          id: ID,
          name: 'Clean slate',
          userId: 'user-1',
          email: 'owner@example.com',
          handler: 'agent',
          instruction: INSTRUCTION,
          trigger: TRIGGER,
        },
      ],
      [{ id: runId, startedAt: '2026-11-28T15:00:00.000Z' }],
      // The tool the model calls reads the overdue tasks.
      [{ mirrored: 0, own: 1 }],
      [{ id: 'task-1', dueDate: '2026-11-20' }],
      [], // settle the run
    ]);
    const tasks = createTasksService();
    const model = createResponsesApi([
      { status: 'completed', output: [modelToolCall('call_1', 'cookie_reschedule_overdue_tasks')] },
      modelAnswer({ succeeded: true, summary: 'Moved 1 overdue task to today.' }),
    ]);

    const response = await runAutomationNow(
      sql,
      'user-1',
      { id: ID },
      { TASKS: tasks, OPENAI_API_KEY: 'test-key', fetchImpl: model.fetchImpl },
      NOW,
      vi.fn(),
    );

    await expectContractResponse('automations.run', response);
    expect(await response.json()).toEqual({
      run: {
        id: runId,
        automationId: ID,
        automationName: 'Clean slate',
        trigger: 'manual',
        startedAt: '2026-11-28T15:00:00.000Z',
        status: 'succeeded',
        summary: 'Moved 1 overdue task to today.',
        model: 'gpt-6-luna',
      },
    });
    expect(sql.calls[0].text).toContain('a.instruction');
    expect(sql.calls[1].text).toContain("'manual'");
    expect(model.requests[0].body.input[1].content).toBe(INSTRUCTION);
    expect(tasks.calls[0].identity).toEqual({ userId: 'user-1', email: 'owner@example.com' });
  });

  test('answers 404, and runs nothing, for an automation that is not the caller’s', async () => {
    const sql = createMockSql([[]]);
    const model = createResponsesApi();

    const response = await runAutomationNow(
      sql,
      'user-2',
      { id: ID },
      { TASKS: createTasksService(), OPENAI_API_KEY: 'test-key', fetchImpl: model.fetchImpl },
      NOW,
      vi.fn(),
    );

    expect(response.status).toBe(404);
    expect(sql.calls).toHaveLength(1);
    expect(model.requests).toEqual([]);
  });
});

describe('dryRunAutomation', () => {
  test('previews a saved automation without writing to automation_runs or mutating tasks', async () => {
    const sql = createMockSql([
      [
        {
          id: ID,
          name: 'Clean slate',
          userId: 'user-1',
          email: 'owner@example.com',
          handler: 'agent',
          instruction: INSTRUCTION,
          trigger: TRIGGER,
        },
      ],
      // Read-only count query from cookie_reschedule_overdue_tasks dryRunPreview
      [{ mirrored: 0, own: 2 }],
    ]);
    const tasks = createTasksService();
    const model = createResponsesApi([
      { status: 'completed', output: [modelToolCall('call_1', 'cookie_reschedule_overdue_tasks')] },
      modelAnswer({ succeeded: true, summary: 'Would move 2 overdue tasks to today.' }),
    ]);

    const response = await dryRunAutomation(
      sql,
      'user-1',
      { id: ID },
      { TASKS: tasks, OPENAI_API_KEY: 'test-key', fetchImpl: model.fetchImpl },
      NOW,
      vi.fn(),
    );

    await expectContractResponse('automations.dryRun', response);
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toMatchObject({
      run: {
        dryRun: true,
        automationId: ID,
        automationName: 'Clean slate',
        trigger: 'dry_run',
        status: 'succeeded',
        summary: 'Would move 2 overdue tasks to today.',
        details: {
          output: '',
          logs: [{ tool: 'cookie_reschedule_overdue_tasks', failed: false, simulated: true }],
          plannedActions: [
            {
              tool: 'cookie_reschedule_overdue_tasks',
              arguments: {},
              preview: 'Would move 2 overdue tasks to today (2026-11-28).',
            },
          ],
        },
      },
    });
    expect(tasks.calls).toEqual([]);
    // Only read-only SELECTs ran (automation lookup, overdue count, and chained automations check).
    expect(sql.calls).toHaveLength(3);
    expect(sql.calls.every((q) => !/INSERT|UPDATE|DELETE/i.test(q.text))).toBe(true);
  });

  test('previews an unsaved draft without creating an automation', async () => {
    const sql = createMockSql([[{ email: 'owner@example.com' }]]);
    const tasks = createTasksService();
    const model = createResponsesApi([
      {
        status: 'completed',
        output: [modelToolCall('call_1', 'cookie_create_task', { content: 'Check invoice' })],
      },
      modelAnswer({ succeeded: true, summary: 'Would create 1 task: Check invoice.' }),
    ]);

    const response = await dryRunAutomation(
      sql,
      'user-1',
      {
        name: 'Invoice watcher',
        instruction: 'Create a task to check the invoice.',
        trigger: TRIGGER,
      },
      { TASKS: tasks, OPENAI_API_KEY: 'test-key', fetchImpl: model.fetchImpl },
      NOW,
      vi.fn(),
    );

    await expectContractResponse('automations.dryRun', response);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      run: {
        dryRun: true,
        automationId: null,
        automationName: 'Invoice watcher',
        status: 'succeeded',
        summary: 'Would create 1 task: Check invoice.',
        details: {
          plannedActions: [{ tool: 'cookie_create_task', arguments: { content: 'Check invoice' } }],
        },
      },
    });
    expect(tasks.calls).toEqual([]);
    expect(sql.calls).toHaveLength(1);
  });

  test('tests an event-triggered automation against the most recent matching email', async () => {
    const eventTrigger = {
      type: 'event',
      event: 'email_received',
      from: 'billing@acme.test',
      timeZone: 'Europe/London',
    };
    const sql = createMockSql([
      [{ email: 'owner@example.com' }],
      [
        {
          id: 'msg-42',
          fromName: 'Acme Billing',
          fromAddress: 'billing@acme.test',
          subject: 'Invoice #99 for £750',
          receivedAt: '2026-11-28T10:00:00.000Z',
        },
      ],
    ]);
    const model = createResponsesApi([
      {
        status: 'completed',
        output: [
          modelToolCall('call_1', 'cookie_create_task', {
            content: 'Approve Acme Invoice #99 (£750)',
            priority: 2,
          }),
        ],
      },
      modelAnswer({
        succeeded: true,
        summary: 'Would create a high-priority task for Invoice #99.',
      }),
    ]);

    const response = await dryRunAutomation(
      sql,
      'user-1',
      {
        name: 'Supplier invoices',
        instruction: 'If the invoice exceeds £500, create a high-priority task.',
        trigger: eventTrigger,
      },
      { TASKS: createTasksService(), OPENAI_API_KEY: 'test-key', fetchImpl: model.fetchImpl },
      NOW,
      vi.fn(),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      run: {
        dryRun: true,
        status: 'succeeded',
        summary: 'Would create a high-priority task for Invoice #99.',
        details: {
          sampleEvent: {
            messageId: 'msg-42',
            from: 'Acme Billing <billing@acme.test>',
            subject: 'Invoice #99 for £750',
          },
          plannedActions: [
            {
              tool: 'cookie_create_task',
              arguments: { content: 'Approve Acme Invoice #99 (£750)', priority: 2 },
            },
          ],
        },
      },
    });
    const [, task, event] = model.requests[0].body.input;
    expect(task.content).toBe('If the invoice exceeds £500, create a high-priority task.');
    expect(event.content).toContain('Invoice #99 for £750');
  });

  test('reports when no recent email matches an event trigger without calling the model', async () => {
    const sql = createMockSql([[{ email: 'owner@example.com' }], []]);
    const model = createResponsesApi();

    const response = await dryRunAutomation(
      sql,
      'user-1',
      {
        instruction: 'Extract the invoice.',
        trigger: {
          type: 'event',
          event: 'email_received',
          from: 'nobody@example.test',
          timeZone: 'Europe/London',
        },
      },
      { TASKS: createTasksService(), OPENAI_API_KEY: 'test-key', fetchImpl: model.fetchImpl },
      NOW,
      vi.fn(),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      run: {
        dryRun: true,
        status: 'succeeded',
        summary: 'No recent emails match this trigger filter, so nothing would run.',
        details: { plannedActions: [], sampleEvent: null },
      },
    });
    expect(model.requests).toEqual([]);
  });

  test('answers 404 when the requested automation does not exist', async () => {
    const sql = createMockSql([[]]);
    const response = await dryRunAutomation(
      sql,
      'user-1',
      { id: ID },
      { TASKS: createTasksService(), OPENAI_API_KEY: 'test-key' },
      NOW,
      vi.fn(),
    );
    expect(response.status).toBe(404);
  });

  test('previews a chained automation using the source automation’s last successful run', async () => {
    const sourceId = '22222222-2222-4222-8222-222222222222';
    const sql = createMockSql([
      [{ email: 'owner@example.com' }],
      [{ id: sourceId, name: 'Extract invoice' }],
      [
        {
          summary: 'Extracted invoice #88 (£920).',
          output: 'Supplier: Acme\nAmount: £920',
          finishedAt: '2026-11-28T09:00:00.000Z',
        },
      ],
    ]);
    const model = createResponsesApi([
      {
        status: 'completed',
        output: [
          modelToolCall('call_1', 'cookie_create_task', { content: 'Approve #88', priority: 2 }),
        ],
      },
      modelAnswer({ succeeded: true, summary: 'Would create a high-priority approval task.' }),
    ]);

    const response = await dryRunAutomation(
      sql,
      'user-1',
      {
        name: 'Approve large invoices',
        instruction: 'Create a high-priority task when amount exceeds £500.',
        trigger: {
          type: 'event',
          event: 'automation_succeeded',
          sourceAutomationId: sourceId,
          timeZone: 'Europe/London',
        },
      },
      { TASKS: createTasksService(), OPENAI_API_KEY: 'test-key', fetchImpl: model.fetchImpl },
      NOW,
      vi.fn(),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      run: {
        dryRun: true,
        status: 'succeeded',
        details: {
          sampleChainRun: {
            automationName: 'Extract invoice',
            summary: 'Extracted invoice #88 (£920).',
          },
          plannedActions: [
            { tool: 'cookie_create_task', arguments: { content: 'Approve #88', priority: 2 } },
          ],
        },
      },
    });
    const [, task, event] = model.requests[0].body.input;
    expect(task.content).toBe('Create a high-priority task when amount exceeds £500.');
    expect(event.content).toContain('Extracted invoice #88 (£920).');
  });
});

describe('automation chaining validation', () => {
  const SOURCE_ID = '22222222-2222-4222-8222-222222222222';
  const chainTrigger = {
    type: 'event',
    event: 'automation_succeeded',
    sourceAutomationId: SOURCE_ID,
    timeZone: 'Europe/London',
  };

  test('creates a chained automation with next_run_at NULL when source exists', async () => {
    const created = {
      id: ID,
      name: 'Step 2',
      handler: 'agent',
      instruction: 'Follow up.',
      trigger: chainTrigger,
      enabled: true,
      nextRunAt: null,
      createdAt: NOW.toISOString(),
      system: false,
      mcpServers: [],
      useCookieMcp: true,
    };
    const sql = createMockSql([
      [], // advisory lock
      [{ id: SOURCE_ID, trigger: TRIGGER }], // validateChainTarget
      [{ count: 1 }], // count
      [created], // insert
    ]);

    const response = await createAutomation(
      sql,
      'user-1',
      { name: 'Step 2', instruction: 'Follow up.', trigger: chainTrigger },
      NOW,
    );

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ automation: created });
    expect(sql.calls[3].values).toContain(null);
  });

  test('refuses self-chaining, missing sources, and cycles', async () => {
    const selfSql = createMockSql([[{ trigger: TRIGGER, enabled: true, nextRunAt: NOW }]]);
    const selfResp = await updateAutomation(
      selfSql,
      'user-1',
      { id: ID, trigger: { ...chainTrigger, sourceAutomationId: ID } },
      NOW,
    );
    expect(selfResp.status).toBe(400);
    expect(await selfResp.json()).toEqual({ error: 'An automation cannot trigger itself' });

    const missingSql = createMockSql([[], []]);
    const missingResp = await createAutomation(
      missingSql,
      'user-1',
      { name: 'Step 2', instruction: 'Follow up.', trigger: chainTrigger },
      NOW,
    );
    expect(missingResp.status).toBe(400);
    expect(await missingResp.json()).toEqual({
      error: 'The selected automation could not be found',
    });

    // Cycle: SOURCE_ID already chains after ID, now updating ID to chain after SOURCE_ID.
    const cycleSql = createMockSql([
      [{ trigger: TRIGGER, enabled: true, nextRunAt: NOW }],
      [
        { id: ID, trigger: TRIGGER },
        {
          id: SOURCE_ID,
          trigger: {
            type: 'event',
            event: 'automation_succeeded',
            sourceAutomationId: ID,
            timeZone: 'Europe/London',
          },
        },
      ],
    ]);
    const cycleResp = await updateAutomation(
      cycleSql,
      'user-1',
      { id: ID, trigger: chainTrigger },
      NOW,
    );
    expect(cycleResp.status).toBe(400);
    expect(await cycleResp.json()).toEqual({
      error: 'That would create a loop between automations',
    });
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
    expect(sql.calls[0].text).toContain("to_jsonb(recent)->'details'->>'model' AS model");
  });
});

describe('listAutomationRuns', () => {
  test('answers with recent runs and details for one owned automation', async () => {
    const rows = [
      {
        id: 'run-1',
        automationId: ID,
        automationName: 'Clean slate',
        trigger: 'manual',
        status: 'succeeded',
        summary: 'Done.',
        model: 'gpt-6-luna',
        details: {
          output: 'All good.',
          model: 'gpt-6-luna',
          inputs: { instruction: INSTRUCTION, trigger: 'manual', connections: ['Cookie'] },
          logs: [{ tool: 'cookie_list_tasks', failed: false, input: { limit: 10 } }],
        },
      },
    ];
    const sql = createMockSql([rows]);

    const response = await listAutomationRuns(sql, 'user-1', ID);

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual({ runs: rows });
    expect(sql.calls[0].values).toEqual([ID, 'user-1', 10]);
    expect(sql.calls[0].text).toContain("to_jsonb(r)->'details' AS details");
  });

  test('refuses a malformed automation id', async () => {
    const sql = createMockSql();

    const response = await listAutomationRuns(sql, 'user-1', 'not-a-uuid');

    expect(response.status).toBe(400);
    expect(sql.calls).toEqual([]);
  });
});

describe('custom MCP servers on automations', () => {
  test('accepts owned custom MCP server ids and refuses unknown custom ids', async () => {
    const customId = 'mcp_a1b2c3d4';
    const created = {
      id: ID,
      name: 'Linear triage',
      handler: 'agent',
      instruction: INSTRUCTION,
      trigger: TRIGGER,
      enabled: true,
      nextRunAt: NOW.toISOString(),
      createdAt: NOW.toISOString(),
      system: false,
      mcpServers: [customId],
      useCookieMcp: true,
    };
    const okSql = createMockSql([
      [{ id: customId }], // verifyCustomMcpServers
      [], // advisory lock
      [{ count: 0 }], // count
      [created], // insert
    ]);

    const okResp = await createAutomation(
      okSql,
      'user-1',
      { name: 'Linear triage', instruction: INSTRUCTION, trigger: TRIGGER, mcpServers: [customId] },
      NOW,
    );
    expect(okResp.status).toBe(201);
    expect((await okResp.json()).automation.mcpServers).toEqual([customId]);

    const badSql = createMockSql([[]]); // custom id not owned
    const badResp = await createAutomation(
      badSql,
      'user-1',
      { name: 'Linear triage', instruction: INSTRUCTION, trigger: TRIGGER, mcpServers: [customId] },
      NOW,
    );
    expect(badResp.status).toBe(400);
  });
});
