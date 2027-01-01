import { createWorkerSentry } from '../../../shared/sentry.js';

/**
 * Every secret-bearing binding this Worker's handlers accept, in one place so
 * `withSentry` and the handlers agree on the environment they are given.
 *
 * @typedef {Omit<Env, 'OPENAI_API_KEY' | 'MEILISEARCH_API_KEY'> & {
 *   SENTRY_DSN?: string,
 *   AUTH0_DOMAIN?: string,
 *   AUTH0_AUDIENCE?: string,
 *   OPENAI_API_KEY?: string,
 *   OPENAI_ASK_MODEL?: string,
 *   OPENAI_CHAT_MODEL?: string,
 *   MEILISEARCH_URL?: string,
 *   MEILISEARCH_API_KEY?: string,
 *   MEILISEARCH_CHAT_API_KEY?: string,
 *   MEILISEARCH_CHAT_API_KEY_UID?: string,
 *   MEILISEARCH_CHAT_WORKSPACE?: string,
 *   GOOGLE_CLIENT_ID?: string,
 *   GOOGLE_CLIENT_SECRET?: string,
 *   GOOGLE_TOKEN_ENCRYPTION_KEY?: string,
 * }} SearchEnv
 */

export const { createSentryOptions, captureHandledException } = createWorkerSentry({
  service: 'cookie-web-search',
  /**
   * The Hyperdrive connection string carries the database password and
   * OPENAI_API_KEY is a real secret — both get scrubbed from anything that
   * reaches Sentry. Partial, because handlers (handleAsk) only declare the
   * bindings they read, and a failure on their path still has to be reported.
   *
   * @param {Partial<SearchEnv>} env
   */
  secrets: (env) => [
    env.HYPERDRIVE?.connectionString,
    env.OPENAI_API_KEY,
    env.MEILISEARCH_API_KEY,
    env.MEILISEARCH_CHAT_API_KEY,
    env.GOOGLE_CLIENT_SECRET,
    env.GOOGLE_TOKEN_ENCRYPTION_KEY,
  ],
});
