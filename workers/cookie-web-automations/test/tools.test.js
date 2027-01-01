import { describe, expect, test, vi } from 'vitest';
import { callTool, toolDefinitions, TOOLS } from '../src/tools.js';
import { createMockSql, createTasksService } from './helpers.js';

const identity = { userId: 'user-1', email: 'owner@example.com' };
const NOW = new Date('2026-11-28T09:00:00Z');
const TASK_ID = '11111111-1111-4111-8111-111111111111';

/** @param {ReturnType<typeof createTasksService>} tasks */
function context(tasks) {
  return {
    sql: createMockSql(),
    services: { TASKS: tasks },
    identity,
    timeZone: 'Europe/London',
    now: NOW,
  };
}

/**
 * One tool call as the model sends it: the arguments are JSON text.
 *
 * @param {string} name @param {unknown} [args]
 */
function call(name, args = {}) {
  return { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) };
}

describe('the tools a run is given', () => {
  const names = TOOLS.map((tool) => tool.name);

  test('leave out sending, cancelling and deleting', () => {
    expect(
      names.filter((name) => /^cookie_(delete|send_email|cancel_scheduled)/.test(name)),
    ).toEqual([]);
  });

  test('include Cookie tools across services without a third-party connection', () => {
    expect(names).toEqual(
      expect.arrayContaining([
        'cookie_list_emails',
        'cookie_get_message',
        'cookie_list_labels',
        'cookie_list_events',
        'cookie_search_tasks',
        'cookie_search_mail',
        'cookie_save_draft',
        'cookie_list_scheduled',
        'cookie_create_document',
        'cookie_send_push_notification',
      ]),
    );
  });

  test('include the four whole jobs, first, beside the task tools', () => {
    expect(names.slice(0, 4)).toEqual([
      'cookie_reschedule_overdue_tasks',
      'cookie_sync_todoist',
      'cookie_refresh_ai_today',
      'cookie_refresh_news_picks',
    ]);
    expect(names).toEqual(
      expect.arrayContaining(['cookie_list_tasks', 'cookie_create_task', 'cookie_update_task']),
    );
  });

  test('are given to the model as Responses API function tools', () => {
    const definitions = toolDefinitions();

    expect(definitions.map((definition) => definition.name)).toEqual(names);
    for (const definition of definitions) {
      expect(definition).toMatchObject({ type: 'function', strict: false });
      expect(definition.description).not.toBe('');
      expect(definition.parameters).toMatchObject({ type: 'object' });
      // The JSON Schema dialect line is no part of what a tool takes.
      expect(definition.parameters).not.toHaveProperty('$schema');
    }
    expect(definitions[0].parameters).toEqual({
      type: 'object',
      properties: {},
      additionalProperties: false,
    });
    expect(
      definitions.find((definition) => definition.name === 'cookie_get_task')?.parameters,
    ).toMatchObject({ required: ['id'], properties: { id: { type: 'string' } } });
  });
});

