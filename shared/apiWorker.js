// The skeleton every SPA-facing API Worker shares: answer the CORS preflight,
// authenticate the caller on a request-scoped client (withUserSql), add CORS
// to whatever comes back, and turn anything that escapes into a logged,
// reported, CORS-carrying 500. The Worker supplies only its routing and the
// few places where it genuinely differs, through the options below.
//
// wrapApiWorker is the instrumentation chain on its own, for HTTP Workers whose
// fetch handler does not follow the skeleton (cookie-web-send, cookie-mcp).

import * as Sentry from '@sentry/cloudflare';
import { withApplicationMetrics } from './applicationMetrics.js';
import { preflightResponse, withCors } from './cors.js';
import { withUserSql } from './db.js';
import { withHealthCheck } from './health.js';
import { createInternalEntrypoint } from './internal-entrypoint.js';
import { withRequestMetrics } from './performance.js';
import { withResponseMetrics } from './responseMetrics.js';
import { withSqlMetrics } from './sqlMetrics.js';

/**
 * @typedef {{
 *   HYPERDRIVE: {connectionString: string},
 *   ALLOWED_ORIGIN?: string,
 *   SENTRY_ENVIRONMENT?: string,
 *   AUTH0_DOMAIN?: string,
 *   AUTH0_AUDIENCE?: string,
 * }} ApiEnv
 */

/**
 * @template E
 * @typedef {{
 *   url: URL,
 *   request: Request,
 *   env: E,
 *   ctx: ExecutionContext,
 * }} RequestContext
 */

/**
 * @template E
 * @typedef {RequestContext<E> & {cors: (response: Response) => Response}} EarlyContext
 */

/**
 * Wraps a Worker in the instrumentation every HTTP Worker carries, outermost
 * first: Sentry, application metrics, SQL metrics, response metrics, request
 * metrics, and the public /health route. `service` names the Worker in each.
 *
 * @template W
 * @param {string} service
 * @param {(env: any) => import('@sentry/cloudflare').CloudflareOptions} createSentryOptions
 * @param {W} worker
 * @returns {W}
 */
export function wrapApiWorker(service, createSentryOptions, worker) {
  return /** @type {W} */ (
    Sentry.withSentry(
      createSentryOptions,
      withApplicationMetrics(
        withSqlMetrics(
          withResponseMetrics(withRequestMetrics(withHealthCheck(worker), service), service),
          service,
        ),
        service,
      ),
    )
  );
}

/**
 * Only idempotent requests may be retried on a dropped Hyperdrive connection:
 * a retry re-runs the route from the top.
 *
 * @param {Request} request
 */
function isRead(request) {
  return request.method === 'GET' || request.method === 'HEAD';
}

/**
 * @template {ApiEnv} E
 * @template {Record<string, Function>} H
 * @typedef {object} ApiWorkerOptions
 * @property {string} service Worker name for metrics and the health route.
 * @property {(env: E) => import('@sentry/cloudflare').CloudflareOptions} createSentryOptions
 * @property {(operation: string, err: unknown, env: E, extra?: Record<string, unknown>) => void} captureHandledException
 *   The Worker's own reporter, so failures carry its service tag and secrets list.
 * @property {(context: RequestContext<E>) => (sql: import('postgres').Sql, userId: string, attempt: number) => Promise<Response>} route
 *   Called once per request, inside the error boundary, to build the handler
 *   withUserSql runs (once per attempt) for an authenticated caller.
 * @property {(request: Request) => boolean} [retryable] Whether withUserSql
 *   may retry this request on a fresh client. Defaults to GET and HEAD.
 * @property {(request: Request, env: E, ctx: ExecutionContext) => void} [onRequest]
 *   Runs first on every request, the preflight included.
 * @property {(context: EarlyContext<E>) => Response | null | undefined | Promise<Response | null | undefined>} [beforeAuth]
 *   Routes answered without a user token. A response it returns is sent as it
 *   is (wrap it with `cors` where the browser reads it); return nothing to go
 *   on to the authenticated route.
 * @property {(error: unknown, url: URL) => Response | null | undefined} [recoverError]
 *   An expected failure answered without logging or reporting it; CORS is added.
 * @property {(url: URL) => string} [errorMessage] Body text of the 500.
 * @property {H} [handlers] Other triggers (scheduled, queue), kept as they are
 *   and wrapped with the same instrumentation.
 */

/**
 * @template {ApiEnv} E
 * @template {Record<string, Function>} [H={}]
 * @param {ApiWorkerOptions<E, H>} options
 */
export function createApiWorker({
  service,
  createSentryOptions,
  captureHandledException,
  route,
  retryable = isRead,
  onRequest,
  beforeAuth,
  recoverError,
  errorMessage = () => 'Request failed',
  handlers = /** @type {H} */ ({}),
}) {
  const worker = {
    ...handlers,
    /**
     * @param {Request} request
     * @param {E} env
     * @param {ExecutionContext} ctx
     */
    async fetch(request, env, ctx) {
      onRequest?.(request, env, ctx);
      const origin = request.headers.get('Origin');

      if (request.method === 'OPTIONS') {
        return preflightResponse(origin, env.ALLOWED_ORIGIN, env.SENTRY_ENVIRONMENT);
      }

      /** @param {Response} response */
      const cors = (response) =>
        withCors(response, origin, env.ALLOWED_ORIGIN, env.SENTRY_ENVIRONMENT);
      const url = new URL(request.url);
      try {
        if (beforeAuth) {
          const early = await beforeAuth({ url, request, env, ctx, cors });
          if (early) return early;
        }
        const response = await withUserSql(
          request,
          env,
          ctx,
          { retryable: retryable(request) },
          route({ url, request, env, ctx }),
        );
        return cors(response);
      } catch (error) {
        const recovered = recoverError?.(error, url);
        if (recovered) return cors(recovered);
        console.log(
          JSON.stringify({ event: 'request_failed', path: url.pathname, method: request.method }),
        );
        captureHandledException('fetch', error, env, {
          path: url.pathname,
          method: request.method,
        });
        return cors(Response.json({ error: errorMessage(url) }, { status: 500 }));
      }
    },
  };

  const wrapped = wrapApiWorker(service, createSentryOptions, worker);
  return {
    /** The default export: the fully wrapped handlers. */
    worker: wrapped,
    /** The service-binding-only entrypoint for cookie-mcp (shared/internal-entrypoint.js). */
    Internal: createInternalEntrypoint(wrapped),
  };
}
