import { beforeEach, describe, expect, test, vi } from 'vitest';

// Routing/CORS/auth/quota wiring is what this file tests — including the
// quota-ordering guarantee Cookie-Web pinned in ai-quota-validation.test.js:
// invalid /ask input must never spend AI quota. GET /search never claims AI
// quota at all: Meilisearch embeds/ranks server-side.
const mockQuery = vi.fn(
  /** @param {any[]} _args */ (..._args) => Promise.resolve(/** @type {any[]} */ ([])),
);
const sqlEnd = vi.fn(async () => undefined);
vi.mock('postgres', () => ({
  default: () => {
    /** @type {any} */
    const sql = (/** @type {any[]} */ ...args) => mockQuery(...args);
    sql.json = (value) => ({ value });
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

// GET /search and POST /ask retrieve through Meilisearch; only
// hybridSearch is faked here (MESSAGES_INDEX/meiliMessageFilter stay real —
// they're pure and have their own unit tests), so routing/CORS/auth/quota
// wiring can be tested without a real Meilisearch instance.
const hybridSearch = vi.fn();
vi.mock('../../../shared/meili.js', async (importOriginal) => {
  const actual = /** @type {any} */ (await importOriginal());
  return { ...actual, hybridSearch: (...args) => hybridSearch(...args) };
});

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
  return new Request(`https://cookie-web-search.example${path}`, {
    ...init,
    headers: { Origin: PRODUCTION, Authorization: 'Bearer token', ...init.headers },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  verifyAccessToken.mockResolvedValue({ userId: 'user-1' });
  allowRequest.mockResolvedValue(true);
  mockQuery.mockReset().mockResolvedValue([]);
  hybridSearch.mockReset().mockResolvedValue([]);
  // /ask answers from OpenAI's chat completions API over the retrieved rows.
  // Retrieval itself spends no OpenAI call — Meilisearch's own embedder
  // handles the semantic leg.
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      json: async () => ({ choices: [{ message: { content: 'An answer.' } }] }),
    })),
  );
});

