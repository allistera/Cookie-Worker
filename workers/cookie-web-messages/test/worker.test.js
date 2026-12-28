import { beforeEach, describe, expect, test, vi } from 'vitest';

// Routing/CORS/auth wiring is what this file tests — the business logic
// (contacts.js/messages.js) already has its own unit tests against a mock
// sql, so the database is stubbed here rather than exercised.
const mockQuery = vi.fn(
  /** @param {any[]} _args */ (..._args) => Promise.resolve(/** @type {any[]} */ ([])),
);
const sqlEnd = vi.fn(async () => undefined);
const makeClient = () => {
  /** @type {any} */
  const sql = (/** @type {any[]} */ ...args) => mockQuery(...args);
  sql.end = sqlEnd;
  return sql;
};
const createClient = vi.fn(makeClient);
vi.mock('postgres', () => ({
  default: (/** @type {string} */ _databaseUrl) => createClient(),
}));

const verifyAccessToken = vi.fn();
vi.mock('../../../shared/auth-jwt.js', () => ({
  verifyAccessToken: (/** @type {any[]} */ ...args) => verifyAccessToken(...args),
  authFailureResponse: () => Response.json({ error: 'Unauthorized' }, { status: 401 }),
}));

const captureHandledException = vi.fn();
vi.mock('../src/sentry.js', () => ({
  createSentryOptions: () => ({ enabled: false }),
  captureHandledException: (/** @type {any[]} */ ...args) => captureHandledException(...args),
}));

vi.mock('../../../shared/rate-limit.js', () => ({
  allowRequest: vi.fn().mockResolvedValue(true),
}));

const worker = (await import('../src/worker.js')).default;

const PRODUCTION = 'https://mail.infinitywave.online';
const env = /** @type {any} */ ({
  HYPERDRIVE: { connectionString: 'postgres://stub' },
  AUTH0_DOMAIN: 'tenant.example.auth0.com',
  AUTH0_AUDIENCE: 'https://cookie-web/api',
  ALLOWED_ORIGIN: PRODUCTION,
  FILES: {
    get: async (/** @type {string} */ key) =>
      key === 'mail-attachments/abc/1' ? { body: new Blob(['%PDF']).stream(), size: 4 } : null,
  },
});
const ctx = /** @type {any} */ ({
  waitUntil: (/** @type {Promise<unknown>} */ promise) => promise,
});

/** @param {string} path @param {RequestInit} [init] */
function request(path, init = {}) {
  return new Request(`https://cookie-web-messages.example${path}`, {
    ...init,
    headers: { Origin: PRODUCTION, Authorization: 'Bearer token', ...init.headers },
  });
}

const MESSAGE_ID = '11111111-1111-1111-1111-111111111111';

beforeEach(() => {
  vi.clearAllMocks();
  verifyAccessToken.mockResolvedValue({ userId: 'user-1' });
  mockQuery.mockReset().mockResolvedValue([]);
  createClient.mockImplementation(makeClient);
});

