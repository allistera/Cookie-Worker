import { describe, expect, test, vi } from 'vitest';
import {
  createMcpServer,
  createMockSql,
  createResponsesApi,
  createTasksService,
  modelAnswer,
  modelToolCall,
} from './helpers.js';

vi.mock('cloudflare:workers', () => ({
  WorkflowEntrypoint: class WorkflowEntrypoint {},
}));

vi.mock('cloudflare:workflows', () => ({
  NonRetryableError: class NonRetryableError extends Error {
    constructor(message) {
      super(message);
      this.name = 'NonRetryableError';
    }
  },
}));

vi.mock('../src/sentry.js', () => ({
  captureHandledException: vi.fn(),
}));

const { executeWorkflowRun } = await import('../src/workflow.js');
const { captureHandledException } = await import('../src/sentry.js');

const AUTOMATION = {
  id: 'automation-1',
  userId: 'user-1',
  email: 'owner@example.com',
  handler: 'agent',
  instruction: 'Move every overdue task to today.',
  trigger: { type: 'cron', expression: '0 0 * * *', timeZone: 'Europe/London' },
};

// Workflows rejects a step whose `retries` lacks `limit` or `delay`
// ("Step config ... is in a invalid format"), even when the limit is 0.
function assertValidStepConfig(name, config) {
  if (config?.retries === undefined) return;
  const { limit, delay } = config.retries;
  if (typeof limit !== 'number' || delay === undefined) {
    throw new Error(`WorkflowFatalError: Step config for "${name}" is in a invalid format.`);
  }
}

function stubStep() {
  /** @type {{name: string, config: any}[]} */
  const steps = [];
  const step = {
    async do(name, configOrCallback, callback) {
      const fn = typeof configOrCallback === 'function' ? configOrCallback : callback;
      const config = typeof configOrCallback === 'function' ? undefined : configOrCallback;
      assertValidStepConfig(name, config);
      steps.push({ name, config });
      return fn();
    },
  };
  return { step, steps };
}

