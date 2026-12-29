import { beforeEach, describe, expect, test, vi } from 'vitest';

// Routing/CORS/auth/quota wiring is what this file tests — the business logic
// (compose.js/summarize.js) has its own unit tests, so OpenAI and the
// database are stubbed here.
const mockQuery = vi.fn(
  /** @param {any[]} _args */ (..._args) => Promise.resolve(/** @type {any[]} */ ([])),
);
const sqlEnd = vi.fn(async () => undefined);
vi.mock('postgres', () => ({
  default: () => {
    /** @type {any} */
    const sql = (/** @type {any[]} */ ...args) => mockQuery(...args);
    sql.begin = async (/** @type {(sql: any) => unknown} */ callback) => callback(sql);
    sql.end = sqlEnd;
    return sql;
  },
}));

const verifyAccessToken = vi.fn();
vi.mock('../../../shared/auth-jwt.js', () => ({
  verifyAccessToken: (...args) => verifyAccessToken(...args),
  authFailureResponse: () => Response.json({ error: 'Unauthorized' }, { status: 401 }),
}));

const allowRequest = vi.fn();
vi.mock('../../../shared/rate-limit.js', () => ({
  allowRequest: (...args) => allowRequest(...args),
}));

const captureHandledException = vi.fn();
vi.mock('../src/sentry.js', () => ({
  createSentryOptions: () => ({ enabled: false }),
  captureHandledException: (...args) => captureHandledException(...args),
}));

const worker = (await import('../src/worker.js')).default;

const PRODUCTION = 'https://mail.infinitywave.online';
const env = /** @type {any} */ ({
  HYPERDRIVE: { connectionString: 'postgres://stub' },
  AUTH0_DOMAIN: 'tenant.example.auth0.com',
  AUTH0_AUDIENCE: 'https://cookie-web/api',
  ALLOWED_ORIGIN: PRODUCTION,
  OPENAI_API_KEY: 'test-key',
});
const ctx = /** @type {any} */ ({ waitUntil: (promise) => promise });

/** @param {string} path @param {RequestInit} [init] */
function request(path, init = {}) {
  return new Request(`https://cookie-web-ai.example${path}`, {
    method: 'POST',
    ...init,
    headers: { Origin: PRODUCTION, Authorization: 'Bearer token', ...init.headers },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  verifyAccessToken.mockResolvedValue({ userId: 'user-1' });
  allowRequest.mockResolvedValue(true);
  mockQuery.mockReset().mockResolvedValue([]);
});

describe('CORS preflight', () => {
  test('answers OPTIONS from an allowed origin without touching auth or the database', async () => {
    const response = await worker.fetch(
      new Request('https://cookie-web-ai.example/compose', {
        method: 'OPTIONS',
        headers: { Origin: PRODUCTION },
      }),
      env,
      ctx,
    );
    expect(response.status).toBe(204);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe(PRODUCTION);
    expect(verifyAccessToken).not.toHaveBeenCalled();
  });
});

describe('auth and configuration', () => {
  test('rejects a request that fails verification, without claiming quota', async () => {
    verifyAccessToken.mockRejectedValue(new Error('invalid token'));
    const response = await worker.fetch(request('/compose', { body: '{}' }), env, ctx);
    expect(response.status).toBe(401);
    expect(allowRequest).not.toHaveBeenCalled();
  });

  test.each([
    ['/command-plan', 'AI command bar is not configured'],
    ['/compose', 'AI compose is not configured'],
    ['/summarize', 'AI summarization is not configured'],
    ['/document', 'AI documents are not configured'],
    ['/document-chat', 'Document AI chat is not configured'],
    ['/rule-draft', 'AI rule generation is not configured'],
    ['/rule-preview', 'AI rule preview is not configured'],
    ['/compose-suggest', 'Writing suggestions are not configured'],
    ['/reply-coverage', 'Reply coverage is not configured'],
    ['/meeting-follow-through', 'Meeting follow-through is not configured'],
  ])('%s answers 503 with its own wording when no OpenAI key is set', async (path, error) => {
    const response = await worker.fetch(
      request(path, { body: '{}' }),
      { ...env, OPENAI_API_KEY: undefined },
      ctx,
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error });
  });
});