describe('CORS preflight', () => {
  test('answers OPTIONS from an allowed origin without touching auth or the database', async () => {
    const response = await worker.fetch(
      new Request('https://cookie-web-messages.example/messages', {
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
    const response = await worker.fetch(request(`/messages?id=${MESSAGE_ID}`), env, ctx);
    expect(response.status).toBe(401);
  });
});

describe('commitments', () => {
  const path = '/messages/commitments';
  test('uses the authenticated mailbox and never caches the list', async () => {
    const response = await worker.fetch(request(path + '?userId=other'), env, ctx);
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toContain('no-store');
    expect(await response.json()).toEqual({ commitments: [] });
    expect(mockQuery.mock.calls.flat()).toContain('user-1');
  });
  test('names the task each commitment was made into', async () => {
    await worker.fetch(request(path), env, ctx);
    const text = mockQuery.mock.calls.map(([strings]) => [].concat(strings).join('?')).join('\n');
    expect(text).toContain('source_commitment_id = c.id');
    expect(text).toContain('"taskId"');
  });
  test('rejects invalid changes, missing credentials and unsupported methods', async () => {
    const patch = await worker.fetch(
      request(path, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: MESSAGE_ID, status: 'abc' }),
      }),
      env,
      ctx,
    );
    expect(patch.status).toBe(400);
    expect((await worker.fetch(request(path, { method: 'POST' }), env, ctx)).status).toBe(501);
    expect((await worker.fetch(request(path, { method: 'DELETE' }), env, ctx)).status).toBe(405);
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

describe('Read Later', () => {
  const path = '/messages/read-later';
  test('uses the signed-in owner for private, uncached lists and removal', async () => {
    const response = await worker.fetch(request(path + '?userId=other'), env, ctx);
    expect(response.headers.get('Cache-Control')).toContain('no-store');
    expect(await response.json()).toEqual({ items: [], nextCursor: null });
    expect(mockQuery.mock.calls.flat()).toContain('user-1');
    const remove = await worker.fetch(
      request(path + '?id=' + MESSAGE_ID, { method: 'DELETE' }),
      env,
      ctx,
    );
    expect(remove.status).toBe(204);
    expect(mockQuery.mock.calls.at(-1)).toContain('user-1');
  });
  test('saves through the authenticated route and rejects a missing source', async () => {
    const save = () =>
      worker.fetch(
        request(path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ messageId: MESSAGE_ID, userId: 'other' }),
        }),
        env,
        ctx,
      );
    expect((await save()).status).toBe(404);
    const item = { id: 'saved', messageId: MESSAGE_ID, url: '', title: '' };
    mockQuery.mockResolvedValueOnce([]).mockResolvedValueOnce([item]);
    expect(await (await save()).json()).toEqual({ item });
    expect(mockQuery.mock.calls.flat()).not.toContain('other');
  });
  test('rejects invalid pages, ids and non-web URLs before querying', async () => {
    for (const suffix of ['?cursor=no', '?messages=bad', '?messages=']) {
      expect((await worker.fetch(request(path + suffix), env, ctx)).status).toBe(400);
    }
    for (const url of [
      'javascript:alert(1)',
      'data:text/html,test',
      'https://a:b@host.test',
      'relative',
      '',
      null,
    ]) {
      const req = request(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messageId: MESSAGE_ID, url, title: 'Article' }),
      });
      expect((await worker.fetch(req, env, ctx)).status).toBe(400);
    }
    expect((await worker.fetch(request(path, { method: 'DELETE' }), env, ctx)).status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

describe('RSS feeds routes', () => {
  test('lists feeds and items for the signed-in owner and rejects bad URLs before querying', async () => {
    const feeds = await worker.fetch(request('/messages/feeds'), env, ctx);
    expect(feeds.status).toBe(200);
    expect(await feeds.json()).toEqual({ feeds: [] });
    expect(mockQuery.mock.calls.flat()).toContain('user-1');

    const items = await worker.fetch(request('/messages/feed-items'), env, ctx);
    expect(items.status).toBe(200);
    expect(await items.json()).toEqual({ items: [] });

    mockQuery.mockClear();
    const bad = await worker.fetch(
      request('/messages/feeds', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'http://localhost/rss.xml' }),
      }),
      env,
      ctx,
    );
    expect(bad.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

describe('private notes', () => {
  const path = '/messages/notes';
  const send = (/** @type {string} */ method, /** @type {unknown} */ body) =>
    worker.fetch(
      request(path, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
      env,
      ctx,
    );
  test('lists for the authenticated owner and never caches', async () => {
    mockQuery.mockResolvedValueOnce([{ thread_id: 'thread-1' }]);
    const response = await worker.fetch(request(`${path}?messageId=${MESSAGE_ID}`), env, ctx);
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toContain('no-store');
    expect(await response.json()).toEqual({ notes: [] });
    expect(mockQuery.mock.calls.flat()).toContain('user-1');
  });
  test('rejects invalid input before touching the database', async () => {
    const note = { messageId: MESSAGE_ID, scope: 'message', body: 'Note' };
    for (const body of [
      null,
      { ...note, messageId: '1' },
      { ...note, scope: 'everyone' },
      { ...note, body: '  ' },
      { ...note, body: 7 },
      { ...note, body: 'a'.repeat(10_001) },
    ])
      expect((await send('POST', body)).status).toBe(400);
    expect((await send('PATCH', { id: '1', body: 'Note' })).status).toBe(400);
    expect((await send('PATCH', { id: MESSAGE_ID, body: '' })).status).toBe(400);
    expect((await worker.fetch(request(path), env, ctx)).status).toBe(400);
    expect((await worker.fetch(request(path, { method: 'DELETE' }), env, ctx)).status).toBe(400);
    expect((await send('PUT', note)).status).toBe(405);
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

describe('routing', () => {
  test('GET /messages?id= dispatches to getMessage', async () => {
    const response = await worker.fetch(request(`/messages?id=${MESSAGE_ID}`), env, ctx);
    // Empty mock result -> "not found", but a 200/404 (not 400/404-from-bad-id)
    // proves the id was accepted and getMessage ran.
    expect(response.status).toBe(404);
    expect((await response.json()).error).toBe('Message not found');
  });

  test('GET /messages/attachment-content serves the bytes under the original filename', async () => {
    mockQuery.mockResolvedValueOnce([
      {
        filename: 'plan.pdf',
        content_type: 'application/pdf',
        blob_url: 'https://store.private.blob.vercel-storage.com/mail-attachments/abc/1',
      },
    ]);
    const attachmentId = '33333333-3333-3333-3333-333333333333';
    const response = await worker.fetch(
      request(`/messages/attachment-content?id=${attachmentId}`),
      env,
      ctx,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Disposition')).toContain('filename="plan.pdf"');
    expect(await response.text()).toBe('%PDF');
  });

  test('the retired /messages/thread-body path is 404, like any unknown sub-path', async () => {
    const response = await worker.fetch(
      request(`/messages/thread-body?id=${MESSAGE_ID}`),
      env,
      ctx,
    );
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Not Found' });
  });

  test('GET /messages/subscriptions dispatches to getSubscriptions', async () => {
    const response = await worker.fetch(request('/messages/subscriptions'), env, ctx);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ subscriptions: [] });
  });

  test('POST on /messages/subscriptions returns 405', async () => {
    const response = await worker.fetch(
      request('/messages/subscriptions', { method: 'POST' }),
      env,
      ctx,
    );
    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('GET');
  });

  test('GET /messages/attachments dispatches to the attachment library', async () => {
    const response = await worker.fetch(request('/messages/attachments?direction=sent'), env, ctx);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ attachments: [], nextCursor: null });
  });

  test('POST on /messages/attachments returns 405', async () => {
    const response = await worker.fetch(
      request('/messages/attachments', { method: 'POST' }),
      env,
      ctx,
    );
    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('GET');
  });

  test('GET /messages/contacts dispatches to getContacts', async () => {
    const response = await worker.fetch(request('/messages/contacts'), env, ctx);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ contacts: [] });
  });

  test('GET /messages/contact-insights dispatches to contact insights', async () => {
    mockQuery.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    const response = await worker.fetch(
      request('/messages/contact-insights?address=alex%40example.com'),
      env,
      ctx,
    );
    expect(response.status).toBe(200);
    expect((await response.json()).contact.address).toBe('alex@example.com');
  });

  test('PATCH /messages/contact-insights saves private notes', async () => {
    mockQuery.mockResolvedValueOnce([
      { company: null, role: null, linkedin_url: null, notes: 'Private note' },
    ]);
    const response = await worker.fetch(
      request('/messages/contact-insights', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address: 'alex@example.com', notes: 'Private note' }),
      }),
      env,
      ctx,
    );
    expect(response.status).toBe(200);
    expect((await response.json()).contact.notes).toBe('Private note');
  });

  test('POST /messages dispatches to postMessage', async () => {
    const response = await worker.fetch(
      request('/messages', {
        method: 'POST',
        body: JSON.stringify({ id: MESSAGE_ID, action: 'unsubscribe' }),
      }),
      env,
      ctx,
    );
    // The stubbed sql returns no message row, reported as a 404 — proof the
    // request reached postMessage, not a 400/405.
    expect(response.status).toBe(404);
  });

  test('GET /messages/expiry dispatches to getMessageExpiry', async () => {
    const found = await worker.fetch(request(`/messages/expiry?id=${MESSAGE_ID}`), env, ctx);
    // The stubbed sql returns no row: a 404 from the handler, not the router.
    expect(await found.json()).toEqual({ error: 'Message not found' });
    const invalid = await worker.fetch(request('/messages/expiry?id=nope'), env, ctx);
    expect(invalid.status).toBe(400);
    const posted = await worker.fetch(
      request(`/messages/expiry?id=${MESSAGE_ID}`, { method: 'POST', body: '{}' }),
      env,
      ctx,
    );
    expect(posted.status).toBe(405);
  });

  test('PATCH /messages dispatches to patchMessage', async () => {
    const response = await worker.fetch(
      request('/messages', {
        method: 'PATCH',
        body: JSON.stringify({ id: MESSAGE_ID, is_starred: true }),
      }),
      env,
      ctx,
    );
    expect(response.status).toBe(404);
  });

  test('an unknown sub-path returns 404', async () => {
    const response = await worker.fetch(request('/messages/unknown'), env, ctx);
    expect(response.status).toBe(404);
  });

  test('a completely unknown top-level path returns 404', async () => {
    const response = await worker.fetch(request('/unknown'), env, ctx);
    expect(response.status).toBe(404);
  });

  test('DELETE on /messages returns 405', async () => {
    const response = await worker.fetch(request('/messages', { method: 'DELETE' }), env, ctx);
    expect(response.status).toBe(405);
  });

  test('POST on /messages/contacts returns 405', async () => {
    const response = await worker.fetch(
      request('/messages/contacts', { method: 'POST' }),
      env,
      ctx,
    );
    expect(response.status).toBe(405);
  });

  test('POST on /messages/contact-insights returns 405', async () => {
    const response = await worker.fetch(
      request('/messages/contact-insights', { method: 'POST' }),
      env,
      ctx,
    );
    expect(response.status).toBe(405);
  });

  test('invalid JSON on POST returns 400 before reaching a handler', async () => {
    const response = await worker.fetch(
      request('/messages', { method: 'POST', body: '{not json' }),
      env,
      ctx,
    );
    expect(response.status).toBe(400);
  });
});

describe('cleanup and error reporting', () => {
  test('closes the sql connection on a successful request', async () => {
    await worker.fetch(request('/messages/contacts'), env, ctx);
    expect(sqlEnd).toHaveBeenCalledOnce();
  });

  test('closes the sql connection and reports a 500 when a handler throws', async () => {
    mockQuery.mockRejectedValueOnce(new Error('connection reset'));
    const response = await worker.fetch(request('/messages/contacts'), env, ctx);
    expect(response.status).toBe(500);
    expect(captureHandledException).toHaveBeenCalledOnce();
    expect(sqlEnd).toHaveBeenCalledOnce();
  });

  // The socket to Hyperdrive drops under a query now and then (Sentry
  // COOKIE-WEB-M, -R, -17, and -Z). Reads and PATCH /messages are idempotent,
  // so they get one more go on a fresh connection; POST sends mail and does not.
  describe('a dropped connection', () => {
    const dropped = () => new Error('Network connection lost.');

    test('retries a read once on a fresh connection, and nobody hears of it', async () => {
      mockQuery.mockRejectedValueOnce(dropped()).mockResolvedValue([]);
      const response = await worker.fetch(request('/messages/contacts'), env, ctx);
      expect(response.status).toBe(200);
      expect(createClient).toHaveBeenCalledTimes(2);
      expect(captureHandledException).not.toHaveBeenCalled();
      // The dead connection and the fresh one are both closed.
      expect(sqlEnd).toHaveBeenCalledTimes(2);
    });

    test('gives up after the second drop and reports it', async () => {
      mockQuery.mockRejectedValue(dropped());
      const response = await worker.fetch(request('/messages/contacts'), env, ctx);
      expect(response.status).toBe(500);
      expect(createClient).toHaveBeenCalledTimes(2);
      expect(captureHandledException).toHaveBeenCalledOnce();
    });

    test('retries a PATCH once, replaying its body', async () => {
      mockQuery
        .mockRejectedValueOnce(dropped())
        .mockResolvedValue([{ id: MESSAGE_ID, is_starred: true }]);
      const patchCtx = /** @type {any} */ ({ waitUntil: vi.fn() });
      const response = await worker.fetch(
        request('/messages', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: MESSAGE_ID, is_starred: true }),
        }),
        env,
        patchCtx,
      );
      expect(response.status).toBe(200);
      // The retry opens a fresh request client, then the successful PATCH
      // schedules its own client for search reindexing.
      expect(createClient).toHaveBeenCalledTimes(3);
      expect(captureHandledException).not.toHaveBeenCalled();
      expect((await response.json()).message.is_starred).toBe(true);
    });

    test('does not retry a POST', async () => {
      mockQuery.mockRejectedValueOnce(dropped()).mockResolvedValue([]);
      const response = await worker.fetch(
        request('/messages', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: MESSAGE_ID,
            action: 'unsubscribe',
            to: 'a@b.c',
            subject: 's',
            body: 'b',
          }),
        }),
        env,
        ctx,
      );
      expect(response.status).toBe(500);
      expect(createClient).toHaveBeenCalledOnce();
      expect(captureHandledException).toHaveBeenCalledOnce();
    });

    test('retries the caller lookup too, rather than answering 401', async () => {
      verifyAccessToken.mockRejectedValueOnce(dropped()).mockResolvedValue({ userId: 'user-1' });
      const response = await worker.fetch(request('/messages/contacts'), env, ctx);
      expect(response.status).toBe(200);
      expect(createClient).toHaveBeenCalledTimes(2);
    });

    test('does not retry a read that failed for another reason', async () => {
      mockQuery.mockRejectedValueOnce(new Error('syntax error')).mockResolvedValue([]);
      const response = await worker.fetch(request('/messages/contacts'), env, ctx);
      expect(response.status).toBe(500);
      expect(createClient).toHaveBeenCalledOnce();
    });
  });
});

