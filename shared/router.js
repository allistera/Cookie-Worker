// Table-driven routing for the API Workers. A Worker declares its routes once,
// as 'METHOD /path/:param' keys (or a '/path' key holding { methods, headers }),
// and the router answers everything the table does not cover the way the
// hand-written if-chains did: 404 {"error":"Not Found"} for a path no route
// declares, and 405 {"error":"Method not allowed"} with an Allow header naming
// the path's declared methods for any other method on a known path.
//
// Matching rules, which are those of the if-chains it replaces:
// - The path is split on '/' with empty segments dropped, so a trailing slash
//   or a doubled slash changes nothing ('/tasks/' is '/tasks'). `strict: true`
//   keeps every segment instead, for Workers that compared url.pathname
//   exactly ('/automations/' is then unknown).
// - Segments are compared raw (not percent-decoded), and so are params.
// - A ':name' segment matches any non-empty segment, unless options.params
//   gives a test for that name; a segment the test refuses makes the path
//   unknown (a 404 whatever the method).
// - The first path in declaration order that matches wins, and a table
//   where an earlier param path would always take a later path is refused
//   when the router is built: declare '/files/recent' before '/files/:id'.
// - There is no implicit HEAD (or any other) method: HEAD on a GET-only path
//   is a 405, as it always was. OPTIONS never gets here; the skeleton
//   (apiWorker.js) answers the CORS preflight first.
// - A '*' method takes every method the path does not declare itself, for a
//   module that does its own method dispatch.

import { bodyErrorResponse, readJsonBody } from './read-body.js';

/** The 404 every API Worker has always sent for a path it does not serve. */
export function notFound() {
  return Response.json({ error: 'Not Found' }, { status: 404 });
}

/**
 * The 405 for a known path asked with a method it does not take.
 *
 * @param {string} allow The Allow header: the methods the path takes.
 * @param {Record<string, string>} [headers] Further headers, e.g. Cache-Control.
 */
export function methodNotAllowed(allow, headers) {
  return Response.json(
    { error: 'Method not allowed' },
    { status: 405, headers: { Allow: allow, ...headers } },
  );
}

/**
 * Carries a body refusal (413, 415, 400) from `body()` up to the router, which
 * answers with it. A private class, so nothing else is ever mistaken for one.
 */
class BodyRefused extends Error {
  /** @param {Response} response */
  constructor(response) {
    super('Request body refused');
    this.response = response;
  }
}

/**
 * @template C
 * @typedef {C & {
 *   params: Record<string, string>,
 *   body: (options?: {maxBytes?: number}) => Promise<any>,
 * }} RouteContext
 *   What a handler receives: the caller's context (request, url, sql, userId,
 *   env, and whatever else the Worker passes) plus the matched path params and
 *   `body()`, the JSON body read on first call (later calls return the same
 *   promise, and must ask for the same maxBytes or throw). A body
 *   readJsonBody refuses — too large, not JSON — is answered with
 *   bodyErrorResponse's 4xx, exactly as withJsonBody did; call body()
 *   outside any try/catch of your own so that refusal reaches the router.
 */

/**
 * @template C
 * @typedef {(context: RouteContext<C>) => Response | Promise<Response>} RouteHandler
 */

/**
 * @template C
 * @typedef {{methods: Record<string, RouteHandler<C>>, headers?: Record<string, string>}} PathSpec
 *   `headers` are added to the responses the router itself makes for this
 *   path: its 405 and a body refusal.
 */

/**
 * @template C
 * @typedef {{
 *   segments: string[],
 *   methods: Map<string, RouteHandler<C>>,
 *   headers: Record<string, string> | undefined,
 * }} PathEntry
 */

/**
 * @param {string} path
 * @param {boolean} strict
 */
function splitPath(path, strict) {
  const parts = path.split('/');
  return strict ? parts.slice(1) : parts.filter(Boolean);
}

/**
 * @template C
 * @typedef {Record<string, RouteHandler<C> | PathSpec<C>>} RouteTable
 */

/**
 * @template {{request: Request, url: URL}} C
 * @param {RouteTable<C>} table
 *   'METHOD /path' → handler, or '/path' → { methods: { GET, POST, … }, headers }.
 * @param {{strict?: boolean, params?: Record<string, (value: string) => boolean>}} [options]
 */