describe('callTool', () => {
  test('runs a task tool through the tasks API as the owner and answers with its JSON', async () => {
    const projects = [{ id: 'project-1', name: 'Home' }];
    const tasks = createTasksService(() => ({ status: 200, body: { projects } }));
    const report = vi.fn();

    await expect(callTool(call('cookie_list_projects'), context(tasks), report)).resolves.toEqual({
      output: JSON.stringify({ projects }),
      failed: false,
    });

    expect(tasks.calls).toEqual([
      { identity, call: { method: 'GET', path: '/projects', body: undefined } },
    ]);
    expect(report).not.toHaveBeenCalled();
  });

  test('runs a whole job and answers with the sentence it gave', async () => {
    const tasks = createTasksService(() => ({
      status: 200,
      body: { todoist: { lastSyncSummary: { tasks: 4, projects: 1, pushed: 0 } } },
    }));

    await expect(callTool(call('cookie_sync_todoist'), context(tasks), vi.fn())).resolves.toEqual({
      output: JSON.stringify({ done: 'Synced 4 tasks and 1 project from Todoist.' }),
      failed: false,
    });
  });

  test('reads missing arguments as none', async () => {
    const tasks = createTasksService(() => ({ status: 200, body: { ok: true } }));

    await expect(
      callTool(call('cookie_refresh_ai_today', ''), context(tasks), vi.fn()),
    ).resolves.toEqual({ output: JSON.stringify({ done: 'Rebuilt AI Today.' }), failed: false });
  });

  test('answers an unknown tool, a deleting one included, without calling anything', async () => {
    const tasks = createTasksService();

    await expect(
      callTool(call('cookie_delete_task', { id: TASK_ID }), context(tasks), vi.fn()),
    ).resolves.toEqual({
      output: 'Error: there is no tool named cookie_delete_task.',
      failed: true,
    });
    expect(tasks.calls).toEqual([]);
  });

  test('answers arguments that are not JSON', async () => {
    const tasks = createTasksService();

    await expect(
      callTool(call('cookie_get_task', '{"id":'), context(tasks), vi.fn()),
    ).resolves.toEqual({ output: 'Error: the arguments were not valid JSON.', failed: true });
    expect(tasks.calls).toEqual([]);
  });

  test('checks the arguments against the tool’s schema before running it', async () => {
    const tasks = createTasksService();

    const answer = await callTool(call('cookie_get_task', { id: 'nope' }), context(tasks), vi.fn());

    expect(answer).toMatchObject({
      output: expect.stringMatching(/^Error: invalid input: /),
      failed: true,
    });
    expect(answer.output).toContain('id');
    expect(tasks.calls).toEqual([]);
  });

  test('answers a job’s own refusal in its words, without reporting it', async () => {
    const report = vi.fn();
    const tasks = createTasksService(() => ({ status: 404 }));

    await expect(callTool(call('cookie_sync_todoist'), context(tasks), report)).resolves.toEqual({
      output: 'Error: Todoist is not connected.',
      failed: true,
    });
    expect(report).not.toHaveBeenCalled();
  });

  test('answers a refusal from the tasks API as an MCP client would see it, without reporting it', async () => {
    const report = vi.fn();
    const tasks = createTasksService(() => ({ status: 404, body: { error: 'Task not found' } }));

    await expect(
      callTool(call('cookie_get_task', { id: TASK_ID }), context(tasks), report),
    ).resolves.toEqual({ output: 'Error: Not found: Task not found', failed: true });
    expect(report).not.toHaveBeenCalled();
  });

  test('answers a tool’s own input check, without reporting it', async () => {
    const report = vi.fn();
    const tasks = createTasksService();

    await expect(
      callTool(call('cookie_update_task', { id: TASK_ID }), context(tasks), report),
    ).resolves.toEqual({
      output: 'Error: Invalid input: Pass at least one field to change',
      failed: true,
    });
    expect(tasks.calls).toEqual([]);
    expect(report).not.toHaveBeenCalled();
  });

  test('reports a failure nobody expected and keeps its detail from the model', async () => {
    const report = vi.fn();
    const failure = new Error('binding exploded: postgres://secret');
    const tasks = createTasksService();
    tasks.call.mockRejectedValueOnce(failure);

    const answer = await callTool(call('cookie_list_projects'), context(tasks), report);

    expect(answer).toEqual({
      output: 'Error: Cookie could not complete the request. Try again later.',
      failed: true,
    });
    expect(report).toHaveBeenCalledWith('tool', failure, { tool: 'cookie_list_projects' });
  });

  test('cuts a result too long for a run to read, and says so', async () => {
    const projects = [{ id: 'project-1', name: 'x'.repeat(30_000) }];
    const tasks = createTasksService(() => ({ status: 200, body: { projects } }));

    const answer = await callTool(call('cookie_list_projects'), context(tasks), vi.fn());

    const [kept, note] = answer.output.split('\n');
    expect(kept).toBe(JSON.stringify({ projects }).slice(0, 20_000));
    expect(note).toBe('[Cut short: the result was longer than a run can read. Ask for less.]');
  });
});

