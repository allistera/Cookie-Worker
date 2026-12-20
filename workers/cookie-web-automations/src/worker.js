import { createApiWorker } from '../../../shared/apiWorker.js';
import { createSql } from '../../../shared/db.js';
import { bodyErrorResponse, readJsonBody } from '../../../shared/read-body.js';
import {
  createAutomation,
  deleteAutomation,
  getRun,
  listAutomations,
  listRuns,
  runAutomationNow,
  updateAutomation,
} from './automations.js';
import {
  deleteConnection,
  finishOauth,
  getConnection,
  listConnections,
  saveToken,
  startOauth,
} from './mcpConnections.js';
import { runDueAutomations } from './runner.js';
import { captureHandledException, createSentryOptions, tagTrigger } from './sentry.js';

const SERVICE = 'cookie-web-automations';

/**
 * The bindings a run uses. Wrangler types a service binding as a plain
 * fetcher; the entrypoint's `call` method is declared in jobTools.js.
 *
 * @param {import('./sentry.js').AutomationsEnv} env
 * @returns {import('./runner.js').RunnerEnv}
 */
function runnerEnv(env) {
  return /** @type {import('./runner.js').RunnerEnv} */ (/** @type {unknown} */ (env));
}

/** @param {string} allow */
function methodNotAllowed(allow) {
  return Response.json({ error: 'Method not allowed' }, { status: 405, headers: { Allow: allow } });
}

/**
 * A request's JSON object, or the response that refuses anything else.
 *
 * @param {Request} request
 * @returns {Promise<{body: any, refusal?: undefined} | {refusal: Response, body?: undefined}>}
 */
async function readObject(request) {
  let body;
  try {
    body = await readJsonBody(request);
  } catch (error) {
    const refusal = bodyErrorResponse(error);
    if (refusal) return { refusal };
    throw error;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { refusal: Response.json({ error: 'Expected a JSON object' }, { status: 400 }) };
  }
  return { body };
}

const MCP_ROUTES = /** @type {Record<string, string[]>} */ ({
  '/mcp-connections': ['GET', 'PUT', 'DELETE'],
  '/mcp-connections/oauth/start': ['POST'],
  '/mcp-connections/oauth/finish': ['POST'],
});

/**
 * @param {URL} url
 * @param {Request} request
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {import('./sentry.js').AutomationsEnv} env
 * @param {import('./runner.js').Report} report
 */
async function routeMcpConnections(url, request, sql, userId, env, report) {
  const { pathname } = url;
  const { method } = request;
  const allowed = MCP_ROUTES[pathname];
  if (!allowed.includes(method)) return methodNotAllowed(allowed.join(', '));
  const now = new Date();
  if (method === 'GET') {
    const server = url.searchParams.get('server');
    return server === null
      ? listConnections(sql, userId)
      : getConnection(sql, userId, server, env, now);
  }
  const { body, refusal } = await readObject(request);
  if (refusal) return refusal;
  if (pathname === '/mcp-connections/oauth/start') {
    return startOauth(sql, userId, body, env, now, report);
  }
  if (pathname === '/mcp-connections/oauth/finish') {
    return finishOauth(sql, userId, body, env, now, report);
  }
  return method === 'PUT'
    ? saveToken(sql, userId, body, env, now)
    : deleteConnection(sql, userId, body);
}

/**
 * @param {URL} url
 * @param {Request} request
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {import('./sentry.js').AutomationsEnv} env
 */
async function route(url, request, sql, userId, env) {
  const { pathname } = url;
  const { method } = request;
  const report = (
    /** @type {string} */ operation,
    /** @type {unknown} */ error,
    /** @type {Record<string, unknown>} */ extra = {},
  ) => captureHandledException(operation, error, env, extra);
  if (Object.hasOwn(MCP_ROUTES, pathname)) {
    return routeMcpConnections(url, request, sql, userId, env, report);
  }
  if (pathname === '/automation-runs') {
    if (method !== 'GET') return methodNotAllowed('GET');
    const id = url.searchParams.get('id');
    return id === null ? listRuns(sql, userId) : getRun(sql, userId, id);
  }
  if (pathname !== '/automations' && pathname !== '/automations/run') {
    return Response.json({ error: 'Not Found' }, { status: 404 });
  }
  if (pathname === '/automations' && method === 'GET') {
    return listAutomations(sql, userId, env, new Date(), report);
  }
  const allowed = pathname === '/automations' ? ['POST', 'PATCH', 'DELETE'] : ['POST'];
  if (!allowed.includes(method)) {
    return methodNotAllowed(pathname === '/automations' ? 'GET, POST, PATCH, DELETE' : 'POST');
  }

  const { body, refusal } = await readObject(request);
  if (refusal) return refusal;
  const now = new Date();
  if (pathname === '/automations/run') {
    return runAutomationNow(sql, userId, body, runnerEnv(env), now, report);
  }
  if (method === 'POST') return createAutomation(sql, userId, body, now);
  if (method === 'PATCH') return updateAutomation(sql, userId, body, now);
  return deleteAutomation(sql, userId, body);
}

const { worker } = createApiWorker({
  service: SERVICE,
  createSentryOptions,
  captureHandledException,
  onRequest: () => tagTrigger('http'),
  // Reads (the default) are idempotent, so a dropped Hyperdrive connection
  // gets one more go on a fresh client. Writes are not retried.
  route:
    ({ url, request, env }) =>
    (sql, userId) =>
      route(url, request, sql, userId, env),
  handlers: {
    /**
     * The cron tick: runs every automation whose schedule has come due.
     *
     * @param {ScheduledController} controller
     * @param {import('./sentry.js').AutomationsEnv} env
     * @param {ExecutionContext} ctx
     */
    async scheduled(controller, env, ctx) {
      tagTrigger('scheduled');
      const sql = createSql(env.HYPERDRIVE.connectionString);
      ctx.waitUntil(
        runDueAutomations(
          sql,
          runnerEnv(env),
          new Date(controller.scheduledTime),
          (operation, error, extra) => captureHandledException(operation, error, env, extra),
          2,
        )
          .catch((error) => captureHandledException('scheduled', error, env))
          .finally(() => sql.end({ timeout: 2 }).catch(() => undefined)),
      );
    },
  },
});

export default worker;
