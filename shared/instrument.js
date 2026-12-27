// The instrumentation every HTTP Worker carries, on its own so Workers whose
// fetch handler does not follow shared/apiWorker.js (cookie-web-send,
// cookie-mcp) take only this, not the skeleton's CORS, database and
// entrypoint modules.

import * as Sentry from '@sentry/cloudflare';
import { withApplicationMetrics } from './applicationMetrics.js';
import { withHealthCheck } from './health.js';
import { withRequestMetrics } from './performance.js';
import { withResponseMetrics } from './responseMetrics.js';
import { withResolvedSecrets } from './secrets.js';
import { withSqlMetrics } from './sqlMetrics.js';

/**
 * Wraps a Worker in the instrumentation every HTTP Worker carries, outermost
 * first: Sentry, application metrics, SQL metrics, response metrics, request
 * metrics, and the public /health route. `service` names the Worker in each.
 *
 * @template {Record<string, any>} W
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
          withResponseMetrics(
            withRequestMetrics(withHealthCheck(withResolvedSecrets(worker)), service),
            service,
          ),
          service,
        ),
        service,
      ),
    )
  );
}
