import { createWorkerSentry } from '../../../shared/sentry.js';

/**
 * Every secret-bearing binding this Worker's handler accepts, in one place so
 * `withSentry` and the handler agree on the environment they are given.
 *
 * @typedef {Env & {
 *   SENTRY_DSN?: string,
 *   BLOG_GITHUB_TOKEN?: string,
 * }} PublishEnv
 */

// An email that cannot become an article is accepted rather than bounced, so
// Sentry is where it shows.
export const { createSentryOptions, captureHandledException, redact } = createWorkerSentry({
  service: 'blog-email-publish',
  trigger: 'email',
  /** @param {PublishEnv} env */
  secrets: (env) => [env.BLOG_GITHUB_TOKEN],
});
