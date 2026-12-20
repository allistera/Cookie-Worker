import { describe, expect, test, vi } from 'vitest';
import { createRouter, methodNotAllowed, notFound } from './router.js';

/**
 * @param {string} method
 * @param {string} path
 * @param {BodyInit | null} [body]
 * @param {Record<string, string>} [headers]
 */
function context(method, path, body = null, headers = {}) {
  const request = new Request(`https://worker.example${path}`, { method, body, headers });
  return { request, url: new URL(request.url), userId: 'user-1' };
}

/** @param {Response} response */
async function read(response) {
  return {
    status: response.status,
    allow: response.headers.get('Allow'),
    body: await response.json(),
  };
}

const ok = (/** @type {unknown} */ value) => Response.json({ value });

describe('createRouter', () => {
  const router = createRouter({
    'GET /items': () => ok('list'),
    'POST /items': async ({ body }) => ok(await body()),
    'PATCH /items': async ({ body }) => ok(await body()),
    'DELETE /items': () => ok('deleted'),
    'GET /items/:id': ({ params }) => ok(params.id),
    'PUT /items/:id/star': ({ params }) => ok(`star ${params.id}`),
    'GET /items/:id/:part': ({ params }) => ok(params),
  });

  test('answers a declared route with its handler', async () => {
    expect(await read(await router.handle(context('GET', '/items')))).toEqual({
      status: 200,
      allow: null,
      body: { value: 'list' },
    });
  });

  test('is a 404 for a path nothing declares, whatever the method', async () => {
    for (const method of ['GET', 'POST', 'DELETE']) {
      expect(await read(await router.handle(context(method, '/nope')))).toEqual({
        status: 404,
        allow: null,
        body: { error: 'Not Found' },
      });
    }
    expect((await router.handle(context('GET', '/'))).status).toBe(404);
    expect((await router.handle(context('GET', '/items/a/b/c'))).status).toBe(404);
  });

  test('is a 405 naming the declared methods, in declaration order', async () => {
    expect(await read(await router.handle(context('PUT', '/items')))).toEqual({
      status: 405,
      allow: 'GET, POST, PATCH, DELETE',
      body: { error: 'Method not allowed' },
    });
    expect((await router.handle(context('GET', '/items/7/star'))).headers.get('Allow')).toBe('PUT');
  });

  test('does not answer HEAD from GET', async () => {
    const response = await router.handle(context('HEAD', '/items'));
    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('GET, POST, PATCH, DELETE');
  });

  test('passes path params, raw, and the caller context through', async () => {
    const handler = vi.fn(() => ok(null));
    const withContext = createRouter({ 'GET /things/:id': handler });
    const call = { ...context('GET', '/things/a%20b'), sql: 'sql', env: { A: 1 } };
    await withContext.handle(call);
    expect(handler).toHaveBeenCalledWith(
      expect.objectContaining({
        request: call.request,
        url: call.url,
        userId: 'user-1',
        sql: 'sql',
        env: { A: 1 },
        params: { id: 'a%20b' },
      }),
    );
    expect(await read(await router.handle(context('GET', '/items/x/y')))).toMatchObject({
      body: { value: { id: 'x', part: 'y' } },
    });
  });

  test('makes a path unknown when a param test refuses its segment', async () => {
    const strictIds = createRouter(
      { 'PATCH /things/:id': () => ok('patched') },
      { params: { id: (value) => /^\d+$/.test(value) } },
    );
    expect((await strictIds.handle(context('PATCH', '/things/12'))).status).toBe(200);
    expect((await strictIds.handle(context('PATCH', '/things/abc'))).status).toBe(404);
    // Unknown, not a 405, for a method the path does not take either.
    expect((await strictIds.handle(context('GET', '/things/abc'))).status).toBe(404);
    expect((await strictIds.handle(context('GET', '/things/12'))).status).toBe(405);
  });

  test('ignores empty segments by default: trailing and doubled slashes', async () => {
    for (const path of ['/items/', '//items', '/items//']) {
      expect((await read(await router.handle(context('GET', path)))).body).toEqual({
        value: 'list',
      });
    }
    expect((await read(await router.handle(context('PUT', '/items//7/star')))).body).toEqual({
      value: 'star 7',
    });
  });

  test('compares every segment in strict mode', async () => {
    const strict = createRouter(
      { 'GET /items': () => ok('list'), 'GET /items/:id': ({ params }) => ok(params.id) },
      { strict: true },
    );
    expect((await strict.handle(context('GET', '/items'))).status).toBe(200);
    for (const path of ['/items/', '//items', '/items//']) {
      expect((await strict.handle(context('GET', path))).status).toBe(404);
    }
    expect((await read(await strict.handle(context('GET', '/items/3')))).body).toEqual({
      value: '3',
    });
  });

  test('never matches an inherited property name as a route', async () => {
    const byName = createRouter({ 'POST /compose': () => ok('composed') });
    for (const path of ['/toString', '/constructor', '/__proto__', '/hasOwnProperty']) {
      expect((await byName.handle(context('POST', path))).status).toBe(404);
    }
    // Nor as a method.
    expect((await byName.handle(context('constructor', '/compose'))).status).toBe(405);
  });

  test('lets the first matching path win', async () => {
    const ordered = createRouter({
      'GET /files/recent': () => ok('recent'),
      'GET /files/:id': ({ params }) => ok(params.id),
      'PATCH /files/:id': () => ok('patched'),
    });
    expect((await read(await ordered.handle(context('GET', '/files/recent')))).body).toEqual({
      value: 'recent',
    });
    expect((await read(await ordered.handle(context('GET', '/files/9')))).body).toEqual({
      value: '9',
    });
    // /files/recent is its own path: it takes GET only.
    expect((await ordered.handle(context('PATCH', '/files/recent'))).headers.get('Allow')).toBe(
      'GET',
    );
  });

  test("sends every method a '*' route's path does not declare to it", async () => {
    const delegated = createRouter({
      'GET /notes': () => ok('own GET'),
      '* /notes': ({ request }) => ok(`delegated ${request.method}`),
    });
    expect((await read(await delegated.handle(context('GET', '/notes')))).body).toEqual({
      value: 'own GET',
    });
    for (const method of ['HEAD', 'PUT', 'DELETE']) {
      const response = await delegated.handle(context(method, '/notes'));
      expect(response.status).toBe(200);
    }
  });

  test('accepts a path spec, whose headers mark the responses it makes for that path', async () => {
    const withHeaders = createRouter({
      '/views': {
        methods: {
          GET: () => ok('views'),
          PUT: async ({ body }) => ok(await body()),
        },
        headers: { 'Cache-Control': 'private, no-store' },
      },
    });
    const refused = await withHeaders.handle(context('POST', '/views'));
    expect(refused.status).toBe(405);
    expect(refused.headers.get('Allow')).toBe('GET, PUT');
    expect(refused.headers.get('Cache-Control')).toBe('private, no-store');
    const invalid = await withHeaders.handle(context('PUT', '/views', '{'));
    expect(invalid.status).toBe(400);
    expect(invalid.headers.get('Cache-Control')).toBe('private, no-store');
    // A handler's own response is left as it is.
    const own = await withHeaders.handle(context('GET', '/views'));
    expect(own.headers.get('Cache-Control')).toBeNull();
    // Unknown paths are not this path's.
    expect((await withHeaders.handle(context('GET', '/other'))).headers.get('Cache-Control')).toBe(
      null,
    );
  });

  test('refuses a path an earlier param path would always take', () => {
    expect(() =>
      createRouter({ 'GET /files/:id': () => ok(1), 'GET /files/recent': () => ok(2) }),
    ).toThrow('shadowed');
    expect(() =>
      createRouter({ 'GET /files/:id': () => ok(1), 'PATCH /files/:other': () => ok(2) }),
    ).toThrow('shadowed');
    // Declared the other way round, both are reachable.
    expect(() =>
      createRouter({ 'GET /files/recent': () => ok(2), 'GET /files/:id': () => ok(1) }),
    ).not.toThrow();
  });

  test('refuses a malformed table', () => {
    expect(() => createRouter({ 'GET items': () => ok(1) })).toThrow(TypeError);
    expect(() => createRouter({ 'get /items': () => ok(1) })).toThrow(TypeError);
    expect(() =>
      createRouter({ 'GET /items': () => ok(1), '/items': { methods: { GET: () => ok(2) } } }),
    ).toThrow('declared twice');
    expect(() => createRouter({ 'GET /items': /** @type {any} */ ('not a function') })).toThrow(
      'has no handler',
    );
  });
});