describe('the tools of an MCP connection', () => {
  const mcpTool = (/** @type {any} */ result) => ({
    name: 'todoist__find-tasks',
    description: 'Todoist: Finds tasks.',
    parameters: { type: 'object', properties: { query: { type: 'string' } } },
    call: vi.fn(async () => result),
  });

  test('are offered after Cookie’s own, as the server describes them', () => {
    const definitions = toolDefinitions([mcpTool({ text: '', isError: false })]);

    expect(definitions).toHaveLength(TOOLS.length + 1);
    expect(definitions.at(-1)).toEqual({
      type: 'function',
      name: 'todoist__find-tasks',
      description: 'Todoist: Finds tasks.',
      parameters: { type: 'object', properties: { query: { type: 'string' } } },
      strict: false,
    });
  });

  test('are called with the model’s arguments and answer with the server’s text', async () => {
    const tool = mcpTool({ text: '2 tasks', isError: false });
    const run = { ...context(createTasksService()), mcpTools: [tool] };

    await expect(
      callTool(call('todoist__find-tasks', { query: 'today' }), run, vi.fn()),
    ).resolves.toEqual({ output: '2 tasks', failed: false });
    expect(tool.call).toHaveBeenCalledWith({ query: 'today' });
  });

  test('answer a failure as an error the model can read, reporting only the unexpected', async () => {
    const report = vi.fn();
    const failing = mcpTool({ text: 'No such project.', isError: true });
    const run = { ...context(createTasksService()), mcpTools: [failing] };
    await expect(callTool(call('todoist__find-tasks'), run, report)).resolves.toEqual({
      output: 'Error: No such project.',
      failed: true,
    });

    const broken = { ...failing, call: vi.fn().mockRejectedValue(new Error('socket closed')) };
    await expect(
      callTool(call('todoist__find-tasks'), { ...run, mcpTools: [broken] }, report),
    ).resolves.toEqual({ output: 'Error: the tool could not be reached.', failed: true });
    expect(report).toHaveBeenCalledWith('mcp_tool', expect.any(Error), {
      tool: 'todoist__find-tasks',
    });
  });
});

