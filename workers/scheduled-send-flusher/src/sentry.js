import { createWorkerSentry } from '../../../shared/sentry.js';

export { tagTrigger } from '../../../shared/sentry.js';

/**
 * Every secret-bearing binding this Worker's handlers accept, in one place so
 * `withSentry` and the handlers agree on the environment they are given.
 *
 * @typedef {Omit<Env, 'COOKIE_WEB_FLUSH_TOKEN' | 'HTTP_TRIGGER_TOKEN'> & {
 *   SENTRY_DSN?: string,
 *   COOKIE_WEB_FLUSH_URL?: string,
 *   COOKIE_WEB_FLUSH_TOKEN?: string,
 *   HTTP_TRIGGER_TOKEN?: string,
 * }} FlusherEnv
 */

export const { createSentryOptions, captureHandledException, redact } = createWorkerSentry({
  service: 'scheduled-send-flusher',
  /**
   * Both bearer secrets this Worker handles: Cookie-Web echoes request details
   * back in some error responses, and an upstream failure should never turn
   * into a Sentry issue containing the token that authenticated it.
   *
   * @param {FlusherEnv} env
   */
  secrets: (env) => [env.COOKIE_WEB_FLUSH_TOKEN, env.HTTP_TRIGGER_TOKEN],
});
