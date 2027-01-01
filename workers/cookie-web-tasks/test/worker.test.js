import { beforeEach, describe, expect, test, vi } from 'vitest';

// Routing/CORS/auth wiring is what this file tests — the business logic
// (tasks.js/documents.js/interests.js/etc.) already has its own unit tests
// against a mock sql, so the database, storage, and fetch are stubbed
// here rather than exercised.
const mockQuery = vi.fn(
  /** @param {any[]} _args */ (..._args) => Promise.resolve(/** @type {any[]} */ ([])),
);
const sqlEnd = vi.fn(async () => undefined);
vi.mock('postgres', () => ({
  default: () => {
    /** @type {any} */
    const sql = (/** @type {any[]} */ ...args) => mockQuery(...args);
    sql.json = (/** @type {any} */ value) => ({ __json: value });
    sql.array = (/** @type {any} */ value) => ({ __array: value });
    sql.begin = async (/** @type {(sql: any) => unknown} */ callback) => callback(sql);
    sql.end = sqlEnd;
    return sql;
  },
}));

const put = vi.fn().mockResolvedValue({});
const runObjectCleanup = vi.fn(async () => undefined);
vi.mock('../src/files/objectCleanup.js', () => ({
  runObjectCleanup: (/** @type {any[]} */ ..._args) => runObjectCleanup(),
  queueObjectCleanup: async () => undefined,
  registerDocumentImage: async () => undefined,
}));

const runFileBackup = vi.fn(async () => undefined);
vi.mock('../src/files/fileBackup.js', () => ({
  runFileBackup: (/** @type {any[]} */ ..._args) => runFileBackup(),
}));

const verifyAccessToken = vi.fn();
vi.mock('../../../shared/auth-jwt.js', () => ({
  verifyAccessToken: (/** @type {any[]} */ ...args) => verifyAccessToken(...args),
  authFailureResponse: () => Response.json({ error: 'Unauthorized' }, { status: 401 }),
}));
vi.mock('../../../shared/rate-limit.js', () => ({ allowRequest: async () => true }));

const captureHandledException = vi.fn();
vi.mock('../src/sentry.js', () => ({
  createSentryOptions: () => ({ enabled: false }),
  captureHandledException: (/** @type {any[]} */ ...args) => captureHandledException(...args),
  tagTrigger: () => undefined,
}));

const { default: worker, createSearchSyncQueue } = await import('../src/worker.js');

const PRODUCTION = 'https://mail.infinitywave.online';
const env = /** @type {any} */ ({
  HYPERDRIVE: { connectionString: 'postgres://stub' },
  AUTH0_DOMAIN: 'tenant.example.auth0.com',
  AUTH0_AUDIENCE: 'https://cookie-web/api',
  ALLOWED_ORIGIN: PRODUCTION,
  ENRICHER: { fetch: vi.fn(async () => ({ ok: true, status: 200 })) },
  ENRICHER_TRIGGER_TOKEN: 'trigger-secret',
  OWNER_EMAIL: 'owner@example.com',
  FILES: { put, get: vi.fn(), delete: vi.fn(async () => undefined) },
});
const ctx = /** @type {any} */ ({
  waitUntil: (/** @type {Promise<unknown>} */ promise) => promise,
});

/** @param {string} path @param {RequestInit} [init] */
function request(path, init = {}) {
  return new Request(`https://cookie-web-tasks.example${path}`, {
    ...init,
    headers: { Origin: PRODUCTION, Authorization: 'Bearer token', ...init.headers },
  });
}

const TASK_ID = '11111111-1111-1111-1111-111111111111';
const DOC_ID = '22222222-2222-2222-2222-222222222222';

beforeEach(() => {
  vi.clearAllMocks();
  verifyAccessToken.mockResolvedValue({ userId: 'user-1', email: 'owner@example.com' });
  mockQuery.mockReset().mockResolvedValue([]);
  put.mockResolvedValue({});
  runObjectCleanup.mockReset().mockResolvedValue(undefined);
  runFileBackup.mockReset().mockResolvedValue(undefined);
  env.FILES.get.mockReset();
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok: true, status: 200 })),
  );
});

describe('CORS preflight', () => {
  test('answers OPTIONS from an allowed origin without touching auth or the database', async () => {
    const response = await worker.fetch(
      new Request('https://cookie-web-tasks.example/tasks', {
        method: 'OPTIONS',
        headers: { Origin: PRODUCTION },
      }),
      env,
      ctx,
    );
    expect(response.status).toBe(204);
    expect(verifyAccessToken).not.toHaveBeenCalled();
  });
});

describe('auth', () => {
  test('rejects a request that fails verification', async () => {
    verifyAccessToken.mockRejectedValue(new Error('invalid token'));
    const response = await worker.fetch(request('/tasks'), env, ctx);
    expect(response.status).toBe(401);
  });
});

