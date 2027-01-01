import { createApiWorker } from '../../../shared/apiWorker.js';
import { createSql, endSql } from '../../../shared/db.js';
import { configureOpenAi } from '../../../shared/openai.js';
import { validId } from '../../../shared/pagination.js';
import { createRouter } from '../../../shared/router.js';
import { documentRoutes } from './documents/routes.js';
import { getEnrichmentSettings, putEnrichmentSettings } from './enrichmentSettings.js';
import { fileRoutes } from './files/routes.js';
import { runFileBackup } from './files/fileBackup.js';
import { runObjectCleanup } from './files/objectCleanup.js';
import { getInterests, putInterests } from './interests.js';
import { purgeExpiredRecycleBin, recycleBinRoutes } from './recycleBin.js';
import { postNewsPicksRefresh, postRefresh } from './refresh.js';
import { captureHandledException, createSentryOptions, tagTrigger } from './sentry.js';
import { taskRoutes } from './tasks/routes.js';
import { todoistRoutes } from './todoist/routes.js';

/**
 * Whether the caller is the OWNER_EMAIL mailbox. withUserSql resolves only the
 * caller's id, so the two owner-only routes look the email up themselves; with
 * no OWNER_EMAIL configured nobody is the owner and nothing is read.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {import('./sentry.js').TasksEnv} env
 */
async function isMailboxOwner(sql, userId, env) {
  const ownerEmail = String(env.OWNER_EMAIL ?? '').toLowerCase();
  if (!ownerEmail) return false;
  const [user] = await sql`SELECT lower(email) AS email FROM users WHERE id = ${userId}`;
  return user?.email === ownerEmail;
}

/**
 * The owner-only routes answer anyone else with this 403.
 *
 * @param {import('./routeContext.js').Context} context
 * @param {string} message
 * @param {() => Promise<Response>} handle
 */
async function ownerOnly({ sql, userId, env }, message, handle) {
  if (!(await isMailboxOwner(sql, userId, env))) {
    return Response.json({ error: message }, { status: 403 });
  }
  return handle();
}

/**
 * GET/POST /tasks and its sub-resources (refresh, news-picks/refresh, interests,
 * enrichment-settings, daily-note-seed, image-upload,
 * document-image-content, todoist), /task-items (with reorder, generate and interpret), /projects,
 * /task-labels, /task-dependencies, /task-filters, /task-activity,
 * /task-progress, /task-goals, /task-comments (and /:id, /:id/attachment),
 * /files (and /:id, /:id/content), and /documents (with links, versions and
 * versions/restore) — the resources Cookie-Web's api/tasks.js served,
 * previously reached only via
 * api/tasks.js?resource=(refresh|interests|documents|daily-note-seed|image-upload)
 * to stay under Vercel Hobby's 12-function cap. This Worker has no such
 * limit, so each is its own clean path. Ids in paths must be validId; any
 * other id is a 404.
 *
 * Each feature folder owns its routes (tasks/, files/, documents/, todoist/
 * routes.js); the AI Today routes the enricher serves stay here.
 */
const router = createRouter(
  /** @type {import('./routeContext.js').TasksRouteTable} */ ({
    ...taskRoutes,
    ...fileRoutes,
    ...documentRoutes,
    ...todoistRoutes,
    ...recycleBinRoutes,
    // The enricher rebuilds state for the fixed OWNER_EMAIL mailbox, so only
    // that owner may trigger it — any other provisioned account would be
    // spending the owner's AI budget and racing the owner's generated state.
    // `scheduled=1` is the AI Today automation's run (cookie-web-automations):
    // the same rebuild, except that a news round-up already built today is
    // kept, as it was when data-enricher ran on its own cron.
    'POST /tasks/refresh': (context) =>
      ownerOnly(context, 'Refresh is limited to the mailbox owner', () =>
        postRefresh(
          context.sql,
          context.userId,
          context.env.ENRICHER,
          context.env.ENRICHER_TRIGGER_TOKEN,
          {
            scheduled: context.url.searchParams.get('scheduled') === '1',
          },
        ),
      ),
    'POST /tasks/news-picks/refresh': (context) =>
      ownerOnly(context, 'News picks are limited to the mailbox owner', () =>
        postNewsPicksRefresh(
          context.sql,
          context.userId,
          context.env.ENRICHER,
          context.env.ENRICHER_TRIGGER_TOKEN,
        ),
      ),
    'GET /tasks/enrichment-settings': (context) =>
      ownerOnly(context, 'AI Today settings are limited to the mailbox owner', () =>
        getEnrichmentSettings(context.sql, context.userId),
      ),
    'PUT /tasks/enrichment-settings': (context) =>
      ownerOnly(context, 'AI Today settings are limited to the mailbox owner', async () =>
        putEnrichmentSettings(context.sql, context.userId, await context.body()),
      ),
    'GET /tasks/interests': ({ sql, userId }) => getInterests(sql, userId),
    'PUT /tasks/interests': async ({ sql, userId, body }) =>
      putInterests(sql, userId, await body()),
  }),
  { params: { id: validId } },
);

