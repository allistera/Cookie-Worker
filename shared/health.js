import { methodNotAllowed } from './router.js';

// Public liveness only: aggregate readiness probes dependencies separately.
// `commit` is what scripts/deploy.mjs deployed; Cookie-Web's release waits for
// the one it needs. Preserve every other handler/trigger on the worker.
export function withHealthCheck(worker) {
  return {
    ...worker,
    async fetch(request, env, ctx) {
      if (new URL(request.url).pathname !== '/health') return worker.fetch(request, env, ctx);
      const headers = { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' };
      if (request.method === 'GET') {
        return Response.json({ status: 'ok', commit: env.DEPLOYED_COMMIT }, { headers });
      }
      if (request.method === 'HEAD') return new Response(null, { status: 200, headers });
      return methodNotAllowed('GET, HEAD', headers);
    },
  };
}