describe('routing — /tasks', () => {
  test('GET /tasks dispatches to getTasks', async () => {
    const response = await worker.fetch(request('/tasks'), env, ctx);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({ tasks: [], digest: null, news: null, live: { codes: [], mail: [] } });
  });

  test('POST /tasks dispatches to postTasks', async () => {
    const response = await worker.fetch(
      request('/tasks', {
        method: 'POST',
        body: JSON.stringify({ id: TASK_ID, action: 'complete' }),
      }),
      env,
      ctx,
    );
    // Empty mock result -> "task not found", proof the request reached postTasks.
    expect(response.status).toBe(404);
  });

  test('DELETE on /tasks returns 405', async () => {
    const response = await worker.fetch(request('/tasks', { method: 'DELETE' }), env, ctx);
    expect(response.status).toBe(405);
  });

  test('invalid JSON on POST /tasks returns 400 before reaching a handler', async () => {
    const response = await worker.fetch(
      request('/tasks', { method: 'POST', body: '{not json' }),
      env,
      ctx,
    );
    expect(response.status).toBe(400);
  });
});

describe('routing — /tasks/refresh', () => {
  test('POST /tasks/refresh dispatches to postRefresh', async () => {
    mockQuery
      .mockResolvedValueOnce([{ email: 'owner@example.com' }])
      .mockResolvedValueOnce([{ allowed: true }]);
    const response = await worker.fetch(request('/tasks/refresh', { method: 'POST' }), env, ctx);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  test('POST /tasks/refresh?scheduled=1 asks the enricher for a scheduled run', async () => {
    mockQuery
      .mockResolvedValueOnce([{ email: 'owner@example.com' }])
      .mockResolvedValueOnce([{ allowed: true }]);
    const response = await worker.fetch(
      request('/tasks/refresh?scheduled=1', { method: 'POST' }),
      env,
      ctx,
    );
    expect(response.status).toBe(200);
    const [url] = /** @type {any[]} */ (env.ENRICHER.fetch.mock.calls.at(-1));
    expect(String(url)).toBe('https://data-enricher/run?phase=today&scheduled=1');
  });

  test('GET on /tasks/refresh returns 405', async () => {
    const response = await worker.fetch(request('/tasks/refresh'), env, ctx);
    expect(response.status).toBe(405);
  });

  // The enricher rebuilds the fixed OWNER_EMAIL mailbox's AI state, so a
  // provisioned non-owner must not be able to spend that owner's budget.
  test('POST /tasks/refresh from a non-owner account returns 403', async () => {
    verifyAccessToken.mockResolvedValue({ userId: 'user-2', email: 'guest@example.com' });
    mockQuery.mockResolvedValueOnce([{ email: 'guest@example.com' }]);
    const response = await worker.fetch(request('/tasks/refresh', { method: 'POST' }), env, ctx);
    expect(response.status).toBe(403);
    // The owner check reads the caller's own users row, by id.
    expect(mockQuery.mock.calls[0][0].join('?')).toContain('FROM users WHERE id = ?');
    expect(mockQuery.mock.calls[0].slice(1)).toEqual(['user-2']);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  test('POST /tasks/refresh without OWNER_EMAIL configured returns 403', async () => {
    const response = await worker.fetch(
      request('/tasks/refresh', { method: 'POST' }),
      { ...env, OWNER_EMAIL: undefined },
      ctx,
    );
    expect(response.status).toBe(403);
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

describe('routing — /tasks/news-picks/refresh', () => {
  const post = () => request('/tasks/news-picks/refresh', { method: 'POST' });

  test('runs news picks for the mailbox owner', async () => {
    mockQuery
      .mockResolvedValueOnce([{ email: 'owner@example.com' }])
      .mockResolvedValueOnce([{ allowed: true }]);
    env.ENRICHER.fetch.mockResolvedValueOnce(Response.json({ stories: 3, failedSources: [] }));
    const response = await worker.fetch(post(), env, ctx);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ stories: 3, failedSources: [] });
  });

  test('is limited to the mailbox owner', async () => {
    verifyAccessToken.mockResolvedValue({ userId: 'user-2', email: 'guest@example.com' });
    mockQuery.mockResolvedValueOnce([{ email: 'guest@example.com' }]);
    env.ENRICHER.fetch.mockClear();
    const response = await worker.fetch(post(), env, ctx);
    expect(response.status).toBe(403);
    expect(env.ENRICHER.fetch).not.toHaveBeenCalled();
  });
});

describe('routing — /tasks/todoist', () => {
  const KEY = btoa(String.fromCharCode(...Array.from({ length: 32 }, (_, i) => i + 1)));
  const todoistEnv = { ...env, TODOIST_TOKEN_ENCRYPTION_KEY: KEY };

  test('GET /tasks/todoist dispatches to getTodoistSettings', async () => {
    const response = await worker.fetch(request('/tasks/todoist'), todoistEnv, ctx);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      todoist: expect.objectContaining({ configured: true, connected: false }),
    });
  });

  test('GET /tasks/todoist without the encryption key still answers, as not configured', async () => {
    const response = await worker.fetch(request('/tasks/todoist'), env, ctx);
    expect((await response.json()).todoist.configured).toBe(false);
  });

  test('PUT /tasks/todoist dispatches to putTodoistSettings', async () => {
    const response = await worker.fetch(
      request('/tasks/todoist', { method: 'PUT', body: JSON.stringify({ enabled: true }) }),
      todoistEnv,
      ctx,
    );
    // Empty mock result -> "connect first", proof the body reached the handler.
    expect(response.status).toBe(404);
  });

  test('DELETE /tasks/todoist dispatches to deleteTodoistSettings', async () => {
    mockQuery.mockResolvedValueOnce([{ user_id: 'user-1' }]);
    const response = await worker.fetch(
      request('/tasks/todoist', { method: 'DELETE' }),
      todoistEnv,
      ctx,
    );
    expect(response.status).toBe(200);
  });

  test('PATCH on /tasks/todoist returns 405', async () => {
    const response = await worker.fetch(
      request('/tasks/todoist', { method: 'PATCH' }),
      todoistEnv,
      ctx,
    );
    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('GET, PUT, DELETE');
  });

  test('POST /tasks/todoist/sync dispatches to postTodoistSync', async () => {
    // allowRequest is mocked above; the first query is the connection read.
    mockQuery.mockResolvedValueOnce([]);
    const response = await worker.fetch(
      request('/tasks/todoist/sync', { method: 'POST' }),
      todoistEnv,
      ctx,
    );
    expect(response.status).toBe(404);
    expect((await response.json()).error).toBe('Connect Todoist first');
  });

  test('GET on /tasks/todoist/sync returns 405 and deeper paths 404', async () => {
    expect((await worker.fetch(request('/tasks/todoist/sync'), todoistEnv, ctx)).status).toBe(405);
    expect((await worker.fetch(request('/tasks/todoist/other'), todoistEnv, ctx)).status).toBe(404);
  });
});

describe('scheduled', () => {
  const controller = /** @type {any} */ ({ scheduledTime: Date.parse('2026-12-01T09:00:00Z') });

  test('runs recycle-bin purge, storage cleanup and the file backup: Todoist sync is not scheduled here', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    // Two deletes, and the condition on scheduled emails, a fragment of the second.
    mockQuery.mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([]);

    await worker.scheduled(controller, env, ctx);

    expect(runObjectCleanup).toHaveBeenCalledTimes(1);
    expect(runFileBackup).toHaveBeenCalledTimes(1);
    expect(mockQuery).toHaveBeenCalledTimes(3);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('reports a cleanup failure and still backs files up', async () => {
    const failure = new Error('cleanup unavailable');
    runObjectCleanup.mockRejectedValueOnce(failure);
    await worker.scheduled(controller, env, ctx);
    expect(captureHandledException).toHaveBeenCalledWith('scheduled', failure, env);
    expect(runFileBackup).toHaveBeenCalledTimes(1);
  });

  test('reports a backup failure', async () => {
    const failure = new Error('backup unavailable');
    runFileBackup.mockRejectedValueOnce(failure);
    await worker.scheduled(controller, env, ctx);
    expect(captureHandledException).toHaveBeenCalledWith('file_backup', failure, env);
  });
});

describe('routing — /tasks/interests', () => {
  test('GET /tasks/interests dispatches to getInterests', async () => {
    const response = await worker.fetch(request('/tasks/interests'), env, ctx);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ interests: [], personaliseGithub: false });
  });

  test('PUT /tasks/interests dispatches to putInterests', async () => {
    mockQuery.mockResolvedValueOnce([{ interests: ['Vue'] }]);
    const response = await worker.fetch(
      request('/tasks/interests', { method: 'PUT', body: JSON.stringify({ interests: ['Vue'] }) }),
      env,
      ctx,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ interests: ['Vue'], personaliseGithub: false });
  });

  test('POST on /tasks/interests returns 405', async () => {
    const response = await worker.fetch(request('/tasks/interests', { method: 'POST' }), env, ctx);
    expect(response.status).toBe(405);
  });
});

describe('routing — /tasks/enrichment-settings', () => {
  test('GET returns owner settings with defaults when none are stored', async () => {
    mockQuery
      .mockResolvedValueOnce([{ email: 'owner@example.com' }])
      .mockResolvedValueOnce([{ enrichment_settings: null }]);
    const response = await worker.fetch(request('/tasks/enrichment-settings'), env, ctx);
    expect(response.status).toBe(200);
    expect((await response.json()).enrichmentSettings.model).toBe('gpt-6-luna');
  });

  test('PUT saves validated owner settings', async () => {
    const enrichmentSettings = {
      model: 'gpt-6-luna',
      schedule: {
        enabled: true,
        days: ['mon'],
        startHour: 9,
        endHour: 19,
        intervalHours: 1,
        timezone: 'Europe/London',
      },
    };
    mockQuery
      .mockResolvedValueOnce([{ email: 'owner@example.com' }])
      .mockResolvedValueOnce([{ enrichment_settings: enrichmentSettings }]);
    const response = await worker.fetch(
      request('/tasks/enrichment-settings', {
        method: 'PUT',
        body: JSON.stringify({ enrichmentSettings }),
      }),
      env,
      ctx,
    );
    expect(response.status).toBe(200);
  });

  test('rejects a non-owner before reading or writing settings', async () => {
    verifyAccessToken.mockResolvedValue({ userId: 'user-2', email: 'guest@example.com' });
    mockQuery.mockResolvedValueOnce([{ email: 'guest@example.com' }]);
    const response = await worker.fetch(request('/tasks/enrichment-settings'), env, ctx);
    expect(response.status).toBe(403);
    // Only the owner lookup ran: settings were neither read nor written.
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });

  test('rejects unsupported methods', async () => {
    const response = await worker.fetch(
      request('/tasks/enrichment-settings', { method: 'POST' }),
      env,
      ctx,
    );
    expect(response.status).toBe(405);
  });
});

describe('routing — /tasks/daily-note-seed', () => {
  test('GET /tasks/daily-note-seed dispatches to getDailyNoteSeed', async () => {
    const response = await worker.fetch(request('/tasks/daily-note-seed'), env, ctx);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ blocks: [] });
  });

  test('PUT /tasks/daily-note-seed dispatches to putDailyNoteSeed', async () => {
    mockQuery.mockResolvedValueOnce([{ blocks: [] }]);
    const response = await worker.fetch(
      request('/tasks/daily-note-seed', { method: 'PUT', body: JSON.stringify({ blocks: [] }) }),
      env,
      ctx,
    );
    expect(response.status).toBe(200);
  });
});

