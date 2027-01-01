import { withApplicationMetrics } from '../../../shared/applicationMetrics.js';
import { withSqlMetrics } from '../../../shared/sqlMetrics.js';
import { withResponseMetrics } from '../../../shared/responseMetrics.js';
import * as Sentry from '@sentry/cloudflare';
import { timingSafeEqualStrings } from '../../../shared/auth.js';
import { createSql, endSql } from '../../../shared/db.js';
import { retryWithBackoff } from '../../../shared/retry.js';
import { isTransientDbError, retryWithFreshClient } from '../../../shared/transient-db.js';
import { buildDigest, fetchDigestMessages } from './digest.js';
import { buildNews } from './news.js';
import { PicksError } from './pick-sources.js';
import { buildPicks } from './picks.js';
import { captureHandledException, createSentryOptions, redact, tagTrigger } from './sentry.js';
import {
  fetchEnrichmentSettings,
  fetchGithubPersonalisation,
  fetchInterests,
  fetchNewsLinks,
  hasNewsForUkToday,
  lookupUserId,
  storeDigest,
  storeNews,
  storePicks,
} from './store.js';

import { scanCommitments } from '../../../shared/commitments.js';
import { configureOpenAi } from '../../../shared/openai.js';
import { withResolvedSecrets } from '../../../shared/secrets.js';

/**
 * Runs idempotent database work on a fresh client, with another go on a new
 * one if the socket drops. A store follows minutes of OpenAI calls, long
 * enough for the run's own connection to have gone stale (Sentry
 * COOKIE-WEB-1D), and the news phase runs beside triage, which is using
 * that connection. Stores replace the previous row inside one transaction
 * and reads have no side effects, so a retry cannot duplicate anything.
 *
 * @template T
 * @param {{HYPERDRIVE: {connectionString: string}}} env
 * @param {(sql: import('postgres').Sql) => Promise<T>} work
 * @returns {Promise<T>}
 */
function withFreshClient(env, work) {
  return retryWithFreshClient(() => createSql(env.HYPERDRIVE.connectionString), work);
}

/**
 * Triage the last 24 hours of inbox mail, plus mail marked done in that time,
 * into Reply Needed, Review, and Noise. Reply Needed and Review become the AI
 * Inbox rows; Noise is stored only as category counts. Stored whole so an
 * empty day replaces stale triage output.
 *
 * @param {import('postgres').Sql} sql
 * @param {import('./sentry.js').EnricherEnv} env
 * @param {string} userId
 */
async function buildDailyTriage(sql, env, userId) {
  const apiKey = env.OPENAI_API_KEY;
  if (!apiKey) throw new Error('OPENAI_API_KEY is not configured');
  const messages = await fetchDigestMessages(sql, userId);
  const triage = messages.length
    ? await buildDigest(messages, apiKey, env.AI_MODEL)
    : { overview: '', topics: [], noise: { count: 0, categories: [] } };
  await withFreshClient(env, (fresh) =>
    storeDigest(
      fresh,
      userId,
      triage,
      env.AI_MODEL,
      messages.map((message) => message.id),
    ),
  );
  console.log(
    JSON.stringify({
      event: 'triage_built',
      messages: messages.length,
      visible: triage.topics.reduce((total, topic) => total + topic.items.length, 0),
      noise: triage.noise.count,
    }),
  );
}

/**
 * Generates and stores the daily news round-up (GitHub repos, Product Hunt,
 * UK headlines). Uses the GitHub token when available to avoid rate limits.
 *
 * A scheduled run builds it once per UK day; a manual refresh always rebuilds.
 * An empty round-up is never stored, so a bad hour keeps the previous card.
 *
 * @param {import('postgres').Sql} _sql the run's client, unused: triage reads through it meanwhile
 * @param {import('./sentry.js').EnricherEnv} env
 * @param {string} userId
 * @param {RunOptions} [options]
 */
