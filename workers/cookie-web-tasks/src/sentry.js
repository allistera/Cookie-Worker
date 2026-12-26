import { createWorkerSentry } from '../../../shared/sentry.js';

export { tagTrigger } from '../../../shared/sentry.js';

/**
 * Every secret-bearing binding this Worker's handlers accept, in one place
 * so `withSentry` and the handlers agree on the environment they are given.
 *
 * @typedef {Omit<Env, 'OPENAI_API_KEY' | 'MEILISEARCH_API_KEY' | 'ENRICHER_TRIGGER_TOKEN'> & {
 *   SENTRY_DSN?: string,
 *   AUTH0_DOMAIN?: string,
 *   AUTH0_AUDIENCE?: string,
 *   OPENAI_API_KEY?: string,
 *   ENRICHER_TRIGGER_TOKEN?: string,
 *   OWNER_EMAIL?: string,
 *   TODOIST_TOKEN_ENCRYPTION_KEY?: string,
 *   FILES?: R2Bucket,
 * }} TasksEnv
 */

export const { createSentryOptions, captureHandledException } = createWorkerSentry({
  service: 'cookie-web-tasks',
  /** @param {TasksEnv} env */
  secrets: (env) => [
    env.HYPERDRIVE.connectionString,
    env.OPENAI_API_KEY,
    env.ENRICHER_TRIGGER_TOKEN,
    env.TODOIST_TOKEN_ENCRYPTION_KEY,
  ],
});
