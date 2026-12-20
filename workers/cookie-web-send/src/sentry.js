import { createWorkerSentry } from '../../../shared/sentry.js';

/**
 * Every secret-bearing binding this Worker's handlers accept, in one place so
 * `withSentry` and the handlers agree on the environment they are given.
 *
 * @typedef {Env & {
 *   SENTRY_DSN?: string,
 *   AUTH0_DOMAIN?: string,
 *   AUTH0_AUDIENCE?: string,
 *   OPENAI_API_KEY?: string,
 *   RESEND_API_KEY?: string,
 *   EMAIL_FROM?: string,
 *   SCHEDULED_SEND_FLUSH_TOKEN?: string,
 *   MEILISEARCH_URL?: string,
 *   MEILISEARCH_API_KEY?: string,
 *   BLOB_READ_WRITE_TOKEN?: string,
 * }} SendEnv
 */

export const { createSentryOptions, captureHandledException } = createWorkerSentry({
  service: 'cookie-web-send',
  /**
   * The Hyperdrive connection string carries the database password, and the
   * API keys and bearer secrets below are real secrets — all get scrubbed from
   * anything that reaches Sentry.
   *
   * @param {SendEnv} env
   */
  secrets: (env) => [
    env.HYPERDRIVE.connectionString,
    env.OPENAI_API_KEY,
    env.RESEND_API_KEY,
    env.SCHEDULED_SEND_FLUSH_TOKEN,
    env.MEILISEARCH_API_KEY,
    env.BLOB_READ_WRITE_TOKEN,
  ],
});