describe('rate limiting', () => {
  test('claims the shared ai scope before dispatching', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      Response.json({ output_text: JSON.stringify({ subject: 'Draft', text: 'Hello' }) }),
    );
    const response = await worker.fetch(
      request('/compose', { body: JSON.stringify({ instruction: 'x' }) }),
      env,
      ctx,
    );
    expect(response.status).toBe(200);
    expect(allowRequest).toHaveBeenCalledWith(expect.anything(), 'user-1', 'ai', {
      limit: 10,
      windowMs: 60_000,
    });
  });

  const MESSAGE_ID = '11111111-1111-4111-8111-111111111111';
  const THREAD_ROW = {
    id: MESSAGE_ID,
    thread_id: '22222222-2222-4222-8222-222222222222',
    from_name: 'Sam',
    from_address: 'sam@example.com',
    recipients: { to: [] },
    subject: 'Hi',
    body_text: 'Hello',
    sent_at: '2026-08-01T00:00:00Z',
    is_sent: false,
  };

  test.each([
    ['/compose', { instruction: 'x' }, 'Too many compose requests, slow down'],
    ['/summarize', { id: MESSAGE_ID }, 'Too many summary requests, slow down'],
    ['/document', { instruction: 'x' }, 'Too many document requests, slow down'],
    ['/rule-draft', { instruction: 'x' }, 'Too many rule generation requests, slow down'],
    ['/document-chat', { instruction: 'x' }, 'Too many document AI requests, slow down'],
    ['/compose-suggest', { text: 'Thanks for' }, 'Too many writing suggestions, slow down'],
  ])(
    '%s answers 429 with its own wording when the quota is exhausted',
    async (path, body, error) => {
      allowRequest.mockResolvedValue(false);
      mockQuery.mockResolvedValue([THREAD_ROW]);
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      const response = await worker.fetch(request(path, { body: JSON.stringify(body) }), env, ctx);
      expect(response.status).toBe(429);
      expect(await response.json()).toEqual({ error });
      expect(fetchSpy).not.toHaveBeenCalled();
      fetchSpy.mockRestore();
    },
  );

  test('answers 503 when quota enforcement itself fails', async () => {
    allowRequest.mockRejectedValue(new Error('connection reset'));
    mockQuery.mockResolvedValue([THREAD_ROW]);
    const response = await worker.fetch(
      request('/summarize', { body: JSON.stringify({ id: MESSAGE_ID }) }),
      env,
      ctx,
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'AI summarization is temporarily unavailable' });
  });

  test.each([
    '/compose',
    '/summarize',
    '/document',
    '/rule-draft',
    '/document-chat',
    '/compose-suggest',
  ])('%s does not spend quota on a request that fails validation', async (path) => {
    const response = await worker.fetch(request(path, { body: '{}' }), env, ctx);
    expect(response.status).toBe(400);
    expect(allowRequest).not.toHaveBeenCalled();
  });

  test('writing suggestions claim a scope of their own, not the shared ai one', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      Response.json({ output_text: JSON.stringify({ completion: ' your email.' }) }),
    );
    const response = await worker.fetch(
      request('/compose-suggest', { body: JSON.stringify({ text: 'Thanks for' }) }),
      env,
      ctx,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ suggestion: ' your email.' });
    expect(allowRequest).toHaveBeenCalledWith(expect.anything(), 'user-1', 'compose-suggest', {
      limit: 30,
      windowMs: 60_000,
    });
  });

  test('uses SUGGEST_RATE_LIMITER and COVERAGE_RATE_LIMITER bindings without hitting Postgres quota', async () => {
    const suggestLimit = vi.fn(async () => ({ success: true }));
    const coverageLimit = vi.fn(async () => ({ success: false }));
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      Response.json({ output_text: JSON.stringify({ completion: ' sounds good.' }) }),
    );
    const boundEnv = {
      ...env,
      SUGGEST_RATE_LIMITER: { limit: suggestLimit },
      COVERAGE_RATE_LIMITER: { limit: coverageLimit },
    };

    const ok = await worker.fetch(
      request('/compose-suggest', { body: JSON.stringify({ text: 'Yes,' }) }),
      boundEnv,
      ctx,
    );
    expect(ok.status).toBe(200);
    expect(suggestLimit).toHaveBeenCalledWith({ key: 'user-1' });
    expect(allowRequest).not.toHaveBeenCalled();

    mockQuery.mockResolvedValueOnce([{ ...THREAD_ROW, body_text: 'Can you confirm Tuesday?' }]);
    const limited = await worker.fetch(
      request('/reply-coverage', {
        body: JSON.stringify({ replyToMessageId: MESSAGE_ID, text: 'See you then.' }),
      }),
      boundEnv,
      ctx,
    );
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: 'Too many reply checks, slow down' });
    expect(coverageLimit).toHaveBeenCalledWith({ key: 'user-1' });
    expect(allowRequest).not.toHaveBeenCalled();
  });

  test('does not spend quota on an oversized body', async () => {
    const response = await worker.fetch(
      request('/compose', { body: JSON.stringify({ instruction: 'x'.repeat(100_000) }) }),
      env,
      ctx,
    );
    expect(response.status).toBe(413);
    expect(allowRequest).not.toHaveBeenCalled();
  });
});

