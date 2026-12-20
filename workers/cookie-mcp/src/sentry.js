import { createWorkerSentry } from '../../../shared/sentry.js';

/**
 * Every secret-bearing binding this Worker's handlers accept, in one place so
 * `withSentry` and the handlers agree on the environment they are given.
 *
 * @typedef {Env & {
 *   SENTRY_DSN?: string,
 *   AUTH0_DOMAIN?: string,
 *   AUTH0_AUDIENCE?: string,
 *   MCP_RESOURCE?: string,
 * }} McpEnv
 */

export const { createSentryOptions, captureHandledException } = createWorkerSentry({
  service: 'cookie-mcp',
  /**
   * Auth0's domain/audience and the MCP resource are public identifiers, but
   * the Hyperdrive connection string carries the database password, so it still
   * gets scrubbed like every other Worker's does. Callers never pass tool
   * arguments or results as `extra`.
   *
   * @param {McpEnv} env
   */
  secrets: (env) => [env.HYPERDRIVE.connectionString],
});
