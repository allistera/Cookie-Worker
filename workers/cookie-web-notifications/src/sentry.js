import { createWorkerSentry } from '../../../shared/sentry.js';

/**
 * Every secret-bearing binding this Worker's handlers accept, in one place so
 * `withSentry` and the handlers agree on the environment they are given.
 *
 * @typedef {Env & {
 *   SENTRY_DSN?: string,
 *   AUTH0_DOMAIN?: string,
 *   AUTH0_AUDIENCE?: string,
 *   NTFY_TOKEN_ENCRYPTION_KEY?: string,
 * }} NotificationsEnv
 */

export const { createSentryOptions, captureHandledException } = createWorkerSentry({
  service: 'cookie-web-notifications',
  /**
   * Auth0's domain/audience are public identifiers, already shipped in
   * Cookie-Web's own client bundle, but the Hyperdrive connection string
   * carries the database password and NTFY_TOKEN_ENCRYPTION_KEY unlocks every
   * stored ntfy access token, so both get scrubbed like every other Worker's.
   *
   * @param {NotificationsEnv} env
   */
  secrets: (env) => [env.HYPERDRIVE.connectionString, env.NTFY_TOKEN_ENCRYPTION_KEY],
});