export function createRouter(table, { strict = false, params: paramTests = {} } = {}) {
  /** @type {Map<string, PathEntry<C>>} */
  const paths = new Map();
  /** @param {string} path */
  const entryFor = (path) => {
    let entry = paths.get(path);
    if (!entry) {
      entry = { segments: splitPath(path, strict), methods: new Map(), headers: undefined };
      paths.set(path, entry);
    }
    return entry;
  };
  /**
   * @param {PathEntry<C>} entry
   * @param {string} method
   * @param {RouteHandler<C>} handler
   * @param {string} key
   */
  const addMethod = (entry, method, handler, key) => {
    if (typeof handler !== 'function') throw new TypeError(`Route ${key} has no handler`);
    if (entry.methods.has(method)) throw new TypeError(`Route ${key} is declared twice`);
    entry.methods.set(method, handler);
  };

  for (const [key, value] of Object.entries(table)) {
    const match = /^(?:([A-Z]+|\*) )?(\/\S*)$/.exec(key);
    if (!match) throw new TypeError(`Route key ${JSON.stringify(key)} is not 'METHOD /path'`);
    const [, method, path] = match;
    const entry = entryFor(path);
    if (method) {
      addMethod(entry, method, /** @type {RouteHandler<C>} */ (value), key);
      continue;
    }
    const spec = /** @type {PathSpec<C>} */ (value);
    for (const [name, handler] of Object.entries(spec.methods)) {
      addMethod(entry, name, handler, `${name} ${path}`);
    }
    if (spec.headers) entry.headers = { ...entry.headers, ...spec.headers };
  }
  const entries = [...paths.values()];
  // First match wins, so a path an earlier one always matches could never be
  // reached: refuse the table rather than silently route it elsewhere.
  entries.forEach((entry, index) => {
    const shadow = entries
      .slice(0, index)
      .find(
        (earlier) =>
          earlier.segments.length === entry.segments.length &&
          earlier.segments.every(
            (segment, at) => segment.startsWith(':') || segment === entry.segments[at],
          ),
      );
    if (shadow) {
      throw new TypeError(
        `Route /${entry.segments.join('/')} is shadowed by /${shadow.segments.join('/')}; declare it first`,
      );
    }
  });

  /**
   * @param {PathEntry<C>} entry
   * @param {string[]} segments
   * @returns {Record<string, string> | null}
   */
  function matchEntry(entry, segments) {
    if (entry.segments.length !== segments.length) return null;
    /** @type {Record<string, string>} */
    const params = {};
    for (let index = 0; index < segments.length; index += 1) {
      const pattern = entry.segments[index];
      const segment = segments[index];
      if (pattern.startsWith(':')) {
        const name = pattern.slice(1);
        const test = Object.hasOwn(paramTests, name) ? paramTests[name] : null;
        if (!segment || (test && !test(segment))) return null;
        params[name] = segment;
      } else if (pattern !== segment) {
        return null;
      }
    }
    return params;
  }

  /**
   * Answers one request from the table.
   *
   * @param {C} context Must carry `request` and `url`; everything else is
   *   passed through to the handler.
   * @returns {Promise<Response>}
   */
  async function handle(context) {
    const { request, url } = context;
    const segments = splitPath(url.pathname, strict);
    for (const entry of entries) {
      const params = matchEntry(entry, segments);
      if (!params) continue;
      const handler = entry.methods.get(request.method) ?? entry.methods.get('*');
      if (!handler) {
        return methodNotAllowed([...entry.methods.keys()].join(', '), entry.headers);
      }
      /** @type {Promise<any> | undefined} */
      let parsed;
      /** @type {number | undefined} */
      let parsedMaxBytes;
      /** @param {{maxBytes?: number}} [options] */
      const body = (options) => {
        if (parsed) {
          // The body is read once; a second call cannot change its limit.
          if (options?.maxBytes !== parsedMaxBytes) {
            throw new TypeError('body() was already read with a different maxBytes');
          }
          return parsed;
        }
        parsedMaxBytes = options?.maxBytes;
        parsed = readJsonBody(request, options).catch((error) => {
          const refusal = bodyErrorResponse(error);
          throw refusal ? new BodyRefused(refusal) : error;
        });
        return parsed;
      };
      try {
        return await handler({ ...context, params, body });
      } catch (error) {
        if (!(error instanceof BodyRefused)) throw error;
        for (const [name, value] of Object.entries(entry.headers ?? {})) {
          error.response.headers.set(name, value);
        }
        return error.response;
      }
    }
    return notFound();
  }

  return { handle };
}
