import { beforeEach, describe, expect, test, vi } from 'vitest';
import { internalCaller } from './internal-identity.js';

// The caller lookup and its client are withUserSql's own concern (db.test.js);
// here it only has to hand the route a client and a user, and show which
// retry policy it was given.
const withUserSql = vi.fn();
vi.mock('./db.js', () => ({
  withUserSql: (/** @type {any[]} */ ...args) => withUserSql(...args),
}));

const { createApiWorker } = await import('./apiWorker.js');
const { wrapApiWorker } = await import('./instrument.js');

const PRODUCTION = 'https://mail.infinitywave.online';
const env = /** @type {any} */ ({
  HYPERDRIVE: { connectionString: 'postgres://stub' },
  ALLOWED_ORIGIN: PRODUCTION,
  SENTRY_ENVIRONMENT: 'production',
  // withRequestMetrics logs a random sample of requests; none here, so the
  // console assertions see only the skeleton's own lines.
  PERFORMANCE_SAMPLE_RATE: '0',
});
const ctx = /** @type {any} */ ({ waitUntil: vi.fn(), passThroughOnException: vi.fn() });
const sql = /** @type {any} */ ({ tag: 'request-client' });

const createSentryOptions = vi.fn(() => ({ enabled: false }));
const captureHandledException = vi.fn();

/** @param {Partial<import('./apiWorker.js').ApiWorkerOptions<any, any>>} [overrides] */
function build(overrides = {}) {
  return createApiWorker({
    service: 'test-worker',
    createSentryOptions,
    captureHandledException,
    route: () => async () => Response.json({ ok: true }),
    ...overrides,
  });
}

/** @param {string} path @param {RequestInit} [init] @param {string} [origin] */
function request(path, init = {}, origin = PRODUCTION) {
  return new Request(`https://test-worker.example${path}`, {
    ...init,
    headers: { Origin: origin, Authorization: 'Bearer token', ...init.headers },
  });
}

beforeEach(() => {
  withUserSql.mockImplementation(async (_request, _env, _ctx, _options, handle) =>
    handle(sql, 'user-1', 1),
  );
});

describe('CORS preflight', () => {
  test('answers OPTIONS from an allowed origin without authenticating or routing', async () => {
    const route = vi.fn();
    const { worker } = build({ route });
    const response = await worker.fetch(request('/things', { method: 'OPTIONS' }), env, ctx);
    expect(response.status).toBe(204);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe(PRODUCTION);
    expect(response.headers.get('Access-Control-Allow-Methods')).toBe(
      'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    );
    expect(response.headers.get('Vary')).toBe('Origin');
    expect(withUserSql).not.toHaveBeenCalled();
    expect(route).not.toHaveBeenCalled();
  });

  test('refuses OPTIONS from another origin', async () => {
    const { worker } = build();
    const response = await worker.fetch(
      request('/things', { method: 'OPTIONS' }, 'https://evil.example.com'),
      env,
      ctx,
    );
    expect(response.status).toBe(403);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });

  test('onRequest runs before the preflight is answered', async () => {
    const onRequest = vi.fn();
    const { worker } = build({ onRequest });
    const preflight = request('/things', { method: 'OPTIONS' });
    await worker.fetch(preflight, env, ctx);
    expect(onRequest).toHaveBeenCalledWith(preflight, env, ctx);
  });
});

describe('authenticated routes', () => {
  test('route gets the request context, then the client and user, and its response gets CORS', async () => {
    const handle = vi.fn(async () => Response.json({ items: [] }, { status: 201 }));
    const route = vi.fn(() => handle);
    const { worker } = build({ route });
    const incoming = request('/things?x=1');
    const response = await worker.fetch(incoming, env, ctx);

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ items: [] });
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe(PRODUCTION);
    expect(route).toHaveBeenCalledOnce();
    const [context] = /** @type {any[]} */ (route.mock.calls[0]);
    expect(context.request).toBe(incoming);
    expect(context.env).toEqual(env);
    expect(typeof context.ctx.waitUntil).toBe('function');
    expect(context.url.pathname).toBe('/things');
    expect(handle).toHaveBeenCalledWith(sql, 'user-1', 1);
  });

  test('a disallowed origin gets the response without CORS headers', async () => {
    const { worker } = build();
    const response = await worker.fetch(
      request('/things', {}, 'https://evil.example.com'),
      env,
      ctx,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });

  test.each([
    ['GET', true],
    ['HEAD', true],
    ['POST', false],
    ['PATCH', false],
    ['PUT', false],
    ['DELETE', false],
  ])('by default %s is retryable: %s', async (method, retryable) => {
    const { worker } = build();
    await worker.fetch(request('/things', { method }), env, ctx);
    expect(withUserSql.mock.calls[0][3]).toEqual({ retryable });
  });

  test('a Worker can choose its own retry policy', async () => {
    const { worker } = build({ retryable: (req) => req.method === 'PATCH' });
    await worker.fetch(request('/things', { method: 'PATCH', body: '{}' }), env, ctx);
    await worker.fetch(request('/things'), env, ctx);
    expect(withUserSql.mock.calls.map((call) => call[3])).toEqual([
      { retryable: true },
      { retryable: false },
    ]);
  });
});

