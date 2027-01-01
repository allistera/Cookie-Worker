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

// News picks take up to 145 seconds of fetches and model calls. The automation
// stops waiting after 3 minutes, so this gives up first and can say why.
const PICKS_TIMEOUT_MS = 170_000;

export class EnricherNotConfiguredError extends Error {
  constructor() {
    super('The enricher trigger is not configured');
    this.name = 'EnricherNotConfiguredError';
  }
}

// The steps of a news picks run that can fail on their own; any other failure
// is 'unknown'.
const PICKS_FAILURES = ['sources', 'scoring'];

class EnricherError extends Error {
  /** @param {number} status @param {unknown} reason */
  constructor(status, reason) {
    super(`Enricher responded ${status}`);
    this.name = 'EnricherError';
    this.reason = reason;
  }
}

// Start a data-enricher run and wait for it. The call goes over a service
// binding, so it never touches the public internet; the hostname below is
// only an addressing formality the binding requires. The token still rides
// along because /run also answers on data-enricher's public workers.dev URL
// and must stay protected there; it comes from this Worker's own
// environment, never from the request, so the browser never holds it.
/**
 * @param {Fetcher | undefined} enricher
 * @param {string | undefined} token
 * @param {Record<string, string>} query
 * @param {number} [timeoutMs]
 * @returns {Promise<Response>}
 */
async function runEnricher(enricher, token, query, timeoutMs = TIMEOUT_MS) {
  if (!enricher || !token) throw new EnricherNotConfiguredError();
  const response = await enricher.fetch(`https://data-enricher/run?${new URLSearchParams(query)}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new EnricherError(response.status, body?.reason);
  }
  return response;
}

/**
 * Rebuild both AI Today cards, mail triage and the news round-up, and nothing
 * else.
 *
 * @param {Fetcher | undefined} enricher
 * @param {string | undefined} token
 * @param {{scheduled?: boolean}} [options] `scheduled` keeps a news round-up
 *   already built today instead of building another.
 */
export async function triggerDigestRebuild(enricher, token, options = {}) {
  await runEnricher(enricher, token, {
    phase: 'today',
    ...(options.scheduled && { scheduled: '1' }),
  });
}

/**
 * Answers a refresh request: one quota covers every kind of run.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {() => Promise<object>} run Resolves to the response body.
 * @param {(error: unknown) => object} [failureDetails] Added to a failed run's body.
 */
async function answerRefresh(sql, userId, run, failureDetails = () => ({})) {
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
    return Response.json(await run());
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
    return Response.json({ error: 'Failed to refresh', ...failureDetails(err) }, { status: 502 });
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
  return answerRefresh(sql, userId, async () => {
    await triggerDigestRebuild(enricher, triggerToken, options);
    return { ok: true };
  });
}

/**
 * POST /tasks/news-picks/refresh — build today's news picks. A failure names
 * the step that failed, for the News Picks automation's activity.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {Fetcher | undefined} enricher
 * @param {string | undefined} triggerToken
 */
export async function postNewsPicksRefresh(sql, userId, enricher, triggerToken) {
  return answerRefresh(
    sql,
    userId,
    async () => {
      const response = await runEnricher(
        enricher,
        triggerToken,
        { phase: 'news_picks' },
        PICKS_TIMEOUT_MS,
      );
      const { stories, failedSources, summariesFailed } = /** @type {any} */ (
        await response.json()
      );
      return { stories, failedSources, summariesFailed };
    },
    (error) => {
      if (/** @type {Error} */ (error).name === 'TimeoutError') return { reason: 'timeout' };
      const reason = error instanceof EnricherError ? String(error.reason) : '';
      return { reason: PICKS_FAILURES.includes(reason) ? reason : 'unknown' };
    },
  );
}
