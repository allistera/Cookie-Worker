import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createResponsesApi, modelAnswer, modelToolCall } from './helpers.js';

// Routing, CORS and auth wiring are what this file tests; the handlers have
// their own tests against a mock sql, so the database is stubbed here.
const mockQuery = vi.fn(
  /** @param {any[]} _args */ (..._args) => Promise.resolve(/** @type {any[]} */ ([])),
);
const sqlEnd = vi.fn(async () => undefined);
vi.mock('postgres', () => ({
  default: () => {
    /** @type {any} */
    const sql = (/** @type {any[]} */ ...args) => mockQuery(...args);
    sql.begin = async (/** @type {(sql: any) => unknown} */ callback) => callback(sql);
    sql.json = (/** @type {unknown} */ value) => value;
    sql.end = sqlEnd;
    return sql;
  },
}));

const verifyAccessToken = vi.fn();
vi.mock('../../../shared/auth-jwt.js', () => ({
  verifyAccessToken: (...args) => verifyAccessToken(...args),
  authFailureResponse: () => Response.json({ error: 'Unauthorized' }, { status: 401 }),
}));

const captureHandledException = vi.fn();
vi.mock('../src/sentry.js', () => ({
  createSentryOptions: () => ({ enabled: false }),
  captureHandledException: (...args) => captureHandledException(...args),
  tagTrigger: () => undefined,
}));

const worker = (await import('../src/worker.js')).default;

const PRODUCTION = 'https://mail.infinitywave.online';
const tasksCall = vi.fn(
  /** @param {any[]} _args */ async (..._args) => ({ status: 200, body: {} }),
);
const emailsCall = vi.fn(async () => ({ status: 200, body: { emails: [], nextCursor: null } }));
const calendarCall = vi.fn(async () => ({ status: 200, body: { calendars: [] } }));
const notificationsCall = vi.fn(async () => ({
  status: 200,
  body: {
    sent: true,
    ntfy: { attempted: true, sent: true },
    browser: { queued: true, deliveredTabs: 1, eventId: 'ev-1' },
  },
}));
const env = /** @type {any} */ ({
  HYPERDRIVE: { connectionString: 'postgres://stub' },
  AUTH0_DOMAIN: 'tenant.example.auth0.com',
  AUTH0_AUDIENCE: 'https://cookie-web/api',
  ALLOWED_ORIGIN: PRODUCTION,
  TASKS: { call: tasksCall },
  EMAILS: { call: emailsCall },
  CALENDAR: { call: calendarCall },
  NOTIFICATIONS: { call: notificationsCall },
  OPENAI_API_KEY: 'test-key',
});
const ID = '11111111-1111-4111-8111-111111111111';
const TRIGGER = { type: 'cron', expression: '0 0 * * 1', timeZone: 'Europe/London' };
const INSTRUCTION = 'Move every overdue task to today.';
const AUTOMATION = {
  id: ID,
  name: 'Clean slate',
  userId: 'user-1',
  email: 'owner@example.com',
  handler: 'agent',
  instruction: INSTRUCTION,
  trigger: TRIGGER,
};

/**
 * Stands in for OpenAI through the global fetch, which is what a run uses
 * in the deployed Worker: a model that moves the overdue tasks and says so.
 */
function stubModel() {
  const model = createResponsesApi([
    { status: 'completed', output: [modelToolCall('call_1', 'cookie_reschedule_overdue_tasks')] },
    modelAnswer({ succeeded: true, summary: 'Moved 1 overdue task to today.' }),
  ]);
  vi.stubGlobal('fetch', model.fetchImpl);
  return model;
}