describe('errors', () => {
  test('a failing route becomes a reported, CORS-carrying 500', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = new Error('db down');
    const { worker } = build({
      route: () => async () => {
        throw error;
      },
    });
    const response = await worker.fetch(request('/things', { method: 'POST' }), env, ctx);

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Request failed' });
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe(PRODUCTION);
    expect(response.headers.get('Access-Control-Allow-Headers')).toBe(
      'Authorization, Content-Type, Prefer',
    );
    expect(captureHandledException).toHaveBeenCalledExactlyOnceWith('fetch', error, env, {
      path: '/things',
      method: 'POST',
    });
    expect(log).toHaveBeenCalledWith(
      JSON.stringify({ event: 'request_failed', path: '/things', method: 'POST' }),
    );
  });

  test('a failure building the route is caught the same way', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { worker } = build({
      route: () => {
        throw new Error('clone failed');
      },
    });
    const response = await worker.fetch(request('/things'), env, ctx);
    expect(response.status).toBe(500);
    expect(captureHandledException).toHaveBeenCalledOnce();
  });

  test('errorMessage chooses the 500 body by path', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { worker } = build({
      route: () => async () => {
        throw new Error('boom');
      },
      errorMessage: (url) => `${url.pathname} failed`,
    });
    const response = await worker.fetch(request('/calendars'), env, ctx);
    expect(await response.json()).toEqual({ error: '/calendars failed' });
  });

  test('recoverError answers an expected failure with CORS and without reporting it', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { worker } = build({
      route: () => async () => {
        throw Object.assign(new Error('missing'), { code: '42P01' });
      },
      recoverError: (error) =>
        /** @type {any} */ (error).code === '42P01'
          ? Response.json({ error: 'upgrading' }, { status: 503 })
          : null,
    });
    const response = await worker.fetch(request('/things'), env, ctx);
    expect(response.status).toBe(503);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe(PRODUCTION);
    expect(captureHandledException).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  test('a failure recoverError declines is still reported', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { worker } = build({
      route: () => async () => {
        throw new Error('other');
      },
      recoverError: () => null,
    });
    const response = await worker.fetch(request('/things'), env, ctx);
    expect(response.status).toBe(500);
    expect(captureHandledException).toHaveBeenCalledOnce();
  });
});

