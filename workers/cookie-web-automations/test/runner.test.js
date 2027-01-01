import { describe, expect, test, vi } from 'vitest';
import { executeRun, runDueAutomations } from '../src/runner.js';
import { encryptToken } from '../../../shared/token-crypto.js';
import {
  createMcpServer,
  createMockSql,
  createResponsesApi,
  createTasksService,
  modelAnswer,
  modelToolCall,
} from './helpers.js';

const NOW = new Date('2026-11-28T00:00:00Z');
const TRIGGER = { type: 'cron', expression: '0 0 * * *', timeZone: 'Europe/London' };
const AUTOMATION = {
  id: 'automation-1',
  userId: 'user-1',
  email: 'owner@example.com',
  handler: 'agent',
  instruction: 'Move every overdue task to today.',
  trigger: TRIGGER,
};
const ONE_TASK = [[{ mirrored: 0, own: 1 }], [{ id: 'task-1', dueDate: '2026-11-20' }]];
/** One claim: the due row, moving its schedule on, and its run row. @param {any} automation @param {string} runId */
const claim = (automation, runId) => [[automation], [], [{ id: runId }]];

// What every tick does before it claims anything: settle unfinished runs,
// drop old runs, drop old event dedupe rows, then read the Todoist connections
// and the system automations (none here; test/systemAutomations.test.js covers those).
const START = [[], [], [], [], []];

/**
 * The bindings a run has: the tasks service, an OpenAI key and the stand-in
 * for the Responses API.
 *
 * @param {ReturnType<typeof createTasksService>} tasks
 * @param {ReturnType<typeof createResponsesApi>} model
 */
function runnerEnv(tasks, model) {
  return { TASKS: tasks, OPENAI_API_KEY: 'test-key', fetchImpl: model.fetchImpl };
}

/** The task a request handed the model. @param {{body: any}} request */
const taskOf = (request) => request.body.input[1].content;