describe('routing — /tasks/image-upload', () => {
  test('POST /tasks/image-upload dispatches to postImageUpload with the bucket wired', async () => {
    const form = new FormData();
    form.set(
      'image',
      new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], 'photo.png', {
        type: 'image/png',
      }),
    );
    const response = await worker.fetch(
      request('/tasks/image-upload', { method: 'POST', body: form }),
      env,
      ctx,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      url: expect.stringContaining('.private.blob.vercel-storage.com/documents/'),
    });
    expect(put).toHaveBeenCalledWith(
      expect.stringMatching(/^documents\/.+\/[0-9a-f-]{36}\.png$/),
      expect.any(ArrayBuffer),
      { httpMetadata: { contentType: 'image/png' } },
    );
  });

  test('GET on /tasks/image-upload returns 405', async () => {
    const response = await worker.fetch(request('/tasks/image-upload'), env, ctx);
    expect(response.status).toBe(405);
  });
});

describe('routing — /documents', () => {
  test('GET /documents dispatches to getDocuments', async () => {
    const response = await worker.fetch(request('/documents'), env, ctx);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ folders: [], documents: [], truncated: false });
  });

  test('POST /documents dispatches to createDocument', async () => {
    const response = await worker.fetch(
      request('/documents', {
        method: 'POST',
        body: JSON.stringify({ kind: 'folder', title: 'Notes' }),
      }),
      env,
      ctx,
    );
    // No user row returned -> "user not found", proof the request reached createDocument.
    expect(response.status).toBe(404);
  });

  test('PATCH /documents dispatches to updateDocument', async () => {
    const response = await worker.fetch(
      request('/documents', {
        method: 'PATCH',
        body: JSON.stringify({ id: DOC_ID, starred: true }),
      }),
      env,
      ctx,
    );
    // No row returned -> "document not found", proof the request reached updateDocument.
    expect(response.status).toBe(404);
  });

  test('PATCH /documents with kind tag dispatches to updateTagStyle', async () => {
    const response = await worker.fetch(
      request('/documents', {
        method: 'PATCH',
        body: JSON.stringify({ kind: 'tag', name: 'two words', color: '#1a73e8' }),
      }),
      env,
      ctx,
    );
    // updateDocument would refuse the missing id; this is the tag route's own refusal.
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'name must be a valid document tag' });
  });

  test('DELETE /documents dispatches to deleteDocument', async () => {
    const response = await worker.fetch(
      request('/documents', { method: 'DELETE', body: JSON.stringify({ id: DOC_ID }) }),
      env,
      ctx,
    );
    expect(response.status).toBe(404);
  });

  test('invalid JSON on POST /documents returns 400 before reaching a handler', async () => {
    const response = await worker.fetch(
      request('/documents', { method: 'POST', body: '{not json' }),
      env,
      ctx,
    );
    expect(response.status).toBe(400);
  });

  test('GET /documents/related requires a valid, owned document', async () => {
    const invalid = await worker.fetch(request('/documents/related?document=nope'), env, ctx);
    expect(invalid.status).toBe(400);
    mockQuery.mockResolvedValueOnce([]);
    const missing = await worker.fetch(
      request('/documents/related?document=33333333-3333-4333-8333-333333333333'),
      env,
      ctx,
    );
    expect(missing.status).toBe(404);
  });

  test('GET /documents/links dispatches to the mentions and outgoing-link handlers', async () => {
    mockQuery.mockResolvedValueOnce([]);
    const mentions = await worker.fetch(request('/documents/links?type=task&id=t1'), env, ctx);
    expect(mentions.status).toBe(200);
    expect(await mentions.json()).toEqual({ mentions: [] });

    const bad = await worker.fetch(request('/documents/links?type=nope&id=t1'), env, ctx);
    expect(bad.status).toBe(400);
  });

  test('non-GET /documents/links returns 405 with Allow: GET', async () => {
    const response = await worker.fetch(
      request('/documents/links', { method: 'POST', body: '{}' }),
      env,
      ctx,
    );
    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('GET');
  });

  test('routes GET/POST/PATCH /documents/versions and 405s DELETE with Allow: GET, POST, PATCH', async () => {
    const VERSION_ID = '33333333-3333-4333-8333-333333333333';
    // No rows: each handler answers its own 404, proof the request reached it.
    const list = await worker.fetch(request(`/documents/versions?document=${DOC_ID}`), env, ctx);
    expect(list.status).toBe(404);
    expect(await list.json()).toEqual({ error: 'Document not found' });

    const bad = await worker.fetch(request('/documents/versions'), env, ctx);
    expect(bad.status).toBe(400);

    const named = await worker.fetch(
      request('/documents/versions', {
        method: 'POST',
        body: JSON.stringify({ document: DOC_ID, name: 'Kept' }),
      }),
      env,
      ctx,
    );
    expect(named.status).toBe(404);
    expect(await named.json()).toEqual({ error: 'Document not found' });

    const renamed = await worker.fetch(
      request('/documents/versions', {
        method: 'PATCH',
        body: JSON.stringify({ id: VERSION_ID, name: 'Kept' }),
      }),
      env,
      ctx,
    );
    expect(renamed.status).toBe(404);
    expect(await renamed.json()).toEqual({ error: 'Version not found' });

    const deleted = await worker.fetch(
      request('/documents/versions', { method: 'DELETE', body: '{}' }),
      env,
      ctx,
    );
    expect(deleted.status).toBe(405);
    expect(deleted.headers.get('Allow')).toBe('GET, POST, PATCH');

    const nested = await worker.fetch(request('/documents/versions/other'), env, ctx);
    expect(nested.status).toBe(404);
    const deeper = await worker.fetch(request('/documents/versions/restore/x'), env, ctx);
    expect(deeper.status).toBe(404);
  });

  test('routes POST /documents/versions/restore and 405s anything else with Allow: POST', async () => {
    const VERSION_ID = '33333333-3333-4333-8333-333333333333';
    const restored = await worker.fetch(
      request('/documents/versions/restore', {
        method: 'POST',
        body: JSON.stringify({ id: VERSION_ID }),
      }),
      env,
      ctx,
    );
    expect(restored.status).toBe(404);
    expect(await restored.json()).toEqual({ error: 'Version not found' });

    const get = await worker.fetch(request('/documents/versions/restore'), env, ctx);
    expect(get.status).toBe(405);
    expect(get.headers.get('Allow')).toBe('POST');
  });

  test('a nested /documents path returns 404', async () => {
    const response = await worker.fetch(request('/documents/extra'), env, ctx);
    expect(response.status).toBe(404);
  });
});