describe('search reindex after a write', () => {
  /** Collects the waitUntil work so a test can await it. @returns {any} */
  function collectingCtx() {
    /** @type {Promise<unknown>[]} */
    const pending = [];
    return {
      pending,
      waitUntil: (/** @type {Promise<unknown>} */ promise) => pending.push(promise),
    };
  }

  test('a successful PATCH reindexes on a client of its own', async () => {
    mockQuery.mockResolvedValueOnce([{ id: MESSAGE_ID, is_archived: true }]);
    const patchCtx = collectingCtx();
    const response = await worker.fetch(
      request('/messages', {
        method: 'PATCH',
        body: JSON.stringify({ id: MESSAGE_ID, is_archived: true }),
      }),
      env,
      patchCtx,
    );
    expect(response.status).toBe(200);
    await Promise.all(patchCtx.pending);
    // Two clients: the request-scoped one, which fetch's `finally` closes the
    // moment the route returns, and a second one owned by the reindex. The
    // sync must never borrow the first — it would be querying a closing
    // connection. Both are closed.
    expect(createClient).toHaveBeenCalledTimes(2);
    expect(sqlEnd).toHaveBeenCalledTimes(2);
  });

  test('a PATCH that matched no row opens no second client', async () => {
    const patchCtx = collectingCtx();
    const response = await worker.fetch(
      request('/messages', {
        method: 'PATCH',
        body: JSON.stringify({ id: MESSAGE_ID, is_archived: true }),
      }),
      env,
      patchCtx,
    );
    expect(response.status).toBe(404);
    await Promise.all(patchCtx.pending);
    expect(createClient).toHaveBeenCalledOnce();
  });

  // Indexing must never fail, delay or change a user-visible response. createSql
  // throws synchronously on an invalid connection string, so without a catch the
  // waitUntil work would reject unhandled on every PATCH.
  test('a reindex that cannot open a client settles instead of rejecting', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mockQuery.mockResolvedValueOnce([{ id: MESSAGE_ID, is_archived: true }]);
    // The request-scoped client opens normally; the reindex's own client is the
    // second, and it cannot be created.
    createClient.mockImplementationOnce(makeClient).mockImplementationOnce(() => {
      throw new Error('invalid connection string');
    });

    const patchCtx = collectingCtx();
    const response = await worker.fetch(
      request('/messages', {
        method: 'PATCH',
        body: JSON.stringify({ id: MESSAGE_ID, is_archived: true }),
      }),
      env,
      patchCtx,
    );

    expect(response.status).toBe(200);
    await expect(Promise.all(patchCtx.pending)).resolves.toBeDefined();
    expect(consoleError).toHaveBeenCalledWith(
      expect.stringContaining('failed to index message for search'),
      'database connection string is not valid',
    );
    consoleError.mockRestore();
  });
});