describe('the lazily read JSON body', () => {
  test('parses JSON once, however often it is asked for', async () => {
    const seen = [];
    const router = createRouter({
      'POST /echo': async ({ body }) => {
        seen.push(await body(), await body());
        return ok(seen[0]);
      },
    });
    const response = await router.handle(context('POST', '/echo', '{"a":1}'));
    expect(await response.json()).toEqual({ value: { a: 1 } });
    expect(seen[0]).toBe(seen[1]);
  });

  test('refuses a second read with a different size limit', async () => {
    const router = createRouter({
      'POST /same': async ({ body }) => {
        await body({ maxBytes: 100 });
        return ok(await body({ maxBytes: 100 }));
      },
      'POST /differs': async ({ body }) => {
        await body();
        return ok(await body({ maxBytes: 100 }));
      },
    });
    expect((await router.handle(context('POST', '/same', '{}'))).status).toBe(200);
    await expect(router.handle(context('POST', '/differs', '{}'))).rejects.toThrow(
      'different maxBytes',
    );
  });

  test('is {} for an empty body, as readJsonBody has always made it', async () => {
    const router = createRouter({ 'POST /echo': async ({ body }) => ok(await body()) });
    expect(await (await router.handle(context('POST', '/echo'))).json()).toEqual({ value: {} });
  });

  test('answers invalid JSON with the 400 withJsonBody sent', async () => {
    const after = vi.fn();
    const router = createRouter({
      'POST /echo': async ({ body }) => {
        const value = await body();
        after();
        return ok(value);
      },
    });
    expect(await read(await router.handle(context('POST', '/echo', '{')))).toEqual({
      status: 400,
      allow: null,
      body: { error: 'Invalid JSON body' },
    });
    expect(after).not.toHaveBeenCalled();
  });

  test('answers an oversized body with a 413, under the size the handler asks for', async () => {
    const router = createRouter({
      'POST /small': async ({ body }) => ok(await body({ maxBytes: 8 })),
      'POST /default': async ({ body }) => ok(await body()),
    });
    const big = JSON.stringify({ text: 'x'.repeat(100) });
    expect(await read(await router.handle(context('POST', '/small', big)))).toEqual({
      status: 413,
      allow: null,
      body: { error: 'Payload too large' },
    });
    expect((await router.handle(context('POST', '/default', big))).status).toBe(200);
    const huge = JSON.stringify({ text: 'x'.repeat(70 * 1024) });
    expect((await router.handle(context('POST', '/default', huge))).status).toBe(413);
  });

  test('is never read unless the handler asks for it', async () => {
    const router = createRouter({ 'DELETE /items': () => ok('deleted') });
    const call = context('DELETE', '/items', '{');
    expect((await router.handle(call)).status).toBe(200);
    expect(call.request.bodyUsed).toBe(false);
  });

  test('lets any other failure through, to the 500 handler', async () => {
    const failure = new Error('database down');
    const router = createRouter({
      'POST /echo': async ({ body }) => {
        await body();
        throw failure;
      },
      'GET /boom': () => {
        throw failure;
      },
    });
    await expect(router.handle(context('POST', '/echo', '{}'))).rejects.toBe(failure);
    await expect(router.handle(context('GET', '/boom'))).rejects.toBe(failure);
  });

  test('lets a body stream failure through too', async () => {
    const failure = new Error('stream broke');
    const stream = new ReadableStream({
      pull(controller) {
        controller.error(failure);
      },
    });
    const request = new Request('https://worker.example/echo', {
      method: 'POST',
      body: stream,
      // @ts-expect-error Node needs duplex for a streamed body.
      duplex: 'half',
    });
    const router = createRouter({ 'POST /echo': async ({ body }) => ok(await body()) });
    await expect(router.handle({ request, url: new URL(request.url) })).rejects.toBe(failure);
  });
});

describe('notFound and methodNotAllowed', () => {
  test('are the bodies every API Worker sends', async () => {
    expect(await read(notFound())).toEqual({
      status: 404,
      allow: null,
      body: { error: 'Not Found' },
    });
    const refused = methodNotAllowed('GET, HEAD', { 'Cache-Control': 'no-store' });
    expect(await read(refused)).toEqual({
      status: 405,
      allow: 'GET, HEAD',
      body: { error: 'Method not allowed' },
    });
    expect(refused.headers.get('Cache-Control')).toBe('no-store');
  });
});
