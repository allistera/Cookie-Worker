import { createWorkerSentry } from '../../../shared/sentry.js';

export { tagTrigger } from '../../../shared/sentry.js';

/**
 * Every secret-bearing binding this Worker's handlers accept, in one place so
 * `withSentry` and the handlers agree on the environment they are given.
 *
 * @typedef {Omit<Env, 'OPENAI_API_KEY' | 'HTTP_TRIGGER_TOKEN'> & {
 *   SENTRY_DSN?: string,
 *   OPENAI_API_KEY?: string,
 *   GITHUB_API_TOKEN?: string,
 *   PRODUCT_HUNT_TOKEN?: string,
 *   HTTP_TRIGGER_TOKEN?: string,
 * }} EnricherEnv
 */

export const { createSentryOptions, captureHandledException, redact } = createWorkerSentry({
  service: 'data-enricher',
  /**
   * Everything this Worker holds that must never reach a log line or Sentry:
   * the Hyperdrive connection string carries the database password, and a
   * failing upstream call happily echoes the token it was given back at us.
   *
   * @param {EnricherEnv} env
   */
  secrets: (env) => [
    env.HYPERDRIVE.connectionString,
    env.OPENAI_API_KEY,
    env.GITHUB_API_TOKEN,
    env.PRODUCT_HUNT_TOKEN,
    env.HTTP_TRIGGER_TOKEN,
  ],
});
