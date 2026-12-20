import { createApiWorker } from '../../../shared/apiWorker.js';
import { allowRequest } from '../../../shared/rate-limit.js';
import { createRouter } from '../../../shared/router.js';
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
 * @typedef {{url: URL, request: Request, sql: import('postgres').Sql, userId: string}} DraftsContext
 * @typedef {import('../../../shared/router.js').RouteContext<DraftsContext>} Context
 */

/**
 * An autosave (create or update): rate limited, then its body read.
 *
 * @param {Context} context
 * @param {(body: any) => Promise<Response>} save
 */
async function autosave({ sql, userId, body }, save) {
  const allowed = await allowRequest(sql, userId, 'drafts-autosave', AUTOSAVE_RATE_LIMIT);
  if (!allowed) {
    return Response.json({ error: 'Too many draft saves, slow down' }, { status: 429 });
  }
  return save(await body({ maxBytes: MAX_DRAFT_BODY_BYTES }));
}

/** Routes /drafts, /drafts/:id and /drafts/:id/star. */
const router = createRouter(
  /** @type {import('../../../shared/router.js').RouteTable<DraftsContext>} */ ({
    'GET /drafts': ({ sql, userId }) => listDrafts(sql, userId),
    'POST /drafts': (context) =>
      autosave(context, (body) => createDraft(context.sql, context.userId, body)),
    'DELETE /drafts': () => Response.json({ error: 'A draft id is required' }, { status: 400 }),
    'GET /drafts/:id': ({ sql, userId, params }) => getDraft(sql, userId, params.id),
    'PATCH /drafts/:id': (context) =>
      autosave(context, (body) =>
        updateDraft(context.sql, context.userId, context.params.id, body),
      ),
    'DELETE /drafts/:id': ({ sql, userId, params }) => deleteDraft(sql, userId, params.id),
    'PUT /drafts/:id/star': async ({ sql, userId, params, body }) =>
      setDraftStar(sql, userId, params.id, await body()),
  }),
);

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
      router.handle({ url, request, sql, userId }),
});

export { Internal };
export default worker;