describe('routing — /task-labels', () => {
  test('GET lists the caller labels', async () => {
    mockQuery.mockResolvedValueOnce([{ id: '1', name: 'home', color: '#64748b', taskCount: 0 }]);

    const response = await worker.fetch(request('/task-labels'), env, ctx);

    expect(response.status).toBe(200);
    expect((await response.json()).labels).toHaveLength(1);
    const listed = mockQuery.mock.calls.find(
      ([strings]) => Array.isArray(strings) && strings.join('').includes('FROM task_labels'),
    );
    expect(listed).toBeDefined();
  });

  test('POST creates a label from a JSON body', async () => {
    mockQuery.mockResolvedValueOnce([{ id: '1', name: 'home', color: '#64748b', taskCount: 0 }]);

    const response = await worker.fetch(
      request('/task-labels', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'home' }),
      }),
      env,
      ctx,
    );

    expect(response.status).toBe(201);
  });

  test('refuses PUT with the allowed methods', async () => {
    const response = await worker.fetch(request('/task-labels', { method: 'PUT' }), env, ctx);
    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('GET, POST, PATCH, DELETE');
  });

  test('has no sub-paths', async () => {
    const response = await worker.fetch(request('/task-labels/abc'), env, ctx);
    expect(response.status).toBe(404);
  });
});