describe('beforeAuth', () => {
  test('a response it returns is sent as it is, before any authentication', async () => {
    const route = vi.fn();
    const { worker } = build({
      route,
      beforeAuth: () => new Response('gif', { headers: { 'Content-Type': 'image/gif' } }),
    });
    const response = await worker.fetch(request('/pixel'), env, ctx);
    expect(await response.text()).toBe('gif');
    expect(response.headers.get('Content-Type')).toBe('image/gif');
    expect(response.headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect(withUserSql).not.toHaveBeenCalled();
    expect(route).not.toHaveBeenCalled();
  });

  test('can add CORS itself', async () => {
    const { worker } = build({
      beforeAuth: ({ cors }) => cors(Response.json({ error: 'Not Found' }, { status: 404 })),
    });
    const response = await worker.fetch(request('/nope'), env, ctx);
    expect(response.status).toBe(404);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe(PRODUCTION);
  });

  test('returning nothing goes on to the authenticated route', async () => {
    const { worker } = build({ beforeAuth: async () => null });
    const response = await worker.fetch(request('/things'), env, ctx);
    expect(await response.json()).toEqual({ ok: true });
    expect(withUserSql).toHaveBeenCalledOnce();
  });

  test('a failure in it is reported like any other', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { worker } = build({
      beforeAuth: async () => {
        throw new Error('callback failed');
      },
    });
    const response = await worker.fetch(request('/callback'), env, ctx);
    expect(response.status).toBe(500);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe(PRODUCTION);
    expect(captureHandledException).toHaveBeenCalledOnce();
  });
});

describe('wrapping', () => {
  test('the health route is answered by the wrapper', async () => {
    const route = vi.fn();
    const { worker } = build({ route });
    const response = await worker.fetch(request('/health'), env, ctx);
    expect(await response.json()).toEqual({ status: 'ok' });
    expect(route).not.toHaveBeenCalled();
  });

  test('other triggers are kept and wrapped too', async () => {
    const scheduled = vi.fn(async (/** @type {any[]} */ ..._args) => undefined);
    const { worker } = build({ handlers: { scheduled } });
    await worker.scheduled(
      /** @type {any} */ ({ cron: '0 * * * *', scheduledTime: Date.now() }),
      env,
      ctx,
    );
    expect(scheduled).toHaveBeenCalledOnce();
    expect(scheduled.mock.calls[0][1]).toEqual(env);
  });

  test('refuses a fetch handler among the other triggers', () => {
    expect(() =>
      build({ handlers: /** @type {any} */ ({ fetch: async () => new Response('other') }) }),
    ).toThrow(TypeError);
  });

  test('Sentry options come from the Worker', async () => {
    const { worker } = build();
    await worker.fetch(request('/things'), env, ctx);
    expect(createSentryOptions).toHaveBeenCalledWith(env);
  });

  test('wrapApiWorker keeps a bespoke fetch handler and adds the health route', async () => {
    const fetch = vi.fn(async (/** @type {any[]} */ ..._args) => new Response('bespoke'));
    const worker = wrapApiWorker('test-worker', createSentryOptions, { fetch });
    expect(await (await worker.fetch(request('/x'), env, ctx)).text()).toBe('bespoke');
    expect((await worker.fetch(request('/health'), env, ctx)).status).toBe(200);
    expect(fetch).toHaveBeenCalledOnce();
  });
});

describe('Internal entrypoint', () => {
  test('runs the wrapped worker as the internal caller and returns status and JSON', async () => {
    /** @type {unknown} */
    let seenCaller;
    /** @type {Request | undefined} */
    let seenRequest;
    const { Internal } = build({
      route:
        ({ request: incoming }) =>
        async (_sql, userId) => {
          seenCaller = internalCaller();
          seenRequest = incoming;
          return Response.json({ userId, body: await incoming.json() }, { status: 201 });
        },
    });
    const entry = new Internal(ctx, env);
    const result = await entry.call(
      { userId: 'user-9', email: 'a@example.com' },
      { method: 'POST', path: '/things', body: { name: 'x' } },
    );
    expect(result).toEqual({ status: 201, body: { userId: 'user-1', body: { name: 'x' } } });
    expect(seenCaller).toEqual({ userId: 'user-9', email: 'a@example.com' });
    expect(seenRequest?.headers.get('Origin')).toBeNull();
    expect(internalCaller()).toBeUndefined();
  });

  test('a failing route reaches the internal caller as a 500', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { Internal } = build({
      route: () => async () => {
        throw new Error('boom');
      },
    });
    const result = await new Internal(ctx, env).call(
      { userId: 'user-9', email: 'a@example.com' },
      { method: 'GET', path: '/things' },
    );
    expect(result).toEqual({ status: 500, body: { error: 'Request failed' } });
    expect(captureHandledException).toHaveBeenCalledOnce();
  });
});
