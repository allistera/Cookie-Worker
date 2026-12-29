import { createApiWorker } from '../../../shared/apiWorker.js';
import { allowRequest } from '../../../shared/rate-limit.js';
import { createRouter } from '../../../shared/router.js';
import { RATE_LIMIT } from './openai.js';
import { handleCommandPlan } from './commandPlan.js';
import { handleCompose } from './compose.js';
import { handleDocument } from './document.js';
import {
  DOCUMENT_CHAT_RATE_LIMIT,
  handleDocumentChat,
  MAX_CHAT_BODY_BYTES,
} from './documentChat.js';
import {
  FOLLOW_THROUGH_RATE_LIMIT,
  handleMeetingFollowThrough,
  MAX_FOLLOW_THROUGH_BODY_BYTES,
} from './meetingFollowThrough.js';
import { COVERAGE_RATE_LIMIT, handleReplyCoverage } from './replyCoverage.js';
import { handleRuleDraft } from './ruleDraft.js';
import { handleRulePreview } from './rulePreview.js';
import { handleComposeSuggest, SUGGEST_RATE_LIMIT } from './suggest.js';
import { handleSummarize } from './summarize.js';
import { captureHandledException, createSentryOptions } from './sentry.js';

import { configureOpenAi } from '../../../shared/openai.js';

// Cookie-Web's api/compose.js and api/summarize.js were separate files only
// because of Vercel's function-per-file model — they share the same auth, the
// same OPENAI_API_KEY, and the same 'ai' rate-limit scope, so here they are
// two routes on one Worker. Per-route wording matches the originals exactly.
// Document chat sends far larger prompts (a whole draft plus history) to a
// bigger model, so it has its own, lower quota instead of the 'ai' scope.
// Writing suggestions are the opposite case: small, and asked for on every
// typing pause, so they have a higher quota of their own that typing cannot
// take from the 'ai' scope.
// Reply coverage runs once per Send of a reply and likewise has its own scope.
// Meeting follow-through reads a whole document, as document chat does, and
// takes the same larger body; its scope is its own.
const ROUTES = {
  'command-plan': {
    handler: handleCommandPlan,
    scope: 'ai',
    rateLimit: RATE_LIMIT,
    notConfigured: 'AI command bar is not configured',
    unavailable: 'AI command bar is temporarily unavailable',
    tooMany: 'Too many command requests, slow down',
  },
  'document-chat': {
    handler: handleDocumentChat,
    scope: 'document-chat',
    rateLimit: DOCUMENT_CHAT_RATE_LIMIT,
    maxBytes: MAX_CHAT_BODY_BYTES,
    notConfigured: 'Document AI chat is not configured',
    unavailable: 'Document AI chat is temporarily unavailable',
    tooMany: 'Too many document AI requests, slow down',
  },
  'rule-draft': {
    handler: handleRuleDraft,
    scope: 'ai',
    rateLimit: RATE_LIMIT,
    notConfigured: 'AI rule generation is not configured',
    unavailable: 'AI rule generation is temporarily unavailable',
    tooMany: 'Too many rule generation requests, slow down',
  },
  'rule-preview': {
    handler: handleRulePreview,
    scope: 'rule-preview',
    rateLimit: { limit: 2, windowMs: 60_000 },
    notConfigured: 'AI rule preview is not configured',
    unavailable: 'AI rule preview is temporarily unavailable',
    tooMany: 'Too many AI previews. Please wait a minute and try again.',
  },
  compose: {
    handler: handleCompose,
    scope: 'ai',
    rateLimit: RATE_LIMIT,
    notConfigured: 'AI compose is not configured',
    unavailable: 'AI compose is temporarily unavailable',
    tooMany: 'Too many compose requests, slow down',
  },
  'compose-suggest': {
    handler: handleComposeSuggest,
    scope: 'compose-suggest',
    rateLimit: SUGGEST_RATE_LIMIT,
    rateLimiterBinding: /** @type {const} */ ('SUGGEST_RATE_LIMITER'),
    notConfigured: 'Writing suggestions are not configured',
    unavailable: 'Writing suggestions are temporarily unavailable',
    tooMany: 'Too many writing suggestions, slow down',
  },
  'reply-coverage': {
    handler: handleReplyCoverage,
    scope: 'reply-coverage',
    rateLimit: COVERAGE_RATE_LIMIT,
    rateLimiterBinding: /** @type {const} */ ('COVERAGE_RATE_LIMITER'),
    notConfigured: 'Reply coverage is not configured',
    unavailable: 'Reply coverage is temporarily unavailable',
    tooMany: 'Too many reply checks, slow down',
  },
  'meeting-follow-through': {
    handler: handleMeetingFollowThrough,
    scope: 'meeting-follow-through',
    rateLimit: FOLLOW_THROUGH_RATE_LIMIT,
    maxBytes: MAX_FOLLOW_THROUGH_BODY_BYTES,
    notConfigured: 'Meeting follow-through is not configured',
    unavailable: 'Meeting follow-through is temporarily unavailable',
    tooMany: 'Too many follow-through requests, slow down',
  },
  summarize: {
    handler: handleSummarize,
    scope: 'ai',
    rateLimit: RATE_LIMIT,
    notConfigured: 'AI summarization is not configured',
    unavailable: 'AI summarization is temporarily unavailable',
    tooMany: 'Too many summary requests, slow down',
  },
  document: {
    handler: handleDocument,
    scope: 'ai',
    rateLimit: RATE_LIMIT,
    notConfigured: 'AI documents are not configured',
    unavailable: 'AI documents are temporarily unavailable',
    tooMany: 'Too many document requests, slow down',
  },
};

