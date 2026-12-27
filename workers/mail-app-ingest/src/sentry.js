import {
  captureHandledException as captureShared,
  captureHandledMessage as captureSharedMessage,
  createSentryOptions as createSharedOptions,
} from '../../../shared/sentry.js';

export { redact } from '../../../shared/sentry.js';

/**
 * @typedef {Omit<Env, 'OPENAI_API_KEY' | 'MEILISEARCH_API_KEY'> & {
 *   SENTRY_DSN?: string,
 *   OPENAI_API_KEY?: string,
 *   AI_MODEL?: string,
 *   MEILISEARCH_URL?: string,
 *   MEILISEARCH_API_KEY?: string,
 * }} IngestEnv
 */

const SERVICE = 'mail-app-ingest';

// Cloudflare's message.forward() surfaces upstream SMTP temp-fails as
// "could not send email: ... transient error (4xx): ...". The handler
// rethrows these on purpose so the sending MTA retries delivery.
const TRANSIENT_FORWARD_ERROR = /^could not send email:.*transient error \(4\d\d\)/isu;

/**
 * @param {unknown} err
 */
export function isTransientForwardError(err) {
  const text = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  return TRANSIENT_FORWARD_ERROR.test(text);
}

/**
 * Shared private-by-default options, plus the one filter specific to mail:
 * intentional rethrows for MTA retry are not crashes.
 *
 * @param {Env & {SENTRY_DSN?: string}} env
 * @returns {import('@sentry/cloudflare').CloudflareOptions}
 */
export function createSentryOptions(env) {
  return createSharedOptions({
    service: SERVICE,
    env,
    trigger: 'email',
    beforeSend(event) {
      // The handler intentionally rethrows transient forward errors so the
      // sending MTA retries; those are expected operations noise, not crashes.
      // They stay visible as forward_failed_transient structured logs.
      const unhandledTransientForward = event.exception?.values?.some(
        (value) => value.mechanism?.handled === false && isTransientForwardError(value.value ?? ''),
      );
      return unhandledTransientForward ? null : event;
    },
  });
}

/**
 * All secret-bearing values present on the ingest Worker environment so every
 * catch site scrubs the same set instead of hand-picking a subset.
 *
 * @param {Partial<IngestEnv>} env
 * @returns {(string | undefined)[]}
 */
export function ingestSecrets(env) {
  return [env.HYPERDRIVE?.connectionString, env.OPENAI_API_KEY, env.MEILISEARCH_API_KEY];
}

/**
 * Report failures that the forwarding-first handler intentionally catches.
 * The Sentry wrapper captures uncaught failures automatically.
 *
 * @param {string} operation
 * @param {unknown} err
 * @param {(string | undefined)[]} [secrets]
 * @param {Record<string, unknown>} [extra]
 */
export function captureHandledException(operation, err, secrets = [], extra = {}) {
  captureShared(SERVICE, operation, err, secrets, extra);
}

/**
 * Report a standing inbound-health condition: a stale feed, a stuck backlog, or
 * routing drift. Each condition has a fixed fingerprint, so its repeats on every
 * cron tick stay one issue.
 *
 * @param {string} condition Stable name of the condition; it becomes the fingerprint.
 * @param {string} message Fixed text; variable detail belongs in `extra`.
 * @param {Record<string, unknown>} [extra]
 */
export function captureInboundHealthIssue(condition, message, extra = {}) {
  captureSharedMessage(SERVICE, 'inbound_health', message, {
    fingerprint: [SERVICE, 'inbound_health', condition],
    extra,
  });
}

/**
 * Report a standing search-index condition: a repair backlog the sweeps are
 * not draining, or indexing tasks Meilisearch itself rejected. Same shape as
 * the inbound-health issues, under its own operation so the two stay apart.
 *
 * @param {string} condition Stable name of the condition; it becomes the fingerprint.
 * @param {string} message Fixed text; variable detail belongs in `extra`.
 * @param {Record<string, unknown>} [extra]
 */
export function captureSearchHealthIssue(condition, message, extra = {}) {
  captureSharedMessage(SERVICE, 'search_health', message, {
    fingerprint: [SERVICE, 'search_health', condition],
    extra,
  });
}

/**
 * Report a standing database condition: statements running slower than their
 * baseline, queries or lock waits that do not end, or a connection pool close
 * to its limit. Same shape as the inbound-health issues, under its own
 * operation.
 *
 * @param {string} condition Stable name of the condition; it becomes the fingerprint.
 * @param {string} message Fixed text; variable detail belongs in `extra`.
 * @param {Record<string, unknown>} [extra]
 */
export function captureDbHealthIssue(condition, message, extra = {}) {
  captureSharedMessage(SERVICE, 'db_health', message, {
    fingerprint: [SERVICE, 'db_health', condition],
    extra,
  });
}