describe('routing — /task-habits', () => {
  test('private list, create, update, completion and delete use the Tasks API', async () => {
    const path = '/task-habits';
    const habit = { id: TASK_ID, name: 'Walk', revision: 1, schedules: [], completions: [] };
    mockQuery.mockResolvedValueOnce([habit]);
    const list = await worker.fetch(request(path), env, ctx);
    expect(await list.json()).toEqual({ habits: [habit] });
    expect(list.headers.get('Cache-Control')).toBe('private, no-store');
    const send = (suffix, method, data) =>
      worker.fetch(
        request(path + suffix, {
          method,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(data),
        }),
        env,
        ctx,
      );
    mockQuery.mockResolvedValueOnce([habit]);
    expect((await send('', 'POST', { name: 'Walk', timeZone: 'UTC', days: [1, 3] })).status).toBe(
      201,
    );
    expect((await send('/' + TASK_ID, 'PATCH', {})).status).toBe(400);
    expect((await send('/' + TASK_ID + '/completion', 'PUT', {})).status).toBe(400);
    expect((await send('/' + TASK_ID, 'DELETE', {})).status).toBe(400);
    expect((await send('/bad', 'DELETE', {})).status).toBe(404);
  });
});

describe('routing — /task-templates', () => {
  const path = '/task-templates';
  const send = (suffix, method, data) =>
    worker.fetch(
      request(path + suffix, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      }),
      env,
      ctx,
    );

  test('lists only summaries and reads an individual template privately', async () => {
    const summary = { id: TASK_ID, revision: 1, name: 'Report', count: 1 };
    mockQuery.mockResolvedValueOnce([summary]);
    const list = await worker.fetch(request(path), env, ctx);
    expect(await list.json()).toEqual({ templates: [summary] });
    expect(list.headers.get('Cache-Control')).toBe('private, no-store');
    expect((await worker.fetch(request(path + '/' + TASK_ID), env, ctx)).status).toBe(404);
    expect((await worker.fetch(request(path + '/unknown'), env, ctx)).status).toBe(404);
  });

  test('creates an outline and distinguishes capture, edit, delete and apply routes', async () => {
    const outline = { name: 'Reporting', steps: [{ content: 'Write' }] };
    const template = { ...outline, id: TASK_ID, revision: 1 };
    mockQuery.mockResolvedValueOnce([template]);
    const response = await send('', 'POST', outline);
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ template });
    expect((await send('/capture', 'POST', { ids: [] })).status).toBe(400);
    expect((await send('/' + TASK_ID, 'PATCH', outline)).status).toBe(400);
    expect((await send('/' + TASK_ID, 'DELETE', {})).status).toBe(400);
    expect((await send('/' + TASK_ID + '/apply', 'POST', {})).status).toBe(400);
    expect(
      (await send('/' + TASK_ID + '/apply', 'POST', { revision: 1, projectId: 'bad' })).status,
    ).toBe(400);
    expect((await send('/' + TASK_ID + '/apply', 'POST', { revision: 1 })).status).toBe(404);
  });
});