describe('runDueAutomations', () => {
  test('dispatches scheduled runs to AUTOMATION_WORKFLOW when bound', async () => {
    const sql = createMockSql([...START, ...claim({ ...AUTOMATION, dueAt: NOW }, 'run-wf-1'), []]);
    const create = vi.fn(async () => ({ id: 'run-wf-1' }));
    const report = vi.fn();

    await expect(
      runDueAutomations(
        sql,
        {
          TASKS: createTasksService(),
          OPENAI_API_KEY: 'test-key',
          AUTOMATION_WORKFLOW: { create, get: vi.fn() },
        },
        NOW,
        report,
      ),
    ).resolves.toBe(1);

    expect(create).toHaveBeenCalledWith({
      id: 'run-wf-1',
      params: {
        runId: 'run-wf-1',
        scheduledAt: NOW.toISOString(),
        automation: expect.objectContaining({
          id: 'automation-1',
          userId: 'user-1',
          dueAt: NOW.toISOString(),
        }),
      },
    });
    expect(report).not.toHaveBeenCalled();
  });

  test('marks a run failed immediately when starting the workflow fails', async () => {
    const sql = createMockSql([...START, ...claim(AUTOMATION, 'run-wf-2'), [], []]);
    const create = vi.fn(async () => {
      throw new Error('workflow quota exceeded');
    });
    const report = vi.fn();

    await expect(
      runDueAutomations(
        sql,
        {
          TASKS: createTasksService(),
          OPENAI_API_KEY: 'test-key',
          AUTOMATION_WORKFLOW: { create, get: vi.fn() },
        },
        NOW,
        report,
      ),
    ).resolves.toBe(1);

    expect(report).toHaveBeenCalledWith('workflow_start', expect.any(Error), { handler: 'agent' });
    const update = sql.calls.findLast((call) => call.text.includes('UPDATE automation_runs'));
    expect(update?.values.slice(0, 2)).toEqual(['failed', 'The run could not be started.']);
  });

  test('claims a due automation, moves its schedule on, runs it and records the outcome', async () => {
    const sql = createMockSql([
      ...START,
      ...claim(AUTOMATION, 'run-1'),
      ...ONE_TASK, // the tool the model calls reads the overdue tasks
      [], // settle the run
      [], // nothing else is due
    ]);
    const tasks = createTasksService();
    const model = createResponsesApi([
      { status: 'completed', output: [modelToolCall('call_1', 'cookie_reschedule_overdue_tasks')] },
      modelAnswer({ succeeded: true, summary: 'Moved 1 overdue task to today.' }),
    ]);
    const report = vi.fn();

    await expect(runDueAutomations(sql, runnerEnv(tasks, model), NOW, report)).resolves.toBe(1);

    const calls = sql.calls.slice(START.length);
    expect(calls[0].text).toContain('FOR UPDATE OF a SKIP LOCKED');
    expect(calls[0].text).toContain('a.instruction');
    expect(calls[0].values[0]).toEqual(NOW);
    // The schedule moves to the next midnight, never staying due.
    expect(calls[1].values).toEqual([new Date('2026-11-29T00:00:00Z'), true, 'automation-1']);
    expect(calls[2].values).toEqual(['automation-1', 'user-1']);
    // The model was given the automation's task and ran the job as the owner.
    expect(taskOf(model.requests[0])).toBe('Move every overdue task to today.');
    expect(tasks.calls).toHaveLength(1);
    expect(tasks.calls[0].identity).toEqual({ userId: 'user-1', email: 'owner@example.com' });
    expect(calls[5].values).toEqual([
      'succeeded',
      'Moved 1 overdue task to today.',
      {
        output: '',
        logs: [{ tool: 'cookie_reschedule_overdue_tasks', failed: false }],
        model: 'gpt-6-luna',
        inputs: {
          instruction: 'Move every overdue task to today.',
          trigger: 'schedule',
          timeZone: 'Europe/London',
          connections: ['Cookie'],
        },
      },
      'run-1',
    ]);
    expect(report).not.toHaveBeenCalled();
  });

  test('starts two independent jobs before either finishes and waits for both', async () => {
    const sql = createMockSql([
      ...START,
      ...claim(AUTOMATION, 'run-1'),
      ...claim({ ...AUTOMATION, id: 'second' }, 'run-2'),
      [],
      [],
      [],
    ]);
    const model = createResponsesApi();
    const env = runnerEnv(createTasksService(), model);
    let release = () => {};
    const gate = new Promise((resolve) => {
      release = () => resolve(undefined);
    });
    const fetchImpl = vi.fn(async (url, init) => {
      await gate;
      return model.fetchImpl(url, init);
    });
    const tick = runDueAutomations(sql, { ...env, fetchImpl }, NOW, vi.fn(), 2);
    try {
      await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
      expect(sql.begin).toHaveBeenCalledTimes(2);
    } finally {
      release();
    }
    expect(await tick).toBe(2);
    expect(
      sql.calls.filter((/** @type {any} */ call) => call.text.includes('details =')),
    ).toHaveLength(2);
  });

  test('does nothing more when no automation is due', async () => {
    const sql = createMockSql([...START, []]);
    const model = createResponsesApi();

    await expect(
      runDueAutomations(sql, runnerEnv(createTasksService(), model), NOW, vi.fn()),
    ).resolves.toBe(0);
    expect(sql.calls).toHaveLength(START.length + 2);
    expect(model.requests).toEqual([]);
  });

  test('marks runs that never finished as failed before claiming anything', async () => {
    const sql = createMockSql([...START, []]);
    await runDueAutomations(
      sql,
      runnerEnv(createTasksService(), createResponsesApi()),
      NOW,
      vi.fn(),
    );

    expect(sql.calls[0].text).toContain("status = 'running'");
    expect(sql.calls[0].text).toContain("SET status = 'failed'");
    // Then runs past their keep, event dedupe rows, then the system automations, then claims.
    expect(sql.calls[1].text).toContain(
      "DELETE FROM automation_runs WHERE started_at < now() - interval '30 days'",
    );
    expect(sql.calls[2].text).toContain('DELETE FROM automation_events');
    expect(sql.calls[3].text).toContain('FROM todoist_connections');
  });

  test.each([
    ['running', async () => ({ status: 'running' }), false],
    ['waiting', async () => ({ status: 'waiting' }), false],
    ['errored', async () => ({ status: 'errored' }), true],
    ['complete', async () => ({ status: 'complete' }), true],
    [
      'missing',
      async () => {
        throw new Error('(instance.not_found) Instance does not exist');
      },
      true,
    ],
    [
      'unreadable',
      async () => {
        throw new Error('internal error');
      },
      false,
    ],
  ])('settles a run past 15 minutes by its workflow: %s', async (_name, status, fails) => {
    const sql = createMockSql([[{ id: 'run-long' }]]);
    const get = vi.fn(async () => ({ status }));

    await runDueAutomations(
      sql,
      {
        TASKS: createTasksService(),
        OPENAI_API_KEY: 'test-key',
        AUTOMATION_WORKFLOW: { create: vi.fn(), get },
      },
      NOW,
      vi.fn(),
    );

    expect(get).toHaveBeenCalledExactlyOnceWith('run-long');
    const failed = sql.calls.filter((/** @type {any} */ call) =>
      call.text.includes("SET status = 'failed'"),
    );
    expect(failed.map((/** @type {any} */ call) => call.values)).toEqual(
      fails ? [[['run-long']]] : [],
    );
  });

  test('checks the oldest stale workflow run before a newer one', async () => {
    const sql = createMockSql([[{ id: 'run-old' }, { id: 'run-new' }], [], [], [], [], []]);
    const get = vi.fn(async () => ({ status: async () => ({ status: 'running' }) }));

    await runDueAutomations(
      sql,
      {
        TASKS: createTasksService(),
        OPENAI_API_KEY: 'test-key',
        AUTOMATION_WORKFLOW: { create: vi.fn(), get },
      },
      NOW,
      vi.fn(),
    );

    const select = sql.calls.find((/** @type {any} */ call) =>
      call.text.includes('SELECT id FROM automation_runs'),
    );
    expect(select.text).toContain('ORDER BY started_at ASC');
    expect(select.text).toContain('LIMIT');
    expect(select.values).toEqual([20]);
    expect(get.mock.calls.map((/** @type {any} */ call) => call[0])).toEqual([
      'run-old',
      'run-new',
    ]);
  });

  test('claims each automation in a transaction of its own, only when its turn comes', async () => {
    const second = { ...AUTOMATION, id: 'automation-2', userId: 'user-2' };
    const sql = createMockSql([
      ...START,
      ...claim(AUTOMATION, 'run-1'),
      [], // settle run-1
      [], // no chained automations for automation-1
      ...claim(second, 'run-2'),
      [], // settle run-2
      [], // no chained automations for automation-2
      [],
    ]);
    const model = createResponsesApi();

    await expect(
      runDueAutomations(sql, runnerEnv(createTasksService(), model), NOW, vi.fn()),
    ).resolves.toBe(2);

    // Two claims, the cron look that found nothing left, and the event look.
    expect(sql.begin).toHaveBeenCalledTimes(4);
    // The second automation's schedule moved only after the first had run.
    const firstSettled = sql.calls.findIndex((call) => call.values.includes('run-1'));
    const secondClaimed = sql.calls.findIndex((call) => call.values.includes('automation-2'));
    expect(firstSettled).toBeGreaterThan(-1);
    expect(secondClaimed).toBeGreaterThan(firstSettled);
  });

  test('still runs the next automation when recording the first one’s outcome fails', async () => {
    const second = {
      ...AUTOMATION,
      id: 'automation-2',
      userId: 'user-2',
      instruction: 'Rebuild AI Today.',
    };
    const sql = createMockSql([
      ...START,
      ...claim(AUTOMATION, 'run-1'),
      [], // the write that fails below
      ...claim(second, 'run-2'),
      [],
      [],
    ]);
    const answer = sql.getMockImplementation();
    sql.mockImplementation((/** @type {any} */ strings, /** @type {any[]} */ ...values) => {
      const result = answer(strings, ...values);
      return values.includes('run-1')
        ? result.then(() => Promise.reject(new Error('connection lost')))
        : result;
    });
    const model = createResponsesApi();
    const report = vi.fn();

    await expect(
      runDueAutomations(sql, runnerEnv(createTasksService(), model), NOW, report),
    ).resolves.toBe(2);

    expect(model.requests.map(taskOf)).toEqual([
      'Move every overdue task to today.',
      'Rebuild AI Today.',
    ]);
    expect(sql.calls.at(-4).values).toEqual([
      'succeeded',
      'Done.',
      {
        output: '',
        logs: [],
        model: 'gpt-6-luna',
        inputs: {
          instruction: 'Rebuild AI Today.',
          trigger: 'schedule',
          timeZone: 'Europe/London',
          connections: ['Cookie'],
        },
      },
      'run-2',
    ]);
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith('run_outcome', expect.any(Error), { handler: 'agent' });
  });

  test('leaves the automations it never reached due when a claim fails', async () => {
    const sql = createMockSql([...START, ...claim(AUTOMATION, 'run-1'), []]);
    let claims = 0;
    sql.begin.mockImplementation(async (/** @type {(sql: any) => unknown} */ callback) => {
      claims += 1;
      if (claims === 2) throw new Error('connection lost');
      return callback(sql);
    });
    const model = createResponsesApi();

    await expect(
      runDueAutomations(sql, runnerEnv(createTasksService(), model), NOW, vi.fn()),
    ).rejects.toThrow('connection lost');

    // Only the first automation's schedule was moved on; nothing was written
    // for the ones behind it, so the next tick finds them still due.
    expect(model.requests).toHaveLength(1);
    expect(sql.calls.filter((call) => call.text.includes('UPDATE automations'))).toHaveLength(1);
  });

  test('still runs what is due when bringing the system automations in step fails', async () => {
    const sql = createMockSql([[], [], [], ...claim(AUTOMATION, 'run-1'), [], [], []]);
    const answer = sql.getMockImplementation();
    sql.mockImplementation((/** @type {any} */ strings, /** @type {any[]} */ ...values) =>
      // The upkeep's own read of the connections.
      strings.join('?').includes('FROM todoist_connections')
        ? Promise.reject(new Error('connection lost'))
        : answer(strings, ...values),
    );
    const model = createResponsesApi();
    const report = vi.fn();

    await expect(
      runDueAutomations(sql, runnerEnv(createTasksService(), model), NOW, report),
    ).resolves.toBe(1);

    expect(model.requests).toHaveLength(1);
    expect(report).toHaveBeenCalledWith('system_automations', expect.any(Error));
  });

  test('switches off an automation whose stored schedule cannot be read, and fails its run', async () => {
    const sql = createMockSql([
      ...START,
      ...claim({ ...AUTOMATION, trigger: { type: 'schedule', time: 'whenever' } }, 'run-1'),
      [],
      [],
    ]);
    const model = createResponsesApi();
    const report = vi.fn();

    await runDueAutomations(sql, runnerEnv(createTasksService(), model), NOW, report);

    const calls = sql.calls.slice(START.length);
    expect(calls[1].values).toEqual([null, false, 'automation-1']);
    expect(calls[3].values).toEqual([
      'failed',
      'Its schedule could not be read. Set it again in its settings.',
      {
        output: '',
        logs: [],
        model: 'gpt-6-luna',
        inputs: {
          instruction: 'Move every overdue task to today.',
          trigger: 'schedule',
          connections: ['Cookie'],
        },
      },
      'run-1',
    ]);
    // Reported once, by the claim; the run says it in words for the person.
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith('schedule', expect.any(Error), { handler: 'agent' });
    // Without a schedule there is no time zone to run in, so the model is
    // never asked.
    expect(model.requests).toEqual([]);
  });
});