describe('dryRun mode in callTool', () => {
  test('executes read-only Cookie tools normally during a dry run', async () => {
    const projects = [{ id: 'project-1', name: 'Work' }];
    const tasks = createTasksService(() => ({ status: 200, body: { projects } }));

    await expect(
      callTool(call('cookie_list_projects'), { ...context(tasks), dryRun: true }, vi.fn()),
    ).resolves.toEqual({
      output: JSON.stringify({ projects }),
      failed: false,
    });
    expect(tasks.calls).toHaveLength(1);
  });

  test('simulates mutating Cookie tools without calling any service and records plannedAction', async () => {
    const tasks = createTasksService();

    const result = await callTool(
      call('cookie_create_task', { content: 'Review invoice', priority: 2 }),
      { ...context(tasks), dryRun: true },
      vi.fn(),
    );

    expect(tasks.calls).toEqual([]);
    expect(result.failed).toBe(false);
    expect(result.simulated).toBe(true);
    expect(result.plannedAction).toEqual({
      tool: 'cookie_create_task',
      arguments: { content: 'Review invoice', priority: 2 },
    });
    expect(JSON.parse(result.output)).toMatchObject({
      dryRun: true,
      simulated: true,
      tool: 'cookie_create_task',
    });
  });

  test('simulates cookie_send_push_notification without sending a push during a dry run', async () => {
    const notifications = createTasksService();
    const result = await callTool(
      call('cookie_send_push_notification', {
        title: 'Eye break',
        message: 'Look 20 feet away.',
      }),
      {
        ...context(createTasksService()),
        services: { TASKS: createTasksService(), NOTIFICATIONS: notifications },
        dryRun: true,
      },
      vi.fn(),
    );

    expect(notifications.calls).toEqual([]);
    expect(result.failed).toBe(false);
    expect(result.simulated).toBe(true);
    expect(result.plannedAction).toEqual({
      tool: 'cookie_send_push_notification',
      arguments: { title: 'Eye break', message: 'Look 20 feet away.' },
    });
  });

  test('still validates arguments for mutating tools during a dry run', async () => {
    const tasks = createTasksService();

    const result = await callTool(
      call('cookie_create_task', {}),
      { ...context(tasks), dryRun: true },
      vi.fn(),
    );

    expect(result.failed).toBe(true);
    expect(result.simulated).toBeUndefined();
    expect(tasks.calls).toEqual([]);
  });

  test('previews cookie_reschedule_overdue_tasks via read-only count without calling Tasks API', async () => {
    const sql = createMockSql([[{ mirrored: 1, own: 3 }]]);
    const tasks = createTasksService();

    const result = await callTool(
      call('cookie_reschedule_overdue_tasks'),
      { ...context(tasks), sql, dryRun: true },
      vi.fn(),
    );

    expect(tasks.calls).toEqual([]);
    expect(result.failed).toBe(false);
    expect(result.simulated).toBe(true);
    expect(result.plannedAction).toEqual({
      tool: 'cookie_reschedule_overdue_tasks',
      arguments: {},
      preview:
        'Would move 3 overdue tasks to today (2026-11-28). Left 1 Todoist task as it is.'.replace(
          'Left 1 Todoist task',
          'Would leave 1 Todoist task',
        ),
    });
    expect(sql.calls).toHaveLength(1);
  });

  test('simulates the jobs other Workers do without calling Tasks API', async () => {
    const tasks = createTasksService();

    for (const toolName of [
      'cookie_sync_todoist',
      'cookie_refresh_ai_today',
      'cookie_refresh_news_picks',
    ]) {
      const result = await callTool(call(toolName), { ...context(tasks), dryRun: true }, vi.fn());
      expect(result.failed).toBe(false);
      expect(result.simulated).toBe(true);
      expect(result.plannedAction).toEqual({ tool: toolName, arguments: {} });
    }
    expect(tasks.calls).toEqual([]);
  });

  test('runs read-only external MCP tools and simulates non-read-only external MCP tools', async () => {
    const readTool = {
      name: 'todoist__find-tasks',
      description: 'Todoist: Finds tasks.',
      parameters: { type: 'object', properties: {} },
      readOnly: true,
      call: vi.fn(async () => ({ text: '2 tasks', isError: false })),
    };
    const writeTool = {
      name: 'todoist__add-task',
      description: 'Todoist: Adds a task.',
      parameters: { type: 'object', properties: { content: { type: 'string' } } },
      readOnly: false,
      call: vi.fn(async () => ({ text: 'created', isError: false })),
    };
    const run = {
      ...context(createTasksService()),
      dryRun: true,
      mcpTools: [readTool, writeTool],
    };

    await expect(callTool(call('todoist__find-tasks'), run, vi.fn())).resolves.toEqual({
      output: '2 tasks',
      failed: false,
    });
    expect(readTool.call).toHaveBeenCalledOnce();

    const simulated = await callTool(
      call('todoist__add-task', { content: 'Pay invoice' }),
      run,
      vi.fn(),
    );
    expect(writeTool.call).not.toHaveBeenCalled();
    expect(simulated.failed).toBe(false);
    expect(simulated.simulated).toBe(true);
    expect(simulated.plannedAction).toEqual({
      tool: 'todoist__add-task',
      arguments: { content: 'Pay invoice' },
    });
  });
});
