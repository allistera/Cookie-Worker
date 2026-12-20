import { createApiWorker } from '../../../shared/apiWorker.js';
import { createSql } from '../../../shared/db.js';
import { clientIp, handlePixel, handleStatus } from './readReceipts.js';
import { captureHandledException, createSentryOptions } from './sentry.js';

const { worker } = createApiWorker({
  service: 'cookie-web-receipts',
  createSentryOptions,
  captureHandledException,
  // A status read is idempotent, so a dropped Hyperdrive connection gets one
  // more go on a fresh client. Only GET reaches it.
  retryable: () => true,
  /**
   * Routes GET /read-receipts — the same endpoint Cookie-Web's
   * api/read-receipts.js served, with the same split personality:
   * `?token=` is the unauthenticated tracking pixel embedded in sent mail
   * (auth MUST NOT run — recipients hold no token, and the response must be
   * identical either way), while `?messageIds=` is the SPA's authenticated
   * receipt-status read.
   */
  beforeAuth: ({ url, request, env, ctx, cors }) => {
    if (url.pathname !== '/read-receipts') {
      return cors(Response.json({ error: 'Not Found' }, { status: 404 }));
    }
    if (request.method !== 'GET') {
      return cors(
        Response.json({ error: 'Method not allowed' }, { status: 405, headers: { Allow: 'GET' } }),
      );
    }

    const token = url.searchParams.get('token');
    if (token !== null) {
      // The pixel needs no CORS: email clients load it as an image, and the
      // response never varies, so there is nothing to gate on Origin. The
      // open is recorded after the image is sent, on a client of its own.
      return handlePixel(
        () => createSql(env.HYPERDRIVE.connectionString),
        token,
        clientIp(request),
        ctx,
      );
    }
    return null;
  },
  route:
    ({ url }) =>
    (sql, userId) =>
      handleStatus(sql, userId, url),
});

export default worker;