describe('executeRun', () => {
  const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
  const WITH_TODOIST = { ...AUTOMATION, mcpServers: ['todoist'] };

  test('gives the model the tools of an MCP connection the automation may use, and runs them', async () => {
    const credentials = await encryptToken(JSON.stringify({ accessToken: 'access-1' }), KEY);
    const sql = createMockSql([[{ credentials }], []]);
    const server = createMcpServer({
      tools: [
        {
          name: 'find-tasks',
          description: 'Finds tasks.',
          inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
        },
      ],
      call: ({ name, arguments: args }) => ({
        content: [{ type: 'text', text: `${name} found 2 tasks for ${args.query}` }],
      }),
    });
    const model = createResponsesApi([
      {
        status: 'completed',
        output: [modelToolCall('call_1', 'todoist__find-tasks', { query: 'today' })],
      },
      modelAnswer({ succeeded: true, summary: 'Found 2 tasks in Todoist.' }),
    ]);
    const env = {
      ...runnerEnv(createTasksService(), model),
      MCP_TOKEN_ENCRYPTION_KEY: KEY,
      publicRequest: server.request,
    };

    await expect(executeRun(sql, env, WITH_TODOIST, 'run-1', NOW, vi.fn())).resolves.toEqual({
      status: 'succeeded',
      summary: 'Found 2 tasks in Todoist.',
      model: 'gpt-6-luna',
    });

    const offered = model.requests[0].body.tools.find(
      (/** @type {any} */ tool) => tool.name === 'todoist__find-tasks',
    );
    expect(offered).toMatchObject({
      type: 'function',
      description: 'Todoist: Finds tasks.',
      parameters: { type: 'object', properties: { query: { type: 'string' } } },
    });
    expect(model.requests[0].body.input[0].content).toContain('connected Todoist');
    // The tool's answer goes back to the model as the server gave it.
    expect(model.requests[1].body.input.at(-1)).toMatchObject({
      type: 'function_call_output',
      output: 'find-tasks found 2 tasks for today',
    });
    const called = server.requests.find((sent) => sent.body?.method === 'tools/call');
    expect(called?.body.params).toEqual({ name: 'find-tasks', arguments: { query: 'today' } });
    expect(called?.headers.Authorization).toBe('Bearer access-1');
  });

  test('fails a run whose MCP connection is gone, without asking the model', async () => {
    const sql = createMockSql([[], []]);
    const model = createResponsesApi();
    const report = vi.fn();

    await expect(
      executeRun(sql, runnerEnv(createTasksService(), model), WITH_TODOIST, 'run-1', NOW, report),
    ).resolves.toEqual({
      status: 'failed',
      summary: 'Todoist is not connected. Connect it in Connections.',
      model: 'gpt-6-luna',
    });
    expect(model.requests).toHaveLength(0);
    expect(report).not.toHaveBeenCalled();
  });

  test('records a run the model says it did', async () => {
    const sql = createMockSql([[]]);
    const model = createResponsesApi([
      modelAnswer({
        succeeded: true,
        summary: 'Moved 2 overdue tasks to today.',
        output: 'Renew passport\nCall the bank',
      }),
    ]);
    const report = vi.fn();

    await expect(
      executeRun(sql, runnerEnv(createTasksService(), model), AUTOMATION, 'run-1', NOW, report),
    ).resolves.toEqual({
      status: 'succeeded',
      summary: 'Moved 2 overdue tasks to today.',
      model: 'gpt-6-luna',
    });
    expect(sql.calls[0].text).toContain('UPDATE automation_runs');
    expect(sql.calls[0].values).toEqual([
      'succeeded',
      'Moved 2 overdue tasks to today.',
      {
        output: 'Renew passport\nCall the bank',
        logs: [],
        model: 'gpt-6-luna',
        inputs: {
          instruction: 'Move every overdue task to today.',
          trigger: 'schedule',
          timeZone: 'Europe/London',
          connections: ['Cookie'],
        },
      },
      'run-1',
    ]);
    expect(report).not.toHaveBeenCalled();
  });

  test('records a run the model says it could not do as failed, in its words', async () => {
    const sql = createMockSql([[]]);
    const model = createResponsesApi([
      modelAnswer({ succeeded: false, summary: 'Todoist is not connected.' }),
    ]);
    const report = vi.fn();

    await expect(
      executeRun(sql, runnerEnv(createTasksService(), model), AUTOMATION, 'run-1', NOW, report),
    ).resolves.toEqual({
      status: 'failed',
      summary: 'Todoist is not connected.',
      model: 'gpt-6-luna',
    });
    expect(sql.calls[0].values).toEqual([
      'failed',
      'Todoist is not connected.',
      {
        output: '',
        logs: [],
        model: 'gpt-6-luna',
        inputs: {
          instruction: 'Move every overdue task to today.',
          trigger: 'schedule',
          timeZone: 'Europe/London',
          connections: ['Cookie'],
        },
      },
      'run-1',
    ]);
    // The model's own account of a failure is not also an error report.
    expect(report).not.toHaveBeenCalled();
  });

  test('records a run that could not finish in words for the person, without reporting it', async () => {
    const sql = createMockSql([[]]);
    const model = createResponsesApi([
      { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } },
    ]);
    const report = vi.fn();

    await expect(
      executeRun(sql, runnerEnv(createTasksService(), model), AUTOMATION, 'run-1', NOW, report),
    ).resolves.toEqual({
      status: 'failed',
      summary: 'The model did not finish its answer.',
      model: 'gpt-6-luna',
    });
    expect(report).not.toHaveBeenCalled();
  });

  test('reports an unexpected failure and keeps its detail out of the summary', async () => {
    const sql = createMockSql([[]]);
    const failure = new Error('network down: sk-secret');
    const fetchImpl = /** @type {typeof fetch} */ (
      /** @type {unknown} */ (
        vi.fn(async () => {
          throw failure;
        })
      )
    );
    const report = vi.fn();

    const outcome = await executeRun(
      sql,
      { TASKS: createTasksService(), OPENAI_API_KEY: 'test-key', fetchImpl },
      AUTOMATION,
      'run-1',
      NOW,
      report,
    );

    expect(outcome).toEqual({
      status: 'failed',
      summary: 'The run failed.',
      model: 'gpt-6-luna',
    });
    expect(sql.calls[0].values).toEqual([
      'failed',
      'The run failed.',
      {
        output: '',
        logs: [],
        model: 'gpt-6-luna',
        inputs: {
          instruction: 'Move every overdue task to today.',
          trigger: 'schedule',
          timeZone: 'Europe/London',
          connections: ['Cookie'],
        },
      },
      'run-1',
    ]);
    expect(report).toHaveBeenCalledWith('run', failure, { handler: 'agent' });
  });

  test('fails, and reports, a run on a deployment with no OpenAI key, without asking anything', async () => {
    const sql = createMockSql([[]]);
    const model = createResponsesApi();
    const report = vi.fn();

    const outcome = await executeRun(
      sql,
      { TASKS: createTasksService(), OPENAI_API_KEY: '  ', fetchImpl: model.fetchImpl },
      AUTOMATION,
      'run-1',
      NOW,
      report,
    );

    expect(outcome).toEqual({
      status: 'failed',
      summary: 'The run failed.',
      model: 'gpt-6-luna',
    });
    expect(report).toHaveBeenCalledWith(
      'run',
      expect.objectContaining({ message: 'OPENAI_API_KEY is not set' }),
      { handler: 'agent' },
    );
    expect(model.requests).toEqual([]);
  });

  test('fails a run with no AI Task, saying what to do, without asking the model', async () => {
    const sql = createMockSql([[]]);
    const model = createResponsesApi();
    const report = vi.fn();

    const outcome = await executeRun(
      sql,
      runnerEnv(createTasksService(), model),
      { ...AUTOMATION, instruction: '   ' },
      'run-1',
      NOW,
      report,
    );

    expect(outcome).toEqual({
      status: 'failed',
      summary: 'This automation has no AI Task. Add one in its settings.',
      model: 'gpt-6-luna',
    });
    expect(model.requests).toEqual([]);
    expect(report).not.toHaveBeenCalled();
  });

  test('runs an automation stored in an earlier shape in that schedule’s time zone', async () => {
    const sql = createMockSql([[]]);
    const model = createResponsesApi();
    const automation = {
      ...AUTOMATION,
      trigger: {
        type: 'schedule',
        time: '07:00',
        days: ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'],
        timeZone: 'Asia/Tokyo',
      },
    };

    await executeRun(
      sql,
      runnerEnv(createTasksService(), model),
      automation,
      'run-1',
      NOW,
      vi.fn(),
    );

    // Midnight in London is 09:00 in Tokyo.
    expect(model.requests[0].body.input[0].content).toContain(
      '2026-11-28 (Saturday 09:00, Asia/Tokyo)',
    );
  });

  test('keeps a long summary to the length the runs list shows', async () => {
    const sql = createMockSql([[]]);
    const model = createResponsesApi([modelAnswer({ succeeded: true, summary: 'x'.repeat(600) })]);

    const outcome = await executeRun(
      sql,
      runnerEnv(createTasksService(), model),
      AUTOMATION,
      'run-1',
      NOW,
      vi.fn(),
    );

    expect(outcome.summary).toBe('x'.repeat(500));
    expect(sql.calls[0].values[1]).toBe('x'.repeat(500));
  });

  test('keeps tool outcomes, sanitized inputs, and model when the model does not finish while omitting raw results', async () => {
    const sql = createMockSql();
    const model = createResponsesApi([
      {
        status: 'completed',
        output: [
          modelToolCall('call_1', 'cookie_list_projects'),
          modelToolCall('call_2', 'cookie_get_task', {
            id: 'task-42',
            api_token: 'secret-token',
          }),
        ],
      },
      { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } },
    ]);
    const tasks = createTasksService(() => ({
      status: 200,
      body: { projects: ['private result'] },
    }));

    await executeRun(sql, runnerEnv(tasks, model), AUTOMATION, 'run-1', NOW, vi.fn());

    expect(sql.calls[0].values).toEqual([
      'failed',
      'The model did not finish its answer.',
      {
        output: '',
        logs: [
          { tool: 'cookie_list_projects', failed: false },
          {
            tool: 'cookie_get_task',
            failed: true,
            input: { id: 'task-42', api_token: '[redacted]' },
          },
        ],
        model: 'gpt-6-luna',
        inputs: {
          instruction: 'Move every overdue task to today.',
          trigger: 'schedule',
          timeZone: 'Europe/London',
          connections: ['Cookie'],
        },
      },
      'run-1',
    ]);
    expect(JSON.stringify(sql.calls[0].values)).not.toContain('private result');
    expect(JSON.stringify(sql.calls[0].values)).not.toContain('secret-token');
  });

  test('chains into a second automation when the first finishes successfully', async () => {
    const parentId = '11111111-1111-4111-8111-111111111111';
    const childId = '22222222-2222-4222-8222-222222222222';
    const childAutomation = {
      id: childId,
      name: 'Notify finance',
      userId: 'user-1',
      email: 'owner@example.com',
      handler: 'agent',
      instruction: 'Create a high-priority task for the extracted invoice.',
      trigger: {
        type: 'event',
        event: 'automation_succeeded',
        sourceAutomationId: parentId,
        timeZone: 'Europe/London',
      },
      mcpServers: [],
      useCookieMcp: true,
    };
    const sql = createMockSql([
      [], // settle run-1
      [childAutomation], // listChainedAutomations finds child
      [{ event_key: 'run:run-1' }], // automation_events dedupe insert
      [{ id: 'run-2' }], // automation_runs insert for child
      [], // settle run-2
      [], // no further chained automations for child
    ]);
    const model = createResponsesApi([
      modelAnswer({
        succeeded: true,
        summary: 'Extracted invoice #99 (£750).',
        output: 'Supplier: Acme Ltd\nAmount: £750',
      }),
      modelAnswer({ succeeded: true, summary: 'Created high-priority task.' }),
    ]);

    const outcome = await executeRun(
      sql,
      runnerEnv(createTasksService(), model),
      { ...AUTOMATION, id: parentId, name: 'Extract invoice' },
      'run-1',
      NOW,
      vi.fn(),
    );

    expect(outcome).toEqual({
      status: 'succeeded',
      summary: 'Extracted invoice #99 (£750).',
      model: 'gpt-6-luna',
    });
    expect(model.requests).toHaveLength(2);
    expect(taskOf(model.requests[1])).toBe(
      'Create a high-priority task for the extracted invoice.',
    );
    const [, json] = model.requests[1].body.input[2].content.split('\n');
    expect(JSON.parse(json)).toEqual({
      event: 'automation_succeeded',
      automationName: 'Extract invoice',
      summary: 'Extracted invoice #99 (£750).',
      output: 'Supplier: Acme Ltd\nAmount: £750',
    });
  });

  test('dispatches chained automations via AUTOMATION_WORKFLOW when bound', async () => {
    const parentId = '11111111-1111-4111-8111-111111111111';
    const childId = '22222222-2222-4222-8222-222222222222';
    const childAutomation = {
      id: childId,
      name: 'Step two',
      userId: 'user-1',
      email: 'owner@example.com',
      handler: 'agent',
      instruction: 'Follow up.',
      trigger: {
        type: 'event',
        event: 'automation_succeeded',
        sourceAutomationId: parentId,
        timeZone: 'Europe/London',
      },
      mcpServers: [],
      useCookieMcp: true,
    };
    const sql = createMockSql([
      [], // settle run-1
      [childAutomation],
      [{ event_key: 'run:run-1' }],
      [{ id: 'run-child-1' }],
    ]);
    const create = vi.fn(async () => ({ id: 'run-child-1' }));
    const model = createResponsesApi([modelAnswer({ succeeded: true, summary: 'Step 1 done.' })]);

    await executeRun(
      sql,
      {
        ...runnerEnv(createTasksService(), model),
        AUTOMATION_WORKFLOW: { create, get: vi.fn() },
      },
      { ...AUTOMATION, id: parentId, name: 'Step one' },
      'run-1',
      NOW,
      vi.fn(),
    );

    expect(create).toHaveBeenCalledWith({
      id: 'run-child-1',
      params: expect.objectContaining({
        runId: 'run-child-1',
        chainDepth: 1,
        automation: expect.objectContaining({ id: childId }),
      }),
    });
  });

  test('does not trigger chained automations when the first automation fails or depth limit is reached', async () => {
    const failedSql = createMockSql([[]]);
    const failedModel = createResponsesApi([modelAnswer({ succeeded: false, summary: 'Failed.' })]);
    await executeRun(
      failedSql,
      runnerEnv(createTasksService(), failedModel),
      { ...AUTOMATION, name: 'Step one' },
      'run-1',
      NOW,
      vi.fn(),
    );
    expect(failedSql.calls).toHaveLength(1);

    const deepSql = createMockSql([[]]);
    const deepModel = createResponsesApi([modelAnswer({ succeeded: true, summary: 'Done.' })]);
    await executeRun(
      deepSql,
      runnerEnv(createTasksService(), deepModel),
      { ...AUTOMATION, name: 'Deep step' },
      'run-deep',
      NOW,
      vi.fn(),
      5,
    );
    expect(deepSql.calls).toHaveLength(1);
  });
});
