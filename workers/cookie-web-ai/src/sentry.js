import { sanitizeAiSpan } from './aiTracing.js';
import { createWorkerSentry } from '../../../shared/sentry.js';

/**
 * Every secret-bearing binding this Worker's handlers accept, in one place so
 * `withSentry` and the handlers agree on the environment they are given.
 *
 * @typedef {Env & {
 *   SENTRY_DSN?: string,
 *   AUTH0_DOMAIN?: string,
 *   AUTH0_AUDIENCE?: string,
 *   OPENAI_API_KEY?: string,
 *   BLOB_READ_WRITE_TOKEN?: string,
 *   OPENAI_COMPOSE_MODEL?: string,
 *   OPENAI_SUMMARY_MODEL?: string,
 *   OPENAI_DOCUMENT_MODEL?: string,
 *   OPENAI_DOCUMENT_CHAT_MODEL?: string,
 *   OPENAI_FOLLOW_THROUGH_MODEL?: string,
 * }} AiEnv
 */

export const { createSentryOptions, captureHandledException } = createWorkerSentry({
  service: 'cookie-web-ai',
  /**
   * The Hyperdrive connection string carries the database password and
   * the model and storage keys are secrets. Scrub them from anything that
   * reaches Sentry.
   *
   * @param {AiEnv} env
   */
  secrets: (env) => [
    env.HYPERDRIVE.connectionString,
    env.OPENAI_API_KEY,
    env.BLOB_READ_WRITE_TOKEN,
  ],
  // The only Worker that traces: AI spans, scrubbed by sanitizeAiSpan, with no
  // trace headers added to outgoing requests.
  overrides: {
    tracesSampleRate: 1,
    tracePropagationTargets: [],
    beforeSendSpan: sanitizeAiSpan,
  },
});