async function buildNewsPhase(_sql, env, userId, options = {}) {
  const apiKey = env.OPENAI_API_KEY;
  if (!apiKey) {
    console.log(JSON.stringify({ event: 'news_skipped', reason: 'OPENAI_API_KEY not configured' }));
    return;
  }
  // runPhases already resolved the model from the user's settings into
  // env.AI_MODEL, so only the news-specific reads remain.
  const inputs = await withFreshClient(env, async (fresh) => {
    if (options.keepTodaysNews && (await hasNewsForUkToday(fresh, userId))) return null;
    const interests = (await fetchInterests(fresh, userId)).filter((i) => typeof i === 'string');
    const personaliseGithub = await fetchGithubPersonalisation(fresh, userId);
    return { interests, personaliseGithub };
  });
  if (!inputs) {
    console.log(JSON.stringify({ event: 'news_skipped', reason: 'already built today' }));
    return;
  }
  const { interests, personaliseGithub } = inputs;
  const { sections } = await buildNews({
    interests,
    personaliseGithub,
    apiKey,
    model: env.AI_MODEL,
    // Actions reserves GITHUB_TOKEN, so the durable Worker secret uses a name
    // that can also be configured through the deployment repository.
    githubToken: env.GITHUB_API_TOKEN,
    productHuntToken: env.PRODUCT_HUNT_TOKEN,
    env,
  });
  if (sections.length === 0) {
    console.log(JSON.stringify({ event: 'news_skipped', reason: 'no sections' }));
    return;
  }
  await withFreshClient(env, (fresh) => storeNews(fresh, userId, { sections }, env.AI_MODEL));
  console.log(
    JSON.stringify({
      event: 'news_built',
      sections: sections.length,
    }),
  );
}

/**
 * `keepTodaysNews` is set for a scheduled run: the news round-up is built
 * once per UK day, however many runs the day has.
 *
 * @typedef {{keepTodaysNews?: boolean}} RunOptions
 */

/**
 * @param {import('./sentry.js').EnricherEnv} env
 * @param {Array<(sql: import('postgres').Sql, env: any, userId: string, options: RunOptions) => Promise<void>>} phases
 * @param {RunOptions} [options]
 */
async function runPhases(env, phases, options = {}) {
  let sql = createSql(env.HYPERDRIVE.connectionString);
  /** @type {Error[]} */
  const failures = [];
  try {
    // The socket to Hyperdrive drops now and then (Sentry COOKIE-WEB-13). The
    // two reads that gate a run are idempotent, so they get a fresh client
    // and another go rather than failing the whole hour.
    const { userId, settings } = await retryWithBackoff(
      async (attempt) => {
        if (attempt > 1) {
          await endSql(sql);
          sql = createSql(env.HYPERDRIVE.connectionString);
        }
        const userId = await lookupUserId(sql, env.OWNER_EMAIL);
        const settings = await fetchEnrichmentSettings(sql, userId, env.AI_MODEL);
        return { userId, settings };
      },
      { attempts: 3, isRetryable: isTransientDbError },
    );
    const runtimeEnv = { ...env, AI_MODEL: settings.model };
    // The phases run independently in parallel. Only triage reads through
    // the run's client.
    const outcomes = await Promise.allSettled(
      phases.map((phase) => phase(sql, runtimeEnv, userId, options)),
    );
    for (const [index, outcome] of outcomes.entries()) {
      if (outcome.status === 'fulfilled') continue;
      const phase = phases[index];
      const error = outcome.reason;
      failures.push(/** @type {Error} */ (error));
      console.log(
        JSON.stringify({ event: 'phase_failed', phase: phase.name, error: redact(error, env) }),
      );
      // Reported per phase rather than only through the AggregateError
      // below: one failing phase is the actionable signal, and the manual
      // HTTP trigger swallows the aggregate to keep its response generic.
      captureHandledException(phase.name, error, env);
    }
  } finally {
    await sql.end({ timeout: 5 });
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, 'data-enricher run had failures');
  }
}

// A temporary failure or pending migration must not break AI Today. Unchecked
// messages remain eligible for the next run. Do not log email or model output.
async function updateCommitments(_sql, env, userId) {
  if (!env.OPENAI_API_KEY) return;
  try {
    await withFreshClient(env, (sql) =>
      scanCommitments(sql, userId, env.OPENAI_API_KEY, env.AI_MODEL),
    );
  } catch (error) {
    captureHandledException('commitments', error, env);
  }
}

/**
 * Full refresh runs inbox triage, news generation and commitment tracking.
 *
 * @param {import('./sentry.js').EnricherEnv} env
 */
async function runEnrichment(env) {
  return runPhases(env, [buildDailyTriage, buildNewsPhase, updateCommitments]);
}

/**
 * Legacy digest entry point; retained for deployed callers.
 *
 * @param {import('./sentry.js').EnricherEnv} env
 */
export async function runDigestOnly(env) {
  return runPhases(env, [buildDailyTriage]);
}

/**
 * AI Today refresh rebuilds both cards shown on the page. With
 * `keepTodaysNews` (a scheduled run) the news card is left alone when it has
 * already been built today.
 *
 * @param {import('./sentry.js').EnricherEnv} env
 * @param {RunOptions} [options]
 */