describe('routing — /task-filters', () => {
  const filter = {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'Urgent',
    match: 'all',
    rules: [{ field: 'priority', value: 1, negate: false }],
  };

  test('GET reads the caller document, empty when nothing was saved', async () => {
    mockQuery.mockResolvedValueOnce([{ filters: null }]);

    const response = await worker.fetch(request('/task-filters'), env, ctx);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ revision: 0, filters: [] });
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
  });

  test('PUT replaces the document from a JSON body', async () => {
    mockQuery.mockResolvedValueOnce([{ filters: { revision: 1, filters: [filter] } }]);

    const response = await worker.fetch(
      request('/task-filters', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: 0, filters: [filter] }),
      }),
      env,
      ctx,
    );

    expect(response.status).toBe(200);
    expect((await response.json()).revision).toBe(1);
  });

  test('refuses POST with the allowed methods', async () => {
    const response = await worker.fetch(request('/task-filters', { method: 'POST' }), env, ctx);
    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('GET, PUT');
  });

  test('has no sub-paths', async () => {
    const response = await worker.fetch(request('/task-filters/abc'), env, ctx);
    expect(response.status).toBe(404);
  });
});

describe('routing — /task-dependencies', () => {
  const taskId = '11111111-1111-4111-8111-111111111111';
  const blockerId = '22222222-2222-4222-8222-222222222222';
  const send = (method, body) =>
    worker.fetch(
      request('/task-dependencies', {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
      env,
      ctx,
    );

  test('GET lists what a task waits on and what waits on it', async () => {
    mockQuery
      .mockResolvedValueOnce([{ id: taskId }])
      .mockResolvedValueOnce([{ id: blockerId, content: 'Sign the lease' }])
      .mockResolvedValueOnce([]);

    const response = await worker.fetch(request(`/task-dependencies?task=${taskId}`), env, ctx);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      blockedBy: [{ id: blockerId, content: 'Sign the lease' }],
      blocking: [],
    });
  });

  test('GET refuses a task id that is not one', async () => {
    const response = await worker.fetch(request('/task-dependencies?task=nope'), env, ctx);
    expect(response.status).toBe(400);
  });

  test('POST refuses a task waiting on itself before reading anything', async () => {
    const response = await send('POST', { taskId, blockerId: taskId });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/itself/);
  });

  test('DELETE removes a link', async () => {
    mockQuery.mockResolvedValueOnce([]);
    const response = await send('DELETE', { taskId, blockerId });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  test('refuses PUT with the allowed methods', async () => {
    const response = await send('PUT', {});
    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('GET, POST, DELETE');
  });

  test('has no sub-paths', async () => {
    const response = await worker.fetch(request('/task-dependencies/abc'), env, ctx);
    expect(response.status).toBe(404);
  });
});

describe('routing — unknown paths', () => {
  test('a completely unknown top-level path returns 404', async () => {
    const response = await worker.fetch(request('/unknown'), env, ctx);
    expect(response.status).toBe(404);
  });

  test('an unknown /tasks sub-path returns 404', async () => {
    const response = await worker.fetch(request('/tasks/unknown'), env, ctx);
    expect(response.status).toBe(404);
  });
});

describe('cleanup and error reporting', () => {
  test('closes the sql connection on a successful request', async () => {
    await worker.fetch(request('/tasks/interests'), env, ctx);
    expect(sqlEnd).toHaveBeenCalledOnce();
  });

  test('closes the sql connection and reports a 500 when a handler throws', async () => {
    mockQuery.mockRejectedValueOnce(new Error('connection reset'));
    const response = await worker.fetch(request('/tasks/interests'), env, ctx);
    expect(response.status).toBe(500);
    expect(captureHandledException).toHaveBeenCalledOnce();
    expect(sqlEnd).toHaveBeenCalledOnce();
  });

  test('retries a GET once on a fresh client when the connection drops', async () => {
    mockQuery.mockRejectedValueOnce(
      Object.assign(new Error('Network connection lost'), { code: 'CONNECTION_CLOSED' }),
    );
    const response = await worker.fetch(request('/tasks/interests'), env, ctx);
    expect(response.status).toBe(200);
    expect(verifyAccessToken).toHaveBeenCalledTimes(2);
    expect(sqlEnd).toHaveBeenCalledTimes(2);
    expect(captureHandledException).not.toHaveBeenCalled();
  });

  test('does not retry a write when the connection drops', async () => {
    mockQuery.mockRejectedValueOnce(
      Object.assign(new Error('Network connection lost'), { code: 'CONNECTION_CLOSED' }),
    );
    const response = await worker.fetch(
      request('/tasks/interests', { method: 'PUT', body: JSON.stringify({ interests: ['Vue'] }) }),
      env,
      ctx,
    );
    expect(response.status).toBe(500);
    expect(verifyAccessToken).toHaveBeenCalledOnce();
    expect(mockQuery).toHaveBeenCalledOnce();
  });
});

describe('POST /task-items/reorder', () => {
  const ID = '11111111-1111-4111-8111-111111111111';

  test('dispatches to the reorder handler', async () => {
    // The handler reads the rows' positions, then writes them back.
    mockQuery
      .mockResolvedValueOnce([{ id: ID, position: 1 }])
      .mockResolvedValueOnce([{ id: ID, position: 1 }]);
    const response = await worker.fetch(
      request('/task-items/reorder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: [ID] }),
      }),
      env,
      ctx,
    );
    expect(response.status).toBe(200);
    expect((await response.json()).items).toEqual([{ id: ID, position: 1 }]);
  });

  test('refuses other methods', async () => {
    const response = await worker.fetch(request('/task-items/reorder'), env, ctx);
    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('POST');
  });
});

