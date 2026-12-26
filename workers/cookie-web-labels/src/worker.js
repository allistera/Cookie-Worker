import { createApiWorker } from '../../../shared/apiWorker.js';
import { pushInboxPing } from '../../../shared/inboxPush.js';
import { createRouter } from '../../../shared/router.js';
import { createCategory, deleteCategory, listCategories, updateCategory } from './categories.js';
import { createLabel, deleteLabel, listLabels, updateLabel } from './labels.js';
import { createRule, deleteRule, listRules, updateRule } from './labelRules.js';
import { previewRule } from './rulePreview.js';
import { captureHandledException, createSentryOptions } from './sentry.js';

/**
 * @typedef {{url: URL, request: Request, sql: import('postgres').Sql, userId: string, env: any, ctx: ExecutionContext}} LabelsContext
 * @typedef {import('../../../shared/router.js').RouteContext<LabelsContext>} Context
 */

/** @param {URL} url */
const includeCounts = (url) => url.searchParams.get('include_counts') !== 'false';

/**
 * @param {(sql: import('postgres').Sql, userId: string, body: any) => Promise<Response>} write
 * @returns {(context: Context) => Promise<Response>}
 */
const withBody =
  (write) =>
  async ({ sql, userId, body }) =>
    write(sql, userId, await body());

/**
 * @param {(sql: import('postgres').Sql, userId: string, body: any) => Promise<Response>} write
 * @returns {(context: Context) => Promise<Response>}
 */
const withBodyAndPing =
  (write) =>
  async ({ sql, userId, body, env, ctx }) => {
    const response = await write(sql, userId, await body());
    if (response.ok) ctx.waitUntil(pushInboxPing(env, userId, { op: 'UPDATE' }));
    return response;
  };

/**
 * GET/POST/PATCH/DELETE /labels, /labels/rules and /categories. Labels and
 * Categories share this metadata Worker but remain separate resources. The
 * first two are the same resources Cookie-Web's legacy api/labels.js and
 * api/_lib/label-rules.js served, previously reached only via
 * api/labels.js?resource=rules to stay under Vercel Hobby's 12-function cap.
 * That multiplexing is gone: this Worker has no such limit, so /labels/rules
 * is its own clean path.
 */
const router = createRouter(
  /** @type {import('../../../shared/router.js').RouteTable<LabelsContext>} */ ({
    'GET /labels': ({ sql, userId, url }) => listLabels(sql, userId, includeCounts(url)),
    'POST /labels': withBody(createLabel),
    'PATCH /labels': withBodyAndPing(updateLabel),
    'DELETE /labels': withBodyAndPing(deleteLabel),
    'GET /labels/rules': ({ sql, userId }) => listRules(sql, userId),
    'POST /labels/rules/preview': withBody(previewRule),
    'POST /labels/rules': withBody(createRule),
    'PATCH /labels/rules': withBody(updateRule),
    'DELETE /labels/rules': withBody(deleteRule),
    'GET /categories': ({ sql, userId, url }) => listCategories(sql, userId, includeCounts(url)),
    'POST /categories': withBody(createCategory),
    'PATCH /categories': withBody(updateCategory),
    'DELETE /categories': withBody(deleteCategory),
  }),
);

const { worker, Internal } = createApiWorker({
  service: 'cookie-web-labels',
  createSentryOptions,
  captureHandledException,
  // Reads are idempotent, so a dropped Hyperdrive connection gets one more go
  // on a fresh client. Writes are not retried.
  retryable: (request) => request.method === 'GET',
  route:
    ({ url, request, env, ctx }) =>
    (sql, userId) =>
      router.handle({ url, request, sql, userId, env, ctx }),
});

export { Internal };
export default worker;