async function runTodayRefresh(env, options = {}) {
  return runPhases(env, [buildDailyTriage, buildNewsPhase, updateCommitments], options);
}

/**
 * Builds and stores the news picks, and nothing else. Its schedule is the News
 * Picks automation.
 *
 * @param {import('./sentry.js').EnricherEnv} env
 */
async function runNewsPicks(env) {
  const apiKey = env.OPENAI_API_KEY;
  if (!apiKey) throw new Error('OPENAI_API_KEY is not configured');
  const { userId, model, interests, shown } = await withFreshClient(env, async (sql) => {
    const userId = await lookupUserId(sql, env.OWNER_EMAIL);
    const { model } = await fetchEnrichmentSettings(sql, userId, env.AI_MODEL);
    const interests = (await fetchInterests(sql, userId)).filter((i) => typeof i === 'string');
    const shown = await fetchNewsLinks(sql, userId);
    return { userId, model, interests, shown };
  });
  const { items, failed, summariesFailed } = await buildPicks({
    interests,
    shown,
    apiKey,
    model,
    now: new Date(),
  });
  await withFreshClient(env, (sql) => storePicks(sql, userId, items, model));
  console.log(
    JSON.stringify({ event: 'picks_built', stories: items.length, failed_sources: failed }),
  );
  return { stories: items.length, failedSources: failed, summariesFailed };
}

const worker = {
  /**
   * The one way a run starts: POST /run with
   * `Authorization: Bearer <HTTP_TRIGGER_TOKEN>`. This Worker has no cron of
   * its own. Its schedule is the AI Today automation in
   * cookie-web-automations, whose runs arrive here through cookie-web-tasks
   * as `?phase=today&scheduled=1`, beside the page's own refresh button.
   * When no phase is specified, triage, news and commitment tracking all run.
   * `?phase=news_picks` runs the news picks alone, for their own automation.
   * The today/digest aliases and response phase names remain compatible with
   * deployed callers.
   *
   * @param {Request} request
   * @param {import('./sentry.js').EnricherEnv} env
   * @param {ExecutionContext} _ctx
   */
  async fetch(request, env, _ctx) {
    configureOpenAi(env);
    tagTrigger('http');
    const url = new URL(request.url);
    if (url.pathname !== '/run') {
      return new Response('Not Found', { status: 404 });
    }
    if (request.method !== 'POST') {
      return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'POST' } });
    }
    // An unset token keeps the endpoint closed rather than open.
    if (
      !env.HTTP_TRIGGER_TOKEN ||
      !(await timingSafeEqualStrings(
        request.headers.get('Authorization'),
        `Bearer ${env.HTTP_TRIGGER_TOKEN}`,
      ))
    ) {
      return new Response('Unauthorized', { status: 401 });
    }
    const phase = url.searchParams.get('phase');
    const scheduled = url.searchParams.get('scheduled') === '1';
    const runners = {
      digest: runDigestOnly,
      today: () => runTodayRefresh(env, { keepTodaysNews: scheduled }),
      news_picks: runNewsPicks,
    };
    if (phase !== null && !Object.hasOwn(runners, phase)) {
      return Response.json({ status: 'failed', error: 'unknown phase' }, { status: 400 });
    }
    try {
      const result = await (phase === null ? runEnrichment(env) : runners[phase](env));
      return Response.json({ status: 'ok', phase: phase ?? 'all', ...result });
    } catch (error) {
      // Body stays generic: nested errors may carry connection details.
      console.log(
        JSON.stringify({
          event: 'http_run_failed',
          phase: phase ?? 'all',
          error: redact(error, env),
        }),
      );
      // An AggregateError means every failure inside it was already captured
      // by runPhases; anything else (user lookup, the database client) failed
      // before the phases ran and would otherwise be reported nowhere.
      if (!(error instanceof AggregateError)) {
        captureHandledException('http_run', error, env, { phase: phase ?? 'all' });
      }
      // The automation's activity tells its owner which step failed.
      const reason = error instanceof PicksError ? error.reason : 'unknown';
      return Response.json(
        { status: 'failed', ...(phase === 'news_picks' && { reason }) },
        { status: 500 },
      );
    }
  },
};

export default Sentry.withSentry(
  createSentryOptions,
  withApplicationMetrics(
    withSqlMetrics(
      withResponseMetrics(withResolvedSecrets(worker), 'data-enricher'),
      'data-enricher',
    ),
    'data-enricher',
  ),
);
