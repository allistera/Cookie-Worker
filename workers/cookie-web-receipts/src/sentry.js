import { createWorkerSentry } from '../../../shared/sentry.js';

/**
 * Every secret-bearing binding this Worker's handlers accept, in one place so
 * `withSentry` and the handlers agree on the environment they are given.
 *
 * @typedef {Env & {
 *   SENTRY_DSN?: string,
 *   AUTH0_DOMAIN?: string,
 *   AUTH0_AUDIENCE?: string,
 * }} ReceiptsEnv
 */

export const { createSentryOptions, captureHandledException } = createWorkerSentry({
  service: 'cookie-web-receipts',
  /**
   * Nothing this Worker holds is secret in the message-content sense (Auth0's
   * domain/audience are public identifiers, already shipped in Cookie-Web's own
   * client bundle), but the Hyperdrive connection string carries the database
   * password, so it still gets scrubbed like every other Worker's does.
   *
   * @param {ReceiptsEnv} env
   */
  secrets: (env) => [env.HYPERDRIVE.connectionString],
});