/** @param {string} path @param {RequestInit & {json?: unknown}} [init] */
function request(path, { json, ...init } = {}) {
  return new Request(`https://cookie-web-automations.example${path}`, {
    ...init,
    body: json === undefined ? init.body : JSON.stringify(json),
    headers: {
      Origin: PRODUCTION,
      Authorization: 'Bearer token',
      ...(json === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...init.headers,
    },
  });
}

/** @param {Request} incoming */
function send(incoming) {
  /** @type {Promise<unknown>[]} */
  const pending = [];
  const ctx = /** @type {any} */ ({ waitUntil: (promise) => pending.push(promise) });
  return worker.fetch(incoming, env, ctx).then(async (response) => {
    await Promise.all(pending);
    return response;
  });
}

beforeEach(() => {
  verifyAccessToken.mockReset().mockResolvedValue({ userId: 'user-1' });
  mockQuery.mockReset().mockResolvedValue([]);
  tasksCall.mockClear();
  emailsCall.mockClear();
  calendarCall.mockClear();
  captureHandledException.mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('routing', () => {
  test('answers a CORS preflight without touching auth or the database', async () => {
    const response = await send(
      new Request('https://cookie-web-automations.example/automations', {
        method: 'OPTIONS',
        headers: { Origin: PRODUCTION, 'Access-Control-Request-Method': 'POST' },
      }),
    );

    expect(response.headers.get('Access-Control-Allow-Origin')).toBe(PRODUCTION);
    expect(verifyAccessToken).not.toHaveBeenCalled();
    expect(mockQuery).not.toHaveBeenCalled();
  });

  test('refuses a request without a valid token', async () => {
    verifyAccessToken.mockRejectedValue(new Error('bad token'));

    const response = await send(request('/automations'));

    expect(response.status).toBe(401);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  test('lists the caller’s automations with CORS headers', async () => {
    // The system automations are brought in step first: the Todoist
    // connections and the existing system rows, none of either here.
    mockQuery
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: ID }]);

    const response = await send(request('/automations'));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ automations: [{ id: ID }] });
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe(PRODUCTION);
  });

  test('creates an automation from a JSON body', async () => {
    mockQuery
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ count: 0 }])
      .mockResolvedValueOnce([{ id: ID }]);

    const response = await send(
      request('/automations', {
        method: 'POST',
        json: { name: 'Clean slate', instruction: INSTRUCTION, trigger: TRIGGER },
      }),
    );

    expect(response.status).toBe(201);
    expect(mockQuery.mock.calls[2].slice(1)).toEqual([
      'user-1',
      'Clean slate',
      INSTRUCTION,
      TRIGGER,
      // The first run is worked out from the moment of the request.
      expect.any(Date),
      // No MCP connections were given.
      [],
    ]);
  });

  test('routes PATCH and DELETE to the caller’s automation', async () => {
    mockQuery
      .mockResolvedValueOnce([{ trigger: TRIGGER, enabled: true, nextRunAt: null }])
      .mockResolvedValueOnce([{ id: ID, enabled: false }]);
    const patched = await send(
      request('/automations', { method: 'PATCH', json: { id: ID, enabled: false } }),
    );
    expect(await patched.json()).toEqual({ automation: { id: ID, enabled: false } });

    mockQuery.mockResolvedValueOnce([{ id: ID }]);
    const deleted = await send(request('/automations', { method: 'DELETE', json: { id: ID } }));
    expect(deleted.status).toBe(204);
  });

  test('runs an automation now through the model, with the tasks binding as its tools', async () => {
    const model = stubModel();
    mockQuery
      .mockResolvedValueOnce([AUTOMATION])
      .mockResolvedValueOnce([{ id: 'run-1', startedAt: '2026-11-28T15:00:00.000Z' }])
      .mockResolvedValueOnce([{ mirrored: 0, own: 1 }])
      .mockResolvedValueOnce([{ id: 'task-1', dueDate: '2026-11-20' }]);

    const response = await send(request('/automations/run', { method: 'POST', json: { id: ID } }));

    expect((await response.json()).run).toMatchObject({
      status: 'succeeded',
      summary: 'Moved 1 overdue task to today.',
    });
    expect(tasksCall).toHaveBeenCalledWith(
      { userId: 'user-1', email: 'owner@example.com' },
      expect.objectContaining({ method: 'PATCH', path: '/task-items' }),
    );
    expect(model.requests[0].headers.Authorization).toBe('Bearer test-key');
    expect(model.requests[0].body.input[1].content).toBe(INSTRUCTION);
  });

  test('uses Cookie mail and calendar tools as the owner without a saved MCP connection', async () => {
    const model = createResponsesApi([
      {
        status: 'completed',
        output: [
          modelToolCall('call_1', 'cookie_list_emails', { limit: 5 }),
          modelToolCall('call_2', 'cookie_list_calendars'),
        ],
      },
      modelAnswer({ succeeded: true, summary: 'No mail or calendars.' }),
    ]);
    vi.stubGlobal('fetch', model.fetchImpl);
    mockQuery
      .mockResolvedValueOnce([{ ...AUTOMATION, mcpServers: [] }])
      .mockResolvedValueOnce([{ id: 'run-1', startedAt: '2026-11-28T15:00:00.000Z' }]);

    const response = await send(request('/automations/run', { method: 'POST', json: { id: ID } }));

    expect((await response.json()).run.status).toBe('succeeded');
    const owner = { userId: 'user-1', email: 'owner@example.com' };
    expect(emailsCall).toHaveBeenCalledWith(owner, {
      method: 'GET',
      path: '/emails?folder=inbox&limit=5',
      body: undefined,
    });
    expect(calendarCall).toHaveBeenCalledWith(owner, {
      method: 'GET',
      path: '/calendars',
      body: undefined,
    });
    expect(model.requests[1].body.input.slice(-2)).toEqual([
      {
        type: 'function_call_output',
        call_id: 'call_1',
        output: '{"emails":[],"nextCursor":null}',
      },
      { type: 'function_call_output', call_id: 'call_2', output: '{"calendars":[]}' },
    ]);
  });

  test('sends a push notification through the NOTIFICATIONS service binding during a run', async () => {
    const model = createResponsesApi([
      {
        status: 'completed',
        output: [
          modelToolCall('call_1', 'cookie_send_push_notification', {
            title: 'Eye break',
            message: 'Look at something 20 feet away for 20 seconds.',
          }),
        ],
      },
      modelAnswer({ succeeded: true, summary: 'Sent an eye break push notification.' }),
    ]);
    vi.stubGlobal('fetch', model.fetchImpl);
    mockQuery
      .mockResolvedValueOnce([{ ...AUTOMATION, mcpServers: [] }])
      .mockResolvedValueOnce([{ id: 'run-1', startedAt: '2026-11-28T15:00:00.000Z' }]);

    const response = await send(request('/automations/run', { method: 'POST', json: { id: ID } }));

    expect((await response.json()).run).toMatchObject({
      status: 'succeeded',
      summary: 'Sent an eye break push notification.',
    });
    expect(notificationsCall).toHaveBeenCalledWith(
      { userId: 'user-1', email: 'owner@example.com' },
      {
        method: 'POST',
        path: '/push',
        body: {
          title: 'Eye break',
          body: 'Look at something 20 feet away for 20 seconds.',
        },
      },
    );
  });

  test('keeps Cookie MCP tools unavailable when the automation turned Cookie off', async () => {
    const model = createResponsesApi([
      { status: 'completed', output: [modelToolCall('call_1', 'cookie_list_emails')] },
      modelAnswer({ succeeded: false, summary: 'Cookie mail is unavailable.' }),
    ]);
    vi.stubGlobal('fetch', model.fetchImpl);
    mockQuery
      .mockResolvedValueOnce([{ ...AUTOMATION, useCookieMcp: false }])
      .mockResolvedValueOnce([{ id: 'run-1', startedAt: '2026-11-28T15:00:00.000Z' }]);

    const response = await send(request('/automations/run', { method: 'POST', json: { id: ID } }));

    expect((await response.json()).run.status).toBe('failed');
    expect(model.requests[0].body.tools).not.toContainEqual(
      expect.objectContaining({ name: 'cookie_list_emails' }),
    );
    expect(model.requests[0].body.tools).toContainEqual(
      expect.objectContaining({ name: 'cookie_reschedule_overdue_tasks' }),
    );
    expect(emailsCall).not.toHaveBeenCalled();
  });

  test('lists the tools for the built-in Cookie connection without a stored credential', async () => {
    const response = await send(request('/mcp-connections?server=cookie'));
    expect(await response.json()).toMatchObject({
      connection: {
        name: 'Cookie',
        connected: true,
        auth: 'none',
        tools: expect.arrayContaining([
          expect.objectContaining({ name: 'cookie_list_emails', readOnly: true }),
          expect.objectContaining({ name: 'cookie_save_draft', readOnly: false }),
        ]),
      },
    });
    expect(mockQuery).not.toHaveBeenCalled();
  });

  test('lists the caller’s runs', async () => {
    mockQuery.mockResolvedValueOnce([{ id: 'run-1', model: 'gpt-6-luna' }]);

    const response = await send(request('/automation-runs'));

    expect(await response.json()).toEqual({ runs: [{ id: 'run-1', model: 'gpt-6-luna' }] });
  });

  test('lists recent runs with details for a single automation via automationId', async () => {
    const runs = [
      {
        id: 'run-1',
        automationId: ID,
        status: 'succeeded',
        model: 'gpt-6-luna',
        details: { output: 'Done', logs: [] },
      },
    ];
    mockQuery.mockResolvedValueOnce(runs);

    const response = await send(request(`/automation-runs?automationId=${ID}`));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ runs });
    expect(mockQuery).toHaveBeenCalledWith(expect.anything(), ID, 'user-1', 10);
  });

  test('rejects a malformed automationId before querying the database', async () => {
    const response = await send(request('/automation-runs?automationId=bad'));
    expect(response.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  test('reads one run’s output and logs using the authenticated account', async () => {
    const run = {
      status: 'succeeded',
      summary: 'Report ready.',
      details: { output: 'Weekly report', logs: [{ tool: 'cookie_list_tasks', failed: false }] },
    };
    mockQuery.mockResolvedValueOnce([run]);

    const response = await send(request(`/automation-runs?id=${ID}`));

    expect(await response.json()).toEqual({ run });
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(mockQuery).toHaveBeenCalledWith(expect.anything(), ID, 'user-1');
    expect(mockQuery.mock.calls[0][0].join('?')).toContain('WHERE r.id = ? AND r.user_id = ?');
  });

  test('returns 404 when the run is missing or belongs to another account', async () => {
    const response = await send(request(`/automation-runs?id=${ID}`));
    expect(response.status).toBe(404);
  });

  test('rejects a malformed run ID before querying the database', async () => {
    const response = await send(request('/automation-runs?id=bad'));
    expect(response.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  test('previews an automation via POST /automations/dry-run without mutating tasks', async () => {
    const model = createResponsesApi([
      {
        status: 'completed',
        output: [modelToolCall('call_1', 'cookie_create_task', { content: 'Dry-run task' })],
      },
      modelAnswer({ succeeded: true, summary: 'Would create 1 task.' }),
    ]);
    vi.stubGlobal('fetch', model.fetchImpl);
    mockQuery.mockResolvedValueOnce([AUTOMATION]);

    const response = await send(
      request('/automations/dry-run', { method: 'POST', json: { id: ID } }),
    );

    expect(response.status).toBe(200);
    expect((await response.json()).run).toMatchObject({
      dryRun: true,
      status: 'succeeded',
      summary: 'Would create 1 task.',
      details: {
        plannedActions: [{ tool: 'cookie_create_task', arguments: { content: 'Dry-run task' } }],
      },
    });
    expect(tasksCall).not.toHaveBeenCalled();
  });

  test.each([
    ['/automations', 'PUT', 'GET, POST, PATCH, DELETE'],
    ['/automations/run', 'GET', 'POST'],
    ['/automations/dry-run', 'GET', 'POST'],
    ['/automation-runs', 'POST', 'GET'],
  ])('answers 405 with the allowed methods for %s %s', async (path, method, allow) => {
    const response = await send(request(path, { method }));

    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe(allow);
  });

  test('routes the MCP connection paths to their handlers', async () => {
    // Neither needs the server: an unknown one is refused, and forgetting a
    // connection is a single delete.
    const unknown = await send(request('/mcp-connections?server=nope'));
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get('Access-Control-Allow-Origin')).toBe(PRODUCTION);

    const forgotten = await send(
      request('/mcp-connections', { method: 'DELETE', json: { server: 'todoist' } }),
    );
    expect(await forgotten.json()).toEqual({ ok: true });
    expect(mockQuery.mock.calls.at(-1)?.[0].join('?')).toContain('DELETE FROM mcp_connections');

    const invalidCustom = await send(
      request('/mcp-connections/custom', { method: 'POST', json: { url: 'http://localhost/mcp' } }),
    );
    expect(invalidCustom.status).toBe(400);

    mockQuery.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'mcp_12345678' }]);
    const deletedCustom = await send(
      request('/mcp-connections/custom', {
        method: 'DELETE',
        json: { server: 'mcp_12345678' },
      }),
    );
    expect(deletedCustom.status).toBe(200);
    expect(await deletedCustom.json()).toEqual({ ok: true });
  });

  test('refuses a sign-in until the encryption key is set, and a method a path does not take', async () => {
    for (const path of ['/mcp-connections/oauth/start', '/mcp-connections/oauth/finish']) {
      const response = await send(
        request(path, { method: 'POST', json: { server: 'todoist', state: 's', code: 'c' } }),
      );
      expect(response.status).toBe(503);
    }

    const wrongMethod = await send(request('/mcp-connections', { method: 'POST', json: {} }));
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get('Allow')).toBe('GET, PUT, DELETE');
    const getOnPost = await send(request('/mcp-connections/oauth/start'));
    expect(getOnPost.status).toBe(405);
  });

  test('answers 404 for an unknown path', async () => {
    expect((await send(request('/automations/unknown'))).status).toBe(404);
  });

  test('refuses a body that is not a JSON object', async () => {
    const response = await send(request('/automations', { method: 'POST', json: [1, 2] }));
    expect(response.status).toBe(400);
  });

  test('reports a database failure and answers 500 without its detail', async () => {
    mockQuery.mockRejectedValue(new Error('connection lost: postgres://secret'));

    const response = await send(request('/automation-runs'));

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Request failed' });
    expect(captureHandledException).toHaveBeenCalledWith(
      'fetch',
      expect.any(Error),
      env,
      expect.objectContaining({ path: '/automation-runs' }),
    );
  });
});

