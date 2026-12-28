import { createApiWorker } from '../../../shared/apiWorker.js';
import { createSql, endSql } from '../../../shared/db.js';
import { createRouter } from '../../../shared/router.js';
import {
  createAutomation,
  deleteAutomation,
  dryRunAutomation,
  getRun,
  listAutomationRuns,
  listAutomations,
  listRuns,
  runAutomationNow,
  updateAutomation,
} from './automations.js';
import {
  createCustomServer,
  deleteConnection,
  deleteCustomServer,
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

/**
 * @typedef {{
 *   url: URL,
 *   request: Request,
 *   sql: import('postgres').Sql,
 *   userId: string,
 *   env: import('./sentry.js').AutomationsEnv,
 *   report: import('./runner.js').Report,
 * }} AutomationsContext
 * @typedef {import('../../../shared/router.js').RouteContext<AutomationsContext>} Context
 */

/**
 * A handler for a JSON object body; anything else is refused with a 400.
 * `now` is read once the body is in.
 *
 * @param {(context: Context, body: any, now: Date) => Promise<Response>} handle
 * @returns {(context: Context) => Promise<Response>}
 */
const withObject = (handle) => async (context) => {
  const body = await context.body();
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return Response.json({ error: 'Expected a JSON object' }, { status: 400 });
  }
  return handle(context, body, new Date());
};

/**
 * /automations (GET/POST/PATCH/DELETE), POST /automations/run, GET
 * /automation-runs, and the MCP connections under /mcp-connections. Paths
 * are compared exactly: a trailing slash is a different, unknown path.
 */
const router = createRouter(
  /** @type {import('../../../shared/router.js').RouteTable<AutomationsContext>} */ ({
    'GET /mcp-connections': ({ sql, userId, url, env }) => {
      const server = url.searchParams.get('server');
      return server === null
        ? listConnections(sql, userId)
        : getConnection(sql, userId, server, env, new Date());
    },
    'PUT /mcp-connections': withObject(({ sql, userId, env }, body, now) =>
      saveToken(sql, userId, body, env, now),
    ),
    'DELETE /mcp-connections': withObject(({ sql, userId }, body) =>
      deleteConnection(sql, userId, body),
    ),
    'POST /mcp-connections/custom': withObject(({ sql, userId, env }, body, now) =>
      createCustomServer(sql, userId, body, env, now),
    ),
    'DELETE /mcp-connections/custom': withObject(({ sql, userId }, body) =>
      deleteCustomServer(sql, userId, body),
    ),
    'POST /mcp-connections/oauth/start': withObject(({ sql, userId, env, report }, body, now) =>
      startOauth(sql, userId, body, env, now, report),
    ),
    'POST /mcp-connections/oauth/finish': withObject(({ sql, userId, env, report }, body, now) =>
      finishOauth(sql, userId, body, env, now, report),
    ),
    'GET /automation-runs': ({ sql, userId, url }) => {
      const id = url.searchParams.get('id');
      if (id !== null) return getRun(sql, userId, id);
      const automationId = url.searchParams.get('automationId');
      return automationId === null
        ? listRuns(sql, userId)
        : listAutomationRuns(sql, userId, automationId);
    },
    'GET /automations': ({ sql, userId, env, report }) =>
      listAutomations(sql, userId, env, new Date(), report),
    'POST /automations': withObject(({ sql, userId }, body, now) =>
      createAutomation(sql, userId, body, now),
    ),
    'PATCH /automations': withObject(({ sql, userId }, body, now) =>
      updateAutomation(sql, userId, body, now),
    ),
    'DELETE /automations': withObject(({ sql, userId }, body) =>
      deleteAutomation(sql, userId, body),
    ),
    'POST /automations/run': withObject(({ sql, userId, env, report }, body, now) =>
      runAutomationNow(sql, userId, body, runnerEnv(env), now, report),
    ),
    'POST /automations/dry-run': withObject(({ sql, userId, env, report }, body, now) =>
      dryRunAutomation(sql, userId, body, runnerEnv(env), now, report),
    ),
  }),
  { strict: true },
);

/**
 * @param {URL} url
 * @param {Request} request
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {import('./sentry.js').AutomationsEnv} env
 */
function route(url, request, sql, userId, env) {
  /** @type {import('./runner.js').Report} */
  const report = (operation, error, extra = {}) =>
    captureHandledException(operation, error, env, extra);
  return router.handle({ url, request, sql, userId, env, report });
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
          .finally(() => endSql(sql)),
      );
    },
  },
});

export default worker;
