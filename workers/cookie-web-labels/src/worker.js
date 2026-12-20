import { createApiWorker } from '../../../shared/apiWorker.js';
import { bodyErrorResponse, readJsonBody } from '../../../shared/read-body.js';
import { createCategory, deleteCategory, listCategories, updateCategory } from './categories.js';
import { createLabel, deleteLabel, listLabels, updateLabel } from './labels.js';
import { createRule, deleteRule, listRules, updateRule } from './labelRules.js';
import { captureHandledException, createSentryOptions } from './sentry.js';

const LABEL_HANDLERS = { POST: createLabel, PATCH: updateLabel, DELETE: deleteLabel };
const CATEGORY_HANDLERS = {
  POST: createCategory,
  PATCH: updateCategory,
  DELETE: deleteCategory,
};
const RULE_HANDLERS = { POST: createRule, PATCH: updateRule, DELETE: deleteRule };

/**
 * Routes GET/POST/PATCH/DELETE /labels, /labels/rules and /categories. Labels
 * and Categories share this metadata Worker but remain separate resources.
 * The first two are the same resources Cookie-Web's legacy api/labels.js and
 * api/_lib/label-rules.js served,
 * previously reached only via api/labels.js?resource=rules to stay under
 * Vercel Hobby's 12-function cap. That multiplexing is gone: this Worker has
 * no such limit, so /labels/rules is its own clean path.
 *
 * @param {URL} url
 * @param {Request} request
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 */
async function route(url, request, sql, userId) {
  const segments = url.pathname.split('/').filter(Boolean);
  const isCategories = segments.length === 1 && segments[0] === 'categories';
  const isRules = segments.length === 2 && segments[1] === 'rules';
  const isLabels = segments.length === 1 || isRules;
  if (!isCategories && (segments[0] !== 'labels' || !isLabels)) {
    return Response.json({ error: 'Not Found' }, { status: 404 });
  }

  if (request.method === 'GET') {
    const includeCounts = url.searchParams.get('include_counts') !== 'false';
    if (isCategories) return listCategories(sql, userId, includeCounts);
    return isRules ? listRules(sql, userId) : listLabels(sql, userId, includeCounts);
  }

  const handlers = isCategories ? CATEGORY_HANDLERS : isRules ? RULE_HANDLERS : LABEL_HANDLERS;
  const handler = handlers[/** @type {keyof typeof handlers} */ (request.method)];
  if (!handler) {
    return Response.json(
      { error: 'Method not allowed' },
      { status: 405, headers: { Allow: 'GET, POST, PATCH, DELETE' } },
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
  return handler(sql, userId, body);
}

const { worker, Internal } = createApiWorker({
  service: 'cookie-web-labels',
  createSentryOptions,
  captureHandledException,
  // Reads are idempotent, so a dropped Hyperdrive connection gets one more go
  // on a fresh client. Writes are not retried.
  retryable: (request) => request.method === 'GET',
  route:
    ({ url, request }) =>
    (sql, userId) =>
      route(url, request, sql, userId),
});

export { Internal };
export default worker;
