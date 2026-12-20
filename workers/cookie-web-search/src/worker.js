import { createApiWorker } from '../../../shared/apiWorker.js';
import { bodyErrorResponse, readJsonBody } from '../../../shared/read-body.js';
import { handleSearch } from './search.js';
import { handleAsk } from './ask.js';
import { handleChat } from './chat.js';
import { getSavedViews, putSavedViews } from './savedViews.js';
import { captureHandledException, createSentryOptions } from './sentry.js';

import { configureOpenAi } from '../../../shared/openai.js';

/**
 * Routes GET /search, GET/PUT /saved-views, POST /ask and POST /chat — all
 * sharing this Worker because they share Meilisearch retrieval (queryParse/
 * meili, or Meilisearch's own conversational search for chat) and, for ask
 * and chat, the 'ai' quota. Quota is claimed inside handleAsk and handleChat,
 * not here: search never spends AI quota (Meilisearch embeds server-side),
 * and ask and chat validate their bodies first — both orderings are
 * load-bearing and match the originals.
 *
 * @param {URL} url
 * @param {Request} request
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {import('./sentry.js').SearchEnv} env
 */
async function route(url, request, sql, userId, env) {
  const segments = url.pathname.split('/').filter(Boolean);
  const resource = segments.length === 1 ? segments[0] : null;

  if (resource === 'search') {
    if (request.method !== 'GET') {
      return Response.json(
        { error: 'Method not allowed' },
        { status: 405, headers: { Allow: 'GET' } },
      );
    }
    return handleSearch(sql, userId, url, env);
  }

  if (resource === 'ask') {
    if (request.method !== 'POST') {
      return Response.json(
        { error: 'Method not allowed' },
        { status: 405, headers: { Allow: 'POST' } },
      );
    }
    let body;
    try {
      body = await readJsonBody(request);
    } catch (error) {
      const errorResponse = bodyErrorResponse(error);
      if (errorResponse) return errorResponse;
      throw error;
    }
    return handleAsk(sql, userId, body, env);
  }

  if (resource === 'chat') {
    if (request.method !== 'POST') {
      return Response.json(
        { error: 'Method not allowed' },
        { status: 405, headers: { Allow: 'POST' } },
      );
    }
    let body;
    try {
      body = await readJsonBody(request);
    } catch (error) {
      const errorResponse = bodyErrorResponse(error);
      if (errorResponse) return errorResponse;
      throw error;
    }
    return handleChat(sql, userId, body, env);
  }

  if (resource === 'saved-views') {
    if (request.method === 'GET') return getSavedViews(sql, userId);
    if (request.method !== 'PUT') {
      return Response.json(
        { error: 'Method not allowed' },
        { status: 405, headers: { Allow: 'GET, PUT', 'Cache-Control': 'private, no-store' } },
      );
    }
    let body;
    try {
      body = await readJsonBody(request);
    } catch (error) {
      const errorResponse = bodyErrorResponse(error);
      if (errorResponse) {
        errorResponse.headers.set('Cache-Control', 'private, no-store');
        return errorResponse;
      }
      throw error;
    }
    return putSavedViews(sql, userId, body);
  }

  return Response.json({ error: 'Not Found' }, { status: 404 });
}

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
        route(url, request, sql, userId, env),
  }),
);

export { Internal };
export default worker;
