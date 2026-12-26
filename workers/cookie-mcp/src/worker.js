import { cacheKey, edgeCache, safeCacheMatch, safeCachePut } from '../../../shared/edge-cache.js';
import { wrapApiWorker } from '../../../shared/instrument.js';
import { notFound } from '../../../shared/router.js';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { createApi } from '../../../shared/mcpCatalog/api.js';
import { authenticate, METADATA_PATHS, protectedResourceMetadata } from './auth.js';
import { captureHandledException, createSentryOptions } from './sentry.js';
import { createServer } from './server.js';

/** @type {import('@modelcontextprotocol/server').McpHttpHandler | undefined} */
let handler;

/**
 * One handler per isolate. Its factory still builds a fresh server for every
 * request, around the caller and bindings that request's authInfo carries, so
 * nothing is shared between users; only the handler's own setup is reused.
 *
 * Default responseMode ('auto'): no tool emits progress or logging, so modern
 * responses are already a single JSON body. 'json' would say the same but
 * console.warn on construction.
 *
 */
function mcpHandler() {
  handler ??= createMcpHandler(
    ({ authInfo }) => {
      // fetch() below always supplies it; a server must never be built for
      // an unidentified caller.
      if (!authInfo?.extra) throw new Error('MCP request reached the server without a caller');
      const { caller, env } =
        /** @type {{caller: {userId: string, email: string, canWrite: boolean}, env: import('./sentry.js').McpEnv}} */ (
          authInfo.extra
        );
      return createServer(createApi(env, { userId: caller.userId, email: caller.email }), {
        canWrite: caller.canWrite,
        onUnexpected: (tool, error) => captureHandledException(tool, error, env),
        // Name, outcome and duration only: arguments and results never leave
        // the isolate.
        onToolCall: (call) => console.log(JSON.stringify({ event: 'mcp_tool', ...call })),
      });
    },
    {
      // The SDK answers its own failures and rejected requests itself; without
      // this they would leave no trace. The name only, since a rejection's
      // message can quote the request.
      onerror: (error) =>
        console.log(JSON.stringify({ event: 'mcp_handler_error', name: error?.name ?? 'Error' })),
    },
  );
  return handler;
}

const worker = {
  /**
   * @param {Request} request
   * @param {import('./sentry.js').McpEnv} env
   * @param {ExecutionContext} ctx
   */
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (METADATA_PATHS.includes(url.pathname)) {
      const isRead = request.method === 'GET' || request.method === 'HEAD';
      const cache = isRead ? edgeCache() : null;
      const key = cache ? cacheKey(`${url.origin}${url.pathname}`) : null;
      if (cache && key) {
        const cached = await safeCacheMatch(cache, key);
        if (cached) {
          return new Response(request.method === 'HEAD' ? null : cached.body, {
            status: cached.status,
            headers: cached.headers,
          });
        }
      }
      const response = Response.json(protectedResourceMetadata(env), {
        headers: { 'Cache-Control': 'public, max-age=3600', 'Access-Control-Allow-Origin': '*' },
      });
      if (cache && key) {
        await safeCachePut(cache, key, response.clone(), (promise) => ctx.waitUntil(promise));
      }
      return request.method === 'HEAD'
        ? new Response(null, { status: response.status, headers: response.headers })
        : response;
    }
    if (url.pathname !== '/mcp') return notFound();

    const caller = await authenticate(request, env, ctx);
    if (caller instanceof Response) return caller;

    try {
      // The bearer token stays here: authInfo carries the verified caller, not
      // the credential.
      return await mcpHandler().fetch(request, {
        authInfo: {
          token: '',
          clientId: '',
          scopes: [],
          extra: { caller, env },
        },
      });
    } catch (error) {
      captureHandledException('mcp', error, env);
      return Response.json({ error: 'Request failed' }, { status: 500 });
    }
  },
};

// Not createApiWorker: an MCP client is not the browser SPA, so there is no
// CORS, and authentication is the MCP OAuth flow. Only the instrumentation is
// shared.
export default wrapApiWorker('cookie-mcp', createSentryOptions, worker);
