import { createApiWorker } from '../../../shared/apiWorker.js';
import { createRouter } from '../../../shared/router.js';
import { handleSearch } from './search.js';
import { handleAsk } from './ask.js';
import { handleChat } from './chat.js';
import { getSavedViews, putSavedViews } from './savedViews.js';
import { spaceRoutes } from './spaces.js';
import { handleTimeline } from './timeline.js';
import { captureHandledException, createSentryOptions } from './sentry.js';

import { configureOpenAi } from '../../../shared/openai.js';

/**
 * @typedef {{
 *   url: URL,
 *   request: Request,
 *   sql: import('postgres').Sql,
 *   userId: string,
 *   env: import('./sentry.js').SearchEnv,
 * }} SearchContext
 */

/**
 * GET /search, GET /timeline, GET/PUT /saved-views, POST /ask and POST /chat — all sharing
 * this Worker because they share Meilisearch retrieval (queryParse/meili, or
 * Meilisearch's own conversational search for chat) and, for ask and chat,
 * the 'ai' quota. Quota is claimed inside handleAsk and handleChat, not here:
 * search never spends AI quota (Meilisearch embeds server-side), and ask and
 * chat validate their bodies first — both orderings are load-bearing and
 * match the originals. Saved views are never cached, refusals included.
 */
const router = createRouter(
  /** @type {import('../../../shared/router.js').RouteTable<SearchContext>} */ ({
    ...spaceRoutes,
    'GET /search': ({ sql, userId, url, env }) => handleSearch(sql, userId, url, env),
    'POST /ask': async ({ sql, userId, env, body }) => handleAsk(sql, userId, await body(), env),
    'POST /chat': async ({ sql, userId, env, body }) => handleChat(sql, userId, await body(), env),
    'GET /timeline': ({ sql, userId, url }) => handleTimeline(sql, userId, url),
    '/saved-views': {
      methods: {
        GET: ({ sql, userId }) => getSavedViews(sql, userId),
        PUT: async ({ sql, userId, body }) => putSavedViews(sql, userId, await body()),
      },
      headers: { 'Cache-Control': 'private, no-store' },
    },
  }),
);

// Typed explicitly: the reporter accepts a partial environment (see sentry.js),
// which on its own would not tell the skeleton which environment routes get.
const { worker, Internal } = createApiWorker(
  /** @type {import('../../../shared/apiWorker.js').ApiWorkerOptions<import('./sentry.js').SearchEnv, {}>} */ ({
    service: 'cookie-web-search',
    createSentryOptions,
    captureHandledException,
    onRequest: (_request, env) => configureOpenAi(env),
    // Reads (the default) are idempotent, so a dropped Hyperdrive connection
    // gets one more go on a fresh client. Writes (and /ask, which spends AI
    // quota) are not retried.
    route:
      ({ url, request, env }) =>
      (sql, userId) =>
        router.handle({ url, request, sql, userId, env }),
  }),
);

export { Internal };
export default worker;