describe('POST /task-items/interpret', () => {
  test('dispatches to the natural-language task interpreter', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              output_text: JSON.stringify({
                content: 'Call plumber',
                description: '',
                dueDate: '2026-09-11',
                dueTime: '15:00',
                recurrence: '',
              }),
            }),
            { headers: { 'Content-Type': 'application/json' } },
          ),
      ),
    );

    const response = await worker.fetch(
      request('/task-items/interpret', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Call plumber Friday 3pm p1 @home', timeZone: 'UTC' }),
      }),
      { ...env, OPENAI_API_KEY: 'test-key' },
      ctx,
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      draft: { content: 'Call plumber', priority: 1, labels: ['home'] },
    });
  });

  test('refuses other methods', async () => {
    const response = await worker.fetch(request('/task-items/interpret'), env, ctx);
    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('POST');
  });
});

describe('routing — /task-comments', () => {
  const COMMENT_ID = '44444444-4444-4444-8444-444444444444';

  test('GET /task-comments lists a thread', async () => {
    const response = await worker.fetch(request(`/task-comments?task=${TASK_ID}`), env, ctx);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ comments: [], nextCursor: null });
  });

  test('POST /task-comments stores a multipart entry through the bucket', async () => {
    // The ownership read, the owner lock, then the insert.
    mockQuery
      .mockResolvedValueOnce([{ id: TASK_ID }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: COMMENT_ID, body: 'hi' }]);
    const form = new FormData();
    form.set('task', TASK_ID);
    form.set('body', 'hi');
    form.set('file', new File(['hi'], 'a.txt', { type: 'text/plain' }));
    const response = await worker.fetch(
      request('/task-comments', { method: 'POST', body: form }),
      env,
      ctx,
    );
    expect(response.status).toBe(201);
    expect(env.FILES.put).toHaveBeenCalled();
  });

  test('PATCH /task-comments/:id edits the text', async () => {
    mockQuery
      .mockResolvedValueOnce([{ body: 'old', object_key: null }])
      .mockResolvedValueOnce([{ id: COMMENT_ID, body: 'new' }]);
    const response = await worker.fetch(
      request(`/task-comments/${COMMENT_ID}`, {
        method: 'PATCH',
        body: JSON.stringify({ body: 'new' }),
      }),
      env,
      ctx,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ comment: { id: COMMENT_ID, body: 'new' } });
  });

  test('DELETE /task-comments/:id removes the row and object', async () => {
    mockQuery.mockResolvedValueOnce([{ object_key: 'k' }]);
    const response = await worker.fetch(
      request(`/task-comments/${COMMENT_ID}`, { method: 'DELETE' }),
      env,
      ctx,
    );
    expect(response.status).toBe(204);
    expect(env.FILES.delete).toHaveBeenCalledWith('k');
  });

  test('GET /task-comments/:id/attachment streams the object with CORS headers', async () => {
    mockQuery.mockResolvedValueOnce([
      { file_name: 'a.txt', mime_type: 'text/plain', object_key: 'k' },
    ]);
    env.FILES.get.mockResolvedValue({ body: new Blob(['hi']).stream(), size: 2, httpMetadata: {} });
    const response = await worker.fetch(
      request(`/task-comments/${COMMENT_ID}/attachment`),
      env,
      ctx,
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('hi');
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe(PRODUCTION);
  });

  test('rejects malformed ids, unknown sub-paths and wrong methods', async () => {
    expect((await worker.fetch(request('/task-comments/nope'), env, ctx)).status).toBe(404);
    expect(
      (await worker.fetch(request(`/task-comments/${COMMENT_ID}/other`), env, ctx)).status,
    ).toBe(404);
    const put = await worker.fetch(request('/task-comments', { method: 'PUT' }), env, ctx);
    expect(put.status).toBe(405);
    expect(put.headers.get('Allow')).toBe('GET, POST');
    const get = await worker.fetch(request(`/task-comments/${COMMENT_ID}`), env, ctx);
    expect(get.status).toBe(405);
    expect(get.headers.get('Allow')).toBe('PATCH, DELETE');
    const post = await worker.fetch(
      request(`/task-comments/${COMMENT_ID}/attachment`, { method: 'POST' }),
      env,
      ctx,
    );
    expect(post.status).toBe(405);
  });
});

