// Ported from Cookie-Web's api/_lib/enricher.js — the enricher is reached
// over a service binding (env.ENRICHER) rather than its public URL, the
// trigger token is passed in explicitly (env binding) rather than read from
// process.env, and (req, res) handling becomes returning a Response.

import { allowRequest } from '../../../shared/rate-limit.js';

// A triage and news rebuild is bounded but not free: cap it well below what a
// held-down button could manage.
const RATE_LIMIT = { limit: 4, windowMs: 60_000 };

// The data-enricher may make two bounded 60-second triage attempts, beside its
// news source fetch (15 seconds) and ranking (60 seconds). The two run
// together, so this allows more than either needs, plus retry backoff and
// database overhead, before cancelling the request.
export const TIMEOUT_MS = 210_000;

export class EnricherNotConfiguredError extends Error {
  constructor() {
    super('The enricher trigger is not configured');
    this.name = 'EnricherNotConfiguredError';
  }
}

// Ask the data-enricher Worker to rebuild both AI Today cards — mail triage
// and the news round-up — and nothing else. The call goes over a service
// binding, so it never touches the public internet; the hostname below is
// only an addressing formality the binding requires. The token still rides
// along because /run also answers on data-enricher's public workers.dev URL
// and must stay protected there; it comes from this Worker's own
// environment, never from the request, so the browser never holds it.
/**
 * @param {Fetcher | undefined} enricher
 * @param {string | undefined} token
 * @param {{scheduled?: boolean}} [options] `scheduled` keeps a news round-up
 *   already built today instead of building another.
 */
export async function triggerDigestRebuild(enricher, token, options = {}) {
  if (!enricher || !token) throw new EnricherNotConfiguredError();

  const url = new URL('https://data-enricher/run');
  url.searchParams.set('phase', 'today');
  if (options.scheduled) url.searchParams.set('scheduled', '1');
  const response = await enricher.fetch(url.toString(), {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`Enricher responded ${response.status}`);
  }
}

// POST /tasks/refresh — rebuild AI Today's triage now instead of waiting for
// the next scheduled run. The AI Today automation's own runs come through
// here too, with ?scheduled=1. Returns 200 once it has been written, so the
// caller can re-read /tasks and see the new priority groups.
/**
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {Fetcher | undefined} enricher
 * @param {string | undefined} triggerToken
 * @param {{scheduled?: boolean}} [options]
 */
export async function postRefresh(sql, userId, enricher, triggerToken, options = {}) {
  let allowed;
  try {
    allowed = await allowRequest(sql, userId, 'enricher', RATE_LIMIT);
  } catch (err) {
    console.log(
      JSON.stringify({
        event: 'refresh_quota_failed',
        message: /** @type {Error} */ (err).message,
      }),
    );
    return Response.json({ error: 'Refresh is temporarily unavailable' }, { status: 503 });
  }
  if (!allowed) {
    return Response.json({ error: 'Too many refreshes. Try again shortly.' }, { status: 429 });
  }

  try {
    await triggerDigestRebuild(enricher, triggerToken, options);
    return Response.json({ ok: true });
  } catch (err) {
    if (err instanceof EnricherNotConfiguredError) {
      // A deployment without the Worker wired up should say so plainly rather
      // than look like a transient failure the user could retry away.
      return Response.json(
        { error: 'Refresh is not configured for this deployment' },
        { status: 501 },
      );
    }
    console.log(
      JSON.stringify({ event: 'refresh_failed', message: /** @type {Error} */ (err).message }),
    );
    return Response.json({ error: 'Failed to refresh' }, { status: 502 });
  }
}