describe('CORS preflight', () => {
  test('answers OPTIONS from an allowed origin without touching auth or the database', async () => {
    const response = await worker.fetch(
      new Request('https://cookie-web-search.example/search', {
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

describe('GET /search', () => {
  test('rejects a missing q without touching quota or the database', async () => {
    const response = await worker.fetch(request('/search'), env, ctx);
    expect(response.status).toBe(400);
    expect(allowRequest).not.toHaveBeenCalled();
    expect(mockQuery).not.toHaveBeenCalled();
  });

  test('a query with nothing to search for returns [] without spending quota', async () => {
    const response = await worker.fetch(request('/search?q=AND'), env, ctx);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ emails: [] });
    expect(allowRequest).not.toHaveBeenCalled();
    expect(mockQuery).not.toHaveBeenCalled();
  });

  test('an operator with no value is a query error, not an empty search', async () => {
    const response = await worker.fetch(request('/search?q=from:%22%22'), env, ctx);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'from: needs a value.', code: 'invalid_query' });
    expect(hybridSearch).not.toHaveBeenCalled();
  });

  // Meilisearch is the default engine and embeds/ranks server-side, so a
  // plain GET /search never touches this worker's AI quota or Postgres
  // retrieval legs — only the hydration query for the ids it returns.
  test('searches Meilisearch by default without claiming AI quota', async () => {
    hybridSearch.mockResolvedValue([{ id: 'm1' }]);
    const response = await worker.fetch(request('/search?q=invoice'), env, ctx);
    expect(response.status).toBe(200);
    expect(hybridSearch).toHaveBeenCalledTimes(1);
    expect(allowRequest).not.toHaveBeenCalled();
    expect(mockQuery).toHaveBeenCalled(); // hydration by id
  });

  test('answers 503 when Meilisearch fails, and reports it to Sentry', async () => {
    hybridSearch.mockRejectedValue(new Error('meili down'));
    const response = await worker.fetch(request('/search?q=invoice'), env, ctx);
    expect(response.status).toBe(503);
    expect(mockQuery).not.toHaveBeenCalled();
    expect(captureHandledException).toHaveBeenCalledExactlyOnceWith(
      'meili_search_rejected',
      expect.any(Error),
      env,
      { scope: 'mail', mode: 'hybrid' },
    );
  });

  test('a POST to /search returns 405', async () => {
    const response = await worker.fetch(request('/search?q=x', { method: 'POST' }), env, ctx);
    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('GET');
  });
});

describe('/saved-views', () => {
  test('rejects an unverified token before reading saved views', async () => {
    verifyAccessToken.mockRejectedValue(new Error('unverified'));
    const response = await worker.fetch(request('/saved-views'), env, ctx);
    expect(response.status).toBe(401);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  test('GET reads only the verified owner and sends private no-store', async () => {
    verifyAccessToken.mockResolvedValue({ userId: 'account-b' });
    mockQuery.mockResolvedValue([{ views: { revision: 3, views: [] } }]);

    const response = await worker.fetch(request('/saved-views'), env, ctx);
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await response.json()).toEqual({ revision: 3, views: [] });
    expect(mockQuery.mock.calls[0][1]).toBe('account-b');
  });

  test('PUT validates before querying and conditionally saves the verified owner', async () => {
    const invalid = await worker.fetch(
      request('/saved-views', {
        method: 'PUT',
        body: JSON.stringify({ revision: 0, views: [{ query: 'is:starred' }] }),
      }),
      env,
      ctx,
    );
    expect(invalid.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();

    const view = {
      id: '11111111-1111-4111-8111-111111111111',
      name: 'Invoices',
      query: 'invoice',
      folder: 'all',
    };
    mockQuery.mockResolvedValue([{ views: { revision: 1, views: [view] } }]);
    const response = await worker.fetch(
      request('/saved-views', {
        method: 'PUT',
        body: JSON.stringify({ revision: 0, views: [view] }),
      }),
      env,
      ctx,
    );
    expect(response.status).toBe(200);
    expect(mockQuery.mock.calls[0][2]).toBe('user-1');
    expect(mockQuery.mock.calls[0][3]).toBe('0');
  });
});

describe('GET /timeline', () => {
  const WINDOW = '/timeline?from=2026-12-21&to=2026-12-28&timeZone=Europe/London';

  test('rejects an unverified token before reading anything', async () => {
    verifyAccessToken.mockRejectedValue(new Error('unverified'));
    const response = await worker.fetch(request(WINDOW), env, ctx);
    expect(response.status).toBe(401);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  test("returns the owner's activity, private and uncached", async () => {
    verifyAccessToken.mockResolvedValue({ userId: 'account-b' });
    const response = await worker.fetch(request(`${WINDOW}&types=document_created`), env, ctx);
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await response.json()).toEqual({ items: [], truncated: false });
    expect(mockQuery).toHaveBeenCalledOnce();
    expect(mockQuery.mock.calls[0]).toContain('account-b');
  });

  test('explains a query it cannot read', async () => {
    const response = await worker.fetch(
      request('/timeline?from=2026-12-21&to=2026-12-21&timeZone=UTC'),
      env,
      ctx,
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Choose a window of 1 to 31 days.' });
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

describe('POST /ask', () => {
  test('rejects malformed JSON without touching quota', async () => {
    const response = await worker.fetch(request('/ask', { method: 'POST', body: '{' }), env, ctx);
    expect(response.status).toBe(400);
    expect(allowRequest).not.toHaveBeenCalled();
  });

  test('rejects a blank question without touching quota or the database', async () => {
    const response = await worker.fetch(
      request('/ask', { method: 'POST', body: JSON.stringify({ question: '   ' }) }),
      env,
      ctx,
    );
    expect(response.status).toBe(400);
    expect(allowRequest).not.toHaveBeenCalled();
    expect(mockQuery).not.toHaveBeenCalled();
  });

  test('answers 503 with its own wording when no OpenAI key is set', async () => {
    const response = await worker.fetch(
      request('/ask', { method: 'POST', body: JSON.stringify({ question: 'hi' }) }),
      { ...env, OPENAI_API_KEY: undefined },
      ctx,
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Assistant is not configured' });
  });

  test('answers 429 with its own wording when the quota is exhausted', async () => {
    allowRequest.mockResolvedValue(false);
    const response = await worker.fetch(
      request('/ask', { method: 'POST', body: JSON.stringify({ question: 'hi' }) }),
      env,
      ctx,
    );
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: 'Too many questions, slow down' });
  });

  test('answers from a matching attachment when the message body has no matching words', async () => {
    mockQuery
      .mockResolvedValueOnce([
        {
          id: 'file',
          message_id: 'm',
          name: 'Trip.pdf',
          page_number: 3,
          snippet: 'Orchard delivery 4729',
        },
      ])
      .mockResolvedValueOnce([{ id: 'm', subject: 'Trip', from_name: 'Ada' }]);
    const response = await worker.fetch(
      request('/ask', { method: 'POST', body: JSON.stringify({ question: 'Orchard delivery?' }) }),
      env,
      ctx,
    );
    expect(await response.json()).toMatchObject({ sources: [{ id: 'm' }] });
    expect(vi.mocked(fetch).mock.calls[0][1]?.body).toContain('Orchard delivery 4729');
  });

  test('returns the no-results answer when retrieval finds nothing', async () => {
    const response = await worker.fetch(
      request('/ask', { method: 'POST', body: JSON.stringify({ question: 'anything new?' }) }),
      env,
      ctx,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      answer: "I couldn't find any emails related to that. Try rephrasing your question.",
      sources: [],
    });
    expect(hybridSearch).toHaveBeenCalledTimes(1);
  });

  test('retrieves via Meilisearch and answers from the hydrated rows', async () => {
    hybridSearch.mockResolvedValue([{ id: 'm1' }]);
    mockQuery.mockResolvedValueOnce([]).mockResolvedValueOnce([
      {
        id: 'm1',
        from_name: 'Bob',
        from_address: 'bob@example.com',
        subject: 'Roof',
        sent_at: 1,
      },
    ]);
    const response = await worker.fetch(
      request('/ask', {
        method: 'POST',
        body: JSON.stringify({ question: 'what about the roof?' }),
      }),
      env,
      ctx,
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.sources).toEqual([{ id: 'm1', subject: 'Roof', from_name: 'Bob' }]);
  });

  // Meilisearch is required for retrieval: a failure is an error, not a
  // silently smaller (or empty) set of sources.
  test('answers 503 when Meilisearch retrieval fails, and reports it to Sentry', async () => {
    hybridSearch.mockRejectedValue(new Error('meili down'));
    const response = await worker.fetch(
      request('/ask', { method: 'POST', body: JSON.stringify({ question: 'anything new?' }) }),
      env,
      ctx,
    );
    expect(response.status).toBe(503);
    expect(mockQuery).not.toHaveBeenCalled();
    expect(captureHandledException).toHaveBeenCalledExactlyOnceWith(
      'meili_search_rejected',
      expect.any(Error),
      env,
      { scope: 'ask', mode: 'hybrid' },
    );
  });

  test('a GET to /ask returns 405', async () => {
    const response = await worker.fetch(request('/ask'), env, ctx);
    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('POST');
  });
});

describe('POST /chat', () => {
  test('rejects malformed JSON without touching quota', async () => {
    const response = await worker.fetch(request('/chat', { method: 'POST', body: '{' }), env, ctx);
    expect(response.status).toBe(400);
    expect(allowRequest).not.toHaveBeenCalled();
  });

  test('rejects a conversation without a question, without touching quota', async () => {
    const response = await worker.fetch(
      request('/chat', { method: 'POST', body: JSON.stringify({ messages: [] }) }),
      env,
      ctx,
    );
    expect(response.status).toBe(400);
    expect(allowRequest).not.toHaveBeenCalled();
  });

  test('answers 503 before quota when the chat key is not configured', async () => {
    const response = await worker.fetch(
      request('/chat', {
        method: 'POST',
        body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
      }),
      env,
      ctx,
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Assistant is not configured' });
    expect(allowRequest).not.toHaveBeenCalled();
  });

  test('a GET to /chat returns 405', async () => {
    const response = await worker.fetch(request('/chat'), env, ctx);
    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('POST');
  });
});

describe('routing and cleanup', () => {
  test('an unknown path returns 404', async () => {
    const response = await worker.fetch(request('/unknown'), env, ctx);
    expect(response.status).toBe(404);
  });

  test('closes the sql connection on a successful request', async () => {
    await worker.fetch(request('/search?q=tag:Personal'), env, ctx);
    expect(sqlEnd).toHaveBeenCalledOnce();
  });
});

// The socket to Hyperdrive drops under a query now and then; reads get one
// more go on a fresh connection, writes do not.
describe('a dropped connection', () => {
  const dropped = () => new Error('Network connection lost.');

  test('retries a read once on a fresh connection, and nobody hears of it', async () => {
    mockQuery
      .mockRejectedValueOnce(dropped())
      .mockResolvedValueOnce([{ views: { revision: 1, views: [] } }]);
    const response = await worker.fetch(request('/saved-views'), env, ctx);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ revision: 1, views: [] });
    expect(captureHandledException).not.toHaveBeenCalled();
    // The dead connection and the fresh one are both closed.
    expect(sqlEnd).toHaveBeenCalledTimes(2);
  });

  test('does not retry a write', async () => {
    mockQuery.mockRejectedValueOnce(dropped()).mockResolvedValue([]);
    const response = await worker.fetch(
      request('/saved-views', {
        method: 'PUT',
        body: JSON.stringify({ revision: 0, views: [] }),
      }),
      env,
      ctx,
    );
    expect(response.status).toBe(500);
    expect(mockQuery).toHaveBeenCalledOnce();
    expect(captureHandledException).toHaveBeenCalledOnce();
  });
});