/**
 * @typedef {{
 *   url: URL,
 *   request: Request,
 *   sql: import('postgres').Sql,
 *   userId: string,
 *   env: import('./sentry.js').AiEnv,
 * }} AiContext
 * @typedef {import('../../../shared/router.js').RouteContext<AiContext>} Context
 * @typedef {(typeof ROUTES)[keyof typeof ROUTES] & {
 *   maxBytes?: number,
 *   rateLimiterBinding?: 'SUGGEST_RATE_LIMITER' | 'COVERAGE_RATE_LIMITER',
 * }} AiRoute
 */

/**
 * @param {Context} context
 * @param {AiRoute} config
 */
async function runAiRoute({ url, sql, userId, env, body: readBody }, config) {
  if (!env.OPENAI_API_KEY) {
    return Response.json({ error: config.notConfigured }, { status: 503 });
  }

  // The body is read, and each handler validates it, before any quota is
  // claimed, so a malformed (400) or oversized (413) request does not burn a
  // request from the user's AI allowance. Handlers call claimQuota once
  // their input is known to be usable, right before the OpenAI call.
  const body = await readBody({ maxBytes: config.maxBytes });

  /** @returns {Promise<Response | null>} */
  const claimQuota = async () => {
    let allowed;
    const limiter = config.rateLimiterBinding ? env[config.rateLimiterBinding] : undefined;
    try {
      allowed = limiter
        ? (await limiter.limit({ key: userId })).success
        : await allowRequest(sql, userId, config.scope, config.rateLimit);
    } catch (err) {
      console.error(
        `POST ${url.pathname} quota enforcement failed:`,
        /** @type {Error} */ (err).message,
      );
      return Response.json({ error: config.unavailable }, { status: 503 });
    }
    return allowed ? null : Response.json({ error: config.tooMany }, { status: 429 });
  };
  return config.handler(sql, userId, body, /** @type {any} */ (env), claimQuota);
}

/** POST /<name> for every entry of ROUTES; each is POST only. */
const router = createRouter(
  Object.fromEntries(
    Object.entries(ROUTES).map(([name, config]) => [
      `POST /${name}`,
      /** @param {Context} context */ (context) => runAiRoute(context, config),
    ]),
  ),
);

const { worker } = createApiWorker({
  service: 'cookie-web-ai',
  createSentryOptions,
  captureHandledException,
  onRequest: (_request, env) => configureOpenAi(env),
  // Every AI route is a POST that spends quota and OpenAI tokens, so in
  // practice nothing here is retried; only reads (the default) would be.
  route:
    ({ url, request, env }) =>
    (sql, userId) =>
      router.handle({ url, request, sql, userId, env }),
});

export default worker;
