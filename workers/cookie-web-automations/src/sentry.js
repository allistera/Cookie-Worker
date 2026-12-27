import { createWorkerSentry } from '../../../shared/sentry.js';

export { tagTrigger } from '../../../shared/sentry.js';

/**
 * Every secret-bearing binding this Worker's handlers accept, in one place so
 * `withSentry` and the handlers agree on the environment they are given.
 *
 * @typedef {Omit<Env, 'OPENAI_API_KEY'> & {
 *   SENTRY_DSN?: string,
 *   OPENAI_API_KEY?: string,
 *   OPENAI_AUTOMATION_MODEL?: string,
 *   MCP_TOKEN_ENCRYPTION_KEY?: string,
 *   AUTH0_DOMAIN?: string,
 *   AUTH0_AUDIENCE?: string,
 * }} AutomationsEnv
 */

export const { createSentryOptions, captureHandledException } = createWorkerSentry({
  service: 'cookie-web-automations',
  /**
   * Scrub the Hyperdrive connection string (database password), OpenAI API key,
   * and MCP token encryption key from any captured report.
   *
   * @param {AutomationsEnv} env
   */
  secrets: (env) => [
    env.HYPERDRIVE.connectionString,
    env.OPENAI_API_KEY,
    env.MCP_TOKEN_ENCRYPTION_KEY,
  ],
});
