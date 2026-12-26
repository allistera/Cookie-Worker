import { createWorkerSentry } from '../../../shared/sentry.js';

/**
 * Every secret-bearing binding this Worker's handlers accept, in one place
 * so `withSentry` and the handlers agree on the environment they are given.
 *
 * @typedef {Omit<Env, 'OPENAI_API_KEY' | 'MEILISEARCH_API_KEY'> & {
 *   SENTRY_DSN?: string,
 *   AUTH0_DOMAIN?: string,
 *   AUTH0_AUDIENCE?: string,
 *   EMAIL?: SendEmail,
 *   EMAIL_FROM?: string,
 *   MEILISEARCH_API_KEY?: string,
 *   OPENAI_API_KEY?: string,
 *   OPENAI_UNSUBSCRIBE_MODEL?: string,
 * }} MessagesEnv
 */

export const { createSentryOptions, captureHandledException } = createWorkerSentry({
  service: 'cookie-web-messages',
  /** @param {MessagesEnv} env */
  secrets: (env) => [env.HYPERDRIVE.connectionString, env.MEILISEARCH_API_KEY, env.OPENAI_API_KEY],
});