describe('routing', () => {
  test('POST /rule-preview validates before AI quota', async () => {
    const response = await worker.fetch(request('/rule-preview', { body: '{}' }), env, ctx);
    expect(response.status).toBe(400);
    expect(allowRequest).not.toHaveBeenCalled();
  });

  test('POST /rule-draft uses authentication and handler validation before quota', async () => {
    const response = await worker.fetch(request('/rule-draft', { body: '{}' }), env, ctx);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'instruction is required (max 1000 chars)' });
    expect(verifyAccessToken).toHaveBeenCalledOnce();
    expect(allowRequest).not.toHaveBeenCalled();
  });

  test('rejects unauthenticated rule generation before quota or data access', async () => {
    verifyAccessToken.mockRejectedValue(new Error('invalid token'));
    const response = await worker.fetch(request('/rule-draft', { body: '{}' }), env, ctx);
    expect(response.status).toBe(401);
    expect(allowRequest).not.toHaveBeenCalled();
    expect(mockQuery).not.toHaveBeenCalled();
  });

  test('POST /compose dispatches to the compose handler (reaches its validation)', async () => {
    const response = await worker.fetch(request('/compose', { body: '{}' }), env, ctx);
    // No instruction: proof the request reached handleCompose, not a 404/405.
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'instruction is required (max 1000 chars)',
    });
  });

  test('POST /summarize dispatches to the summarize handler (reaches its validation)', async () => {
    const response = await worker.fetch(request('/summarize', { body: '{}' }), env, ctx);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'A valid message id is required' });
  });

  test('POST /document dispatches to the document handler (reaches its validation)', async () => {
    const response = await worker.fetch(request('/document', { body: '{}' }), env, ctx);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'instruction is required (max 1000 chars)',
    });
  });

  test('an unknown path returns 404', async () => {
    const response = await worker.fetch(request('/unknown', { body: '{}' }), env, ctx);
    expect(response.status).toBe(404);
  });

  test('a non-POST method returns 405 with an Allow header', async () => {
    const response = await worker.fetch(request('/compose', { method: 'GET' }), env, ctx);
    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('POST');
  });

  test('invalid JSON returns 400 without claiming quota', async () => {
    const response = await worker.fetch(request('/compose', { body: '{not json' }), env, ctx);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid JSON body' });
    expect(allowRequest).not.toHaveBeenCalled();
  });
});

describe('cleanup', () => {
  test('closes the sql connection on a successful request', async () => {
    await worker.fetch(request('/compose', { body: '{}' }), env, ctx);
    expect(sqlEnd).toHaveBeenCalledOnce();
  });
});

test('document chat is authenticated, rate-limited and accepts drafts above 64 KiB', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
    Response.json({
      status: 'completed',
      output_text: JSON.stringify({ reply: 'Answer', proposal: null }),
    }),
  );
  mockQuery.mockResolvedValueOnce([{ id: '11111111-1111-4111-8111-111111111111' }]);
  const response = await worker.fetch(
    request('/document-chat', {
      body: JSON.stringify({
        instruction: 'Review',
        document: {
          id: '11111111-1111-4111-8111-111111111111',
          title: 'Long draft',
          blocks: [{ type: 'paragraph', data: { text: 'x'.repeat(70000) } }],
        },
      }),
    }),
    env,
    ctx,
  );
  expect(response.status).toBe(200);
  expect(verifyAccessToken).toHaveBeenCalled();
  expect(allowRequest).toHaveBeenCalledWith(expect.anything(), 'user-1', 'document-chat', {
    limit: 4,
    windowMs: 60_000,
  });
  expect(response.headers.get('Access-Control-Allow-Origin')).toBe(PRODUCTION);
});