describe('executeWorkflowRun', () => {
  test('checkpoints prepare, model turns, tool calls, and outcome with short-lived DB clients', async () => {
    const sqlClients = [];
    const openSql = vi.fn(() => {
      const client = createMockSql([
        [{ mirrored: 0, own: 1 }],
        [{ id: 'task-1', dueDate: '2026-11-20' }],
        [],
      ]);
      sqlClients.push(client);
      return client;
    });
    const closeSql = vi.fn(async () => undefined);
    const tasks = createTasksService();
    const model = createResponsesApi([
      { status: 'completed', output: [modelToolCall('call_1', 'cookie_reschedule_overdue_tasks')] },
      modelAnswer({ succeeded: true, summary: 'Moved 1 overdue task to today.' }),
    ]);
    const { step, steps } = stubStep();

    const outcome = await executeWorkflowRun(
      { automation: AUTOMATION, runId: 'run-1', scheduledAt: '2026-11-28T00:00:00Z' },
      {
        HYPERDRIVE: { connectionString: 'postgres://stub' },
        TASKS: tasks,
        OPENAI_API_KEY: 'test-key',
        fetchImpl: model.fetchImpl,
      },
      step,
      { createSql: /** @type {any} */ (openSql), endSql: closeSql },
    );

    expect(outcome).toEqual({
      status: 'succeeded',
      summary: 'Moved 1 overdue task to today.',
      model: 'gpt-6-luna',
    });
    expect(steps.map((s) => s.name)).toEqual([
      'prepare',
      'model-step-0',
      'tool-0-0-cookie_reschedule_overdue_tasks',
      'model-step-1',
      'record-outcome',
    ]);
    // Tool step runs at-most-once so side-effecting actions aren't duplicated on crash.
    expect(steps[2].config.retries.limit).toBe(0);
    // Every DB client opened inside a step is closed inside that same step.
    expect(closeSql).toHaveBeenCalledTimes(openSql.mock.calls.length);
    expect(tasks.calls).toHaveLength(1);
  });

  test('connects a tool call only to the server the tool belongs to', async () => {
    const docsUrl = 'https://docs.example.com/mcp';
    const notesUrl = 'https://notes.example.com/mcp';
    const server = (
      /** @type {string} */ id,
      /** @type {string} */ name,
      /** @type {string} */ url,
    ) => [{ id, name, url, authMode: 'none' }];
    const docs = createMcpServer({ url: docsUrl, token: null, tools: [{ name: 'search__all' }] });
    const notes = createMcpServer({ url: notesUrl, token: null, tools: [{ name: 'add' }] });
    // Notes answers while the run is prepared, then goes down.
    let notesDown = false;
    /** @type {string[]} */
    const asked = [];
    const publicRequest = vi.fn(async (url, options) => {
      asked.push(String(url));
      if (String(url) !== notesUrl) return docs.request(url, options);
      if (notesDown) throw new Error('unreachable');
      return notes.request(url, options);
    });
    const servers = {
      mcp_a1b2c3d4: server('mcp_a1b2c3d4', 'Docs', docsUrl),
      mcp_e5f6a7b8: server('mcp_e5f6a7b8', 'Notes', notesUrl),
    };
    const openSql = vi.fn(() => {
      const client = createMockSql();
      client.mockImplementation(async (_strings, ...values) => servers[values[1]] ?? []);
      return client;
    });
    const model = createResponsesApi([
      { status: 'completed', output: [modelToolCall('call_1', 'mcp_a1b2c3d4__search__all')] },
      modelAnswer({ succeeded: true, summary: 'Searched.' }),
    ]);
    const { step } = stubStep();
    const fetchImpl = vi.fn(async (/** @type {any[]} */ ...args) => {
      notesDown = true;
      asked.length = 0;
      return /** @type {any} */ (model.fetchImpl)(...args);
    });
    /** @type {string[]} */
    const askedByTool = [];
    const watched = {
      do: (/** @type {string} */ name, /** @type {any} */ config, /** @type {any} */ callback) =>
        step.do(name, config, async () => {
          const result = await callback();
          if (name.startsWith('tool-')) {
            askedByTool.push(...asked);
            expect(result).toEqual({ output: 'search__all ran', failed: false });
          }
          return result;
        }),
    };

    const outcome = await executeWorkflowRun(
      {
        automation: { ...AUTOMATION, mcpServers: ['mcp_e5f6a7b8', 'mcp_a1b2c3d4'] },
        runId: 'run-mcp',
        scheduledAt: '2026-11-28T00:00:00Z',
      },
      {
        HYPERDRIVE: { connectionString: 'postgres://stub' },
        OPENAI_API_KEY: 'test-key',
        fetchImpl,
        publicRequest,
      },
      watched,
      { createSql: /** @type {any} */ (openSql), endSql: vi.fn(async () => undefined) },
    );

    expect(outcome.status).toBe('succeeded');
    expect(new Set(askedByTool)).toEqual(new Set([docsUrl]));
  });

  test('fails cleanly without leaking internal errors on non-retryable model rejection', async () => {
    vi.mocked(captureHandledException).mockReset();
    const openSql = vi.fn(() => createMockSql([[]]));
    const closeSql = vi.fn(async () => undefined);
    const fetchImpl = vi.fn(async () =>
      Response.json(
        { error: { code: 'invalid_api_key', message: 'secret detail' } },
        { status: 401 },
      ),
    );
    const { step, steps } = stubStep();

    const outcome = await executeWorkflowRun(
      { automation: AUTOMATION, runId: 'run-2', scheduledAt: '2026-11-28T00:00:00Z' },
      {
        HYPERDRIVE: { connectionString: 'postgres://stub' },
        OPENAI_API_KEY: 'test-key',
        fetchImpl,
      },
      step,
      { createSql: /** @type {any} */ (openSql), endSql: closeSql },
    );

    expect(outcome).toEqual({
      status: 'failed',
      summary: 'The run failed.',
      model: 'gpt-6-luna',
    });
    expect(outcome.summary).not.toContain('secret detail');
    expect(steps.map((s) => s.name)).toEqual(['prepare', 'model-step-0', 'record-outcome']);
    expect(captureHandledException).toHaveBeenCalledOnce();
  });

  test('records a clear user-facing failure when instruction is missing', async () => {
    const sql = createMockSql([[]]);
    const openSql = vi.fn(() => sql);
    const closeSql = vi.fn(async () => undefined);
    const { step, steps } = stubStep();

    const outcome = await executeWorkflowRun(
      {
        automation: { ...AUTOMATION, instruction: '   ' },
        runId: 'run-3',
        scheduledAt: '2026-11-28T00:00:00Z',
      },
      { HYPERDRIVE: { connectionString: 'postgres://stub' }, OPENAI_API_KEY: 'test-key' },
      step,
      { createSql: /** @type {any} */ (openSql), endSql: closeSql },
    );

    expect(outcome).toEqual({
      status: 'failed',
      summary: 'This automation has no AI Task. Add one in its settings.',
      model: 'gpt-6-luna',
    });
    expect(steps.map((s) => s.name)).toEqual(['prepare', 'record-outcome']);
  });

  test('dispatches chained automations via AUTOMATION_WORKFLOW when a workflow run succeeds', async () => {
    const parentId = '11111111-1111-4111-8111-111111111111';
    const childId = '22222222-2222-4222-8222-222222222222';
    const childRow = {
      id: childId,
      name: 'Follow up',
      userId: 'user-1',
      email: 'owner@example.com',
      handler: 'agent',
      instruction: 'Notify owner.',
      trigger: {
        type: 'event',
        event: 'automation_succeeded',
        sourceAutomationId: parentId,
        timeZone: 'Europe/London',
      },
      mcpServers: [],
      useCookieMcp: true,
    };
    let openCount = 0;
    const openSql = vi.fn(() => {
      openCount += 1;
      if (openCount === 1) return createMockSql([[]]); // prepare
      return createMockSql([
        [], // settleRun
        [childRow], // listChainedAutomations
        [{ name: 'First job' }], // parent name lookup
        [{ event_key: 'run:run-chain-1' }], // dedupe
        [{ id: 'run-child-2' }], // insert child run
      ]);
    });
    const closeSql = vi.fn(async () => undefined);
    const createWorkflow = vi.fn(async () => ({ id: 'run-child-2' }));
    const model = createResponsesApi([
      modelAnswer({ succeeded: true, summary: 'First finished.', output: 'Report data' }),
    ]);
    const { step } = stubStep();

    const outcome = await executeWorkflowRun(
      {
        automation: { ...AUTOMATION, id: parentId },
        runId: 'run-chain-1',
        scheduledAt: '2026-11-28T00:00:00Z',
      },
      {
        HYPERDRIVE: { connectionString: 'postgres://stub' },
        TASKS: createTasksService(),
        OPENAI_API_KEY: 'test-key',
        AUTOMATION_WORKFLOW: { create: createWorkflow },
        fetchImpl: model.fetchImpl,
      },
      step,
      { createSql: /** @type {any} */ (openSql), endSql: closeSql },
    );

    expect(outcome).toEqual({
      status: 'succeeded',
      summary: 'First finished.',
      model: 'gpt-6-luna',
    });
    expect(createWorkflow).toHaveBeenCalledWith({
      id: 'run-child-2',
      params: expect.objectContaining({
        runId: 'run-child-2',
        chainDepth: 1,
        automation: expect.objectContaining({
          id: childId,
          instruction: 'Notify owner.',
          eventData: expect.objectContaining({ output: 'Report data' }),
        }),
      }),
    });
  });
});