describe('routing — /files', () => {
  const FILE_ID = '33333333-3333-4333-8333-333333333333';

  test('GET /files dispatches to listFiles', async () => {
    const response = await worker.fetch(request('/files?folder=root'), env, ctx);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ files: [], truncated: false });
  });

  test('POST /files uploads through the bucket', async () => {
    mockQuery.mockResolvedValueOnce([{ id: FILE_ID, name: 'a.txt' }]);
    const form = new FormData();
    form.set('file', new File(['hi'], 'a.txt', { type: 'text/plain' }));
    const response = await worker.fetch(
      request('/files', { method: 'POST', body: form }),
      env,
      ctx,
    );
    expect(response.status).toBe(201);
    expect(env.FILES.put).toHaveBeenCalled();
  });

  test('GET /files/:id/content streams the object with CORS headers', async () => {
    mockQuery.mockResolvedValueOnce([{ name: 'a.txt', mime_type: 'text/plain', object_key: 'k' }]);
    env.FILES.get.mockResolvedValue({ body: new Blob(['hi']).stream(), size: 2, httpMetadata: {} });
    const response = await worker.fetch(request(`/files/${FILE_ID}/content`), env, ctx);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('hi');
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe(PRODUCTION);
  });

  test('PATCH /files/:id renames', async () => {
    // The dynamic `sql(updates)` SET helper goes through the stub too, ahead
    // of the UPDATE itself.
    mockQuery.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: FILE_ID, name: 'b.txt' }]);
    const response = await worker.fetch(
      request(`/files/${FILE_ID}`, { method: 'PATCH', body: JSON.stringify({ name: 'b.txt' }) }),
      env,
      ctx,
    );
    expect(response.status).toBe(200);
  });

  test('DELETE /files/:id moves the file into recycle_bin and keeps R2 bytes intact', async () => {
    mockQuery.mockResolvedValueOnce([{ object_key: 'k' }]);
    const response = await worker.fetch(
      request(`/files/${FILE_ID}`, { method: 'DELETE' }),
      env,
      ctx,
    );
    expect(response.status).toBe(204);
    expect(env.FILES.delete).not.toHaveBeenCalled();
  });

  test('rejects malformed ids and unknown sub-paths', async () => {
    expect((await worker.fetch(request('/files/nope'), env, ctx)).status).toBe(404);
    expect((await worker.fetch(request(`/files/${FILE_ID}/other`), env, ctx)).status).toBe(404);
  });

  test('PUT /files returns 405', async () => {
    const response = await worker.fetch(request('/files', { method: 'PUT' }), env, ctx);
    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('GET, POST');
  });
});

describe('createSearchSyncQueue', () => {
  test('runs one job per key, together rather than one after another', async () => {
    const queue = createSearchSyncQueue();
    /** @type {Array<() => void>} */
    const release = [];
    const started = /** @type {string[]} */ ([]);
    const job = (/** @type {string} */ name) => () =>
      new Promise((resolve) => {
        started.push(name);
        release.push(() => resolve(undefined));
      });

    queue.defer(job('a'), 'task:a');
    queue.defer(job('a again'), 'task:a');
    queue.defer(job('b'), 'task:b');
    queue.defer(job('unkeyed'));
    expect(queue.size()).toBe(3);

    const running = queue.run(/** @type {any} */ ({}));
    await Promise.resolve();
    // All started before any finished.
    expect(started).toEqual(['a', 'b', 'unkeyed']);
    for (const done of release) done();
    await running;
  });

  test('settles every job before rejecting with a failure', async () => {
    const queue = createSearchSyncQueue();
    const after = vi.fn(async () => undefined);
    queue.defer(async () => {
      throw new Error('boom');
    }, 'task:a');
    queue.defer(after, 'task:b');

    await expect(queue.run(/** @type {any} */ ({}))).rejects.toThrow('boom');
    expect(after).toHaveBeenCalledOnce();
  });
});

describe('routing — task activity and progress', () => {
  test('serves the authenticated activity timeline', async () => {
    const response = await worker.fetch(request('/task-activity'), env, ctx);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ activities: [], nextCursor: null });
  });
  test('validates goals and time zones through their handlers', async () => {
    const goals = await worker.fetch(
      request('/task-goals', { method: 'PUT', body: JSON.stringify({ daily: -1, weekly: 1 }) }),
      env,
      ctx,
    );
    expect(goals.status).toBe(400);
    const progress = await worker.fetch(request('/task-progress?timeZone=bad'), env, ctx);
    expect(progress.status).toBe(400);
  });
  test('rejects writes to history and extra path segments', async () => {
    expect(
      (await worker.fetch(request('/task-activity', { method: 'POST' }), env, ctx)).status,
    ).toBe(405);
    expect((await worker.fetch(request('/task-progress/extra'), env, ctx)).status).toBe(404);
    expect((await worker.fetch(request('/task-goals'), env, ctx)).status).toBe(405);
  });
});
