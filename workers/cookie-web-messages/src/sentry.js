import { createWorkerSentry } from '../../../shared/sentry.js';

/**
 * Every secret-bearing binding this Worker's handlers accept, in one place
 * so `withSentry` and the handlers agree on the environment they are given.
 *
 * @typedef {Env & {
 *   SENTRY_DSN?: string,
 *   AUTH0_DOMAIN?: string,
 *   AUTH0_AUDIENCE?: string,
 *   BLOB_READ_WRITE_TOKEN?: string,
 *   RESEND_API_KEY?: string,
 *   EMAIL_FROM?: string,
 *   MEILISEARCH_API_KEY?: string,
 *   OPENAI_API_KEY?: string,
 *   OPENAI_UNSUBSCRIBE_MODEL?: string,
 * }} MessagesEnv
 */

export const { createSentryOptions, captureHandledException } = createWorkerSentry({
  service: 'cookie-web-messages',
  /** @param {MessagesEnv} env */
  secrets: (env) => [
    env.HYPERDRIVE.connectionString,
    env.BLOB_READ_WRITE_TOKEN,
    env.RESEND_API_KEY,
    env.MEILISEARCH_API_KEY,
    env.OPENAI_API_KEY,
  ],
});
