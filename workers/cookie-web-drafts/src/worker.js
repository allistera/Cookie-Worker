import { createApiWorker } from '../../../shared/apiWorker.js';
import { allowRequest } from '../../../shared/rate-limit.js';
import { bodyErrorResponse, readJsonBody } from '../../../shared/read-body.js';
import {
  createDraft,
  deleteDraft,
  getDraft,
  listDrafts,
  setDraftStar,
  updateDraft,
} from './drafts.js';
import { captureHandledException, createSentryOptions } from './sentry.js';

// Autosave is a write per ~800ms of typing pause, per open composer. This is
// deliberately generous enough never to interrupt real writing, and low enough
// that a stuck client cannot rewrite the same row without bound.
const AUTOSAVE_RATE_LIMIT = { limit: 120, windowMs: 60_000 };

// A draft body carries the whole composed message, so the shared 64KB default
// is too small: MAX_OUTBOUND_HTML_BYTES alone is 200KB.
const MAX_DRAFT_BODY_BYTES = 400 * 1024;

/**
 * Routes /drafts, /drafts/:id and /drafts/:id/star.
 *
 * @param {URL} url
 * @param {Request} request
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 */
async function route(url, request, sql, userId) {
  const segments = url.pathname.split('/').filter(Boolean);
  const isStar = segments.length === 3 && segments[2] === 'star';
  if (segments[0] !== 'drafts' || (segments.length > 2 && !isStar)) {
    return Response.json({ error: 'Not Found' }, { status: 404 });
  }
  const id = segments[1] ?? null;

  if (isStar) {
    if (request.method !== 'PUT') {
      return Response.json(
        { error: 'Method not allowed' },
        { status: 405, headers: { Allow: 'PUT' } },
      );
    }
    let star;
    try {
      star = await readJsonBody(request);
    } catch (error) {
      const errorResponse = bodyErrorResponse(error);
      if (errorResponse) return errorResponse;
      throw error;
    }
    return setDraftStar(sql, userId, id, star);
  }

  if (request.method === 'GET') {
    return id ? getDraft(sql, userId, id) : listDrafts(sql, userId);
  }
  if (request.method === 'DELETE') {
    if (!id) {
      return Response.json({ error: 'A draft id is required' }, { status: 400 });
    }
    return deleteDraft(sql, userId, id);
  }

  const isCreate = request.method === 'POST' && !id;
  const isUpdate = request.method === 'PATCH' && id;
  if (!isCreate && !isUpdate) {
    return Response.json(
      { error: 'Method not allowed' },
      { status: 405, headers: { Allow: 'GET, POST, PATCH, DELETE' } },
    );
  }

  const allowed = await allowRequest(sql, userId, 'drafts-autosave', AUTOSAVE_RATE_LIMIT);
  if (!allowed) {
    return Response.json({ error: 'Too many draft saves, slow down' }, { status: 429 });
  }

  let body;
  try {
    body = await readJsonBody(request, { maxBytes: MAX_DRAFT_BODY_BYTES });
  } catch (error) {
    const errorResponse = bodyErrorResponse(error);
    if (errorResponse) return errorResponse;
    throw error;
  }

  return isCreate ? createDraft(sql, userId, body) : updateDraft(sql, userId, id, body);
}

const { worker, Internal } = createApiWorker({
  service: 'cookie-web-drafts',
  createSentryOptions,
  captureHandledException,
  // Reads are idempotent, so a dropped Hyperdrive connection gets one more go
  // on a fresh client. Writes are not retried since PATCH autosave would
  // double-count its rate-limit counter.
  retryable: (request) => request.method === 'GET',
  route:
    ({ url, request }) =>
    (sql, userId) =>
      route(url, request, sql, userId),
});

export { Internal };
export default worker;