describe('people routes', () => {
  test('serves GET /messages/people with no-store headers', async () => {
    const response = await worker.fetch(request('/messages/people?today=2026-12-28'), env, ctx);
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toContain('no-store');
    expect(await response.json()).toMatchObject({
      today: '2026-12-28',
      people: [],
      suggestions: [],
      dueReminders: [],
      upcomingDates: [],
    });
  });

  test('validates GET /messages/people/detail and PATCH /messages/people/keep-in-touch', async () => {
    const badDetail = await worker.fetch(request('/messages/people/detail?address=bad'), env, ctx);
    expect(badDetail.status).toBe(400);

    const badKit = await worker.fetch(
      request('/messages/people/keep-in-touch', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address: 'alex@example.com', action: 'nope' }),
      }),
      env,
      ctx,
    );
    expect(badKit.status).toBe(400);
  });

  test('validates POST and DELETE /messages/people/dates', async () => {
    const badPost = await worker.fetch(
      request('/messages/people/dates', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address: 'bad', month: 1, day: 1 }),
      }),
      env,
      ctx,
    );
    expect(badPost.status).toBe(400);

    const badDelete = await worker.fetch(
      request('/messages/people/dates?id=not-a-uuid', { method: 'DELETE' }),
      env,
      ctx,
    );
    expect(badDelete.status).toBe(400);
  });
});