describe('scheduled', () => {
  /** @returns {Promise<void>} */
  async function tick() {
    /** @type {Promise<unknown>[]} */
    const pending = [];
    const ctx = /** @type {any} */ ({ waitUntil: (promise) => pending.push(promise) });
    await worker.scheduled(
      /** @type {any} */ ({ scheduledTime: Date.parse('2026-11-30T00:00:00Z') }),
      env,
      ctx,
    );
    await Promise.all(pending);
  }

  test('runs what is due at the tick’s own time and closes its connection', async () => {
    const model = stubModel();
    mockQuery
      // Settle unfinished runs, drop old runs, drop old event rows, then the
      // system automations' two reads.
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([AUTOMATION])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'run-1' }])
      .mockResolvedValueOnce([]) // spare execution slot checks for another due cron run
      .mockResolvedValueOnce([]) // spare execution slot checks for any due event run
      .mockResolvedValueOnce([{ mirrored: 0, own: 1 }])
      .mockResolvedValueOnce([{ id: 'task-1', dueDate: '2026-11-20' }]);

    await tick();

    expect(tasksCall).toHaveBeenCalledTimes(1);
    expect(tasksCall.mock.calls[0][1]).toMatchObject({
      body: { id: 'task-1', dueDate: '2026-11-30', ifDueDate: '2026-11-20', ifOpen: true },
    });
    expect(model.requests).toHaveLength(2);
    expect(sqlEnd).toHaveBeenCalled();
  });

  test('reports a tick that fails instead of throwing', async () => {
    mockQuery.mockRejectedValue(new Error('connection lost'));

    await expect(tick()).resolves.toBeUndefined();
    expect(captureHandledException).toHaveBeenCalledWith('scheduled', expect.any(Error), env);
  });
});