/**
 * A request's deferred search jobs — and the one other thing that waits for
 * the response, a completion sent on to Todoist (todoistPush.js). Keyed, so
 * a request that touches one task or document several times (a task created
 * with sub-tasks, say) queues one job for it. The jobs read state committed
 * before they start, so they run together and their task polling overlaps
 * instead of stacking; syncedRoots lets sibling sub-task jobs share their
 * root's push. Rejects with the first failure once all have settled.
 */
export function createSearchSyncQueue() {
  /** @type {Map<unknown, (sql: import('postgres').Sql) => Promise<unknown>>} */
  const jobs = new Map();
  return {
    /** @type {Set<string>} */
    syncedRoots: new Set(),
    /**
     * @param {(sql: import('postgres').Sql) => Promise<unknown>} job
     * @param {string} [key]
     */
    defer(job, key) {
      const slot = key ?? Symbol('search-sync');
      if (!jobs.has(slot)) jobs.set(slot, job);
    },
    size: () => jobs.size,
    /** @param {import('postgres').Sql} sql */
    async run(sql) {
      const results = await Promise.allSettled([...jobs.values()].map((job) => job(sql)));
      const failure = results.find((result) => result.status === 'rejected');
      if (failure) throw /** @type {PromiseRejectedResult} */ (failure).reason;
    },
  };
}

const { worker, Internal } = createApiWorker({
  service: 'cookie-web-tasks',
  createSentryOptions,
  captureHandledException,
  onRequest: (_request, env) => {
    configureOpenAi(env);
    tagTrigger('http');
  },
  // Reads (the default) are idempotent, so a dropped Hyperdrive connection
  // gets one more go on a fresh client (caller lookup included). Writes are
  // not retried.
  route:
    ({ url, request, env, ctx }) =>
    async (sql, userId) => {
      // Per attempt: a retried read starts with an empty queue rather than
      // replaying jobs a dropped attempt had queued.
      const indexing = createSearchSyncQueue();
      const requestEnv = {
        ...env,
        searchSyncedRoots: indexing.syncedRoots,
        deferSearchSync: indexing.defer,
      };
      const routed = await router.handle({ url, request, sql, userId, env: requestEnv });
      if (indexing.size()) {
        ctx.waitUntil(
          (async () => {
            const backgroundSql = createSql(env.HYPERDRIVE.connectionString);
            try {
              await indexing.run(backgroundSql);
            } finally {
              await backgroundSql.end({ timeout: 2 }).catch(() => undefined);
            }
          })().catch((error) => captureHandledException('search_sync', error, env)),
        );
      }
      return routed;
    },
  handlers: {
    /**
     * The hourly cron: bounded cleanup of private objects whose rows are gone
     * (objectCleanup.js). The Todoist sync used to run here too; it is now a
     * system automation run by cookie-web-automations.
     *
     * @param {ScheduledController} _controller
     * @param {import('./sentry.js').TasksEnv} env
     * @param {ExecutionContext} _ctx
     */
    async scheduled(_controller, env, _ctx) {
      tagTrigger('scheduled');
      try {
        const sql = createSql(env.HYPERDRIVE.connectionString);
        try {
          await purgeExpiredRecycleBin(sql, env);
        } finally {
          await endSql(sql);
        }
      } catch (error) {
        captureHandledException('recycle_bin_purge', error, env);
      }
      try {
        await runObjectCleanup(env, (error) =>
          captureHandledException('object_cleanup', error, env),
        );
      } catch (error) {
        captureHandledException('scheduled', error, env);
      }
      try {
        await runFileBackup(env, (error) => captureHandledException('file_backup', error, env));
      } catch (error) {
        captureHandledException('file_backup', error, env);
      }
    },
  },
});

export { Internal };
export default worker;
