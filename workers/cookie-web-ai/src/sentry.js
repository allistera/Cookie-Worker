import { sanitizeAiSpan } from './aiTracing.js';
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
 *   OPENAI_COMPOSE_MODEL?: string,
 *   OPENAI_SUMMARY_MODEL?: string,
 *   OPENAI_DOCUMENT_MODEL?: string,
 *   OPENAI_DOCUMENT_CHAT_MODEL?: string,
 *   OPENAI_FOLLOW_THROUGH_MODEL?: string,
 *   GOOGLE_CLIENT_ID?: string,
 *   GOOGLE_CLIENT_SECRET?: string,
 *   GOOGLE_TOKEN_ENCRYPTION_KEY?: string,
 * }} AiEnv
 */

export const { createSentryOptions, captureHandledException } = createWorkerSentry({
  service: 'cookie-web-ai',
  /**
   * The Hyperdrive connection string carries the database password and
   * the model key is a secret. Google Calendar client secret and token
   * encryption key are also secrets when command-plan reads Google busy
   * time. Scrub them from anything that reaches Sentry.
   *
   * @param {AiEnv} env
   */
  secrets: (env) => [
    env.HYPERDRIVE.connectionString,
    env.OPENAI_API_KEY,
    env.GOOGLE_CLIENT_SECRET,
    env.GOOGLE_TOKEN_ENCRYPTION_KEY,
  ],
  // The only Worker that traces: AI spans, scrubbed by sanitizeAiSpan, with no
  // trace headers added to outgoing requests.
  overrides: {
    tracesSampleRate: 1,
    tracePropagationTargets: [],
    beforeSendSpan: sanitizeAiSpan,
  },
});
