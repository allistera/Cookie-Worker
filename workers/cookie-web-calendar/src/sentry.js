import { createWorkerSentry } from '../../../shared/sentry.js';

/**
 * Every secret-bearing binding this Worker's handlers accept, in one place so
 * `withSentry` and the handlers agree on the environment they are given.
 *
 * @typedef {Omit<Env, 'OPENAI_API_KEY'> & {
 *   SENTRY_DSN?: string,
 *   AUTH0_DOMAIN?: string,
 *   AUTH0_AUDIENCE?: string,
 *   OPENAI_API_KEY?: string,
 *   OPENAI_CALENDAR_MODEL?: string,
 *   CALENDAR_SUBSCRIPTION_ALLOWLIST?: string,
 *   GOOGLE_CLIENT_ID?: string,
 *   GOOGLE_CLIENT_SECRET?: string,
 *   GOOGLE_TOKEN_ENCRYPTION_KEY?: string,
 * }} CalendarEnv
 */

export const { createSentryOptions, captureHandledException } = createWorkerSentry({
  service: 'cookie-web-calendar',
  /**
   * The Hyperdrive connection string carries the database password;
   * OPENAI_API_KEY, the Google OAuth client secret and the key that encrypts
   * stored Google tokens are real secrets — all get scrubbed from anything that
   * reaches Sentry.
   *
   * @param {CalendarEnv} env
   */
  secrets: (env) => [
    env.HYPERDRIVE.connectionString,
    env.OPENAI_API_KEY,
    env.GOOGLE_CLIENT_SECRET,
    env.GOOGLE_TOKEN_ENCRYPTION_KEY,
  ],
});
