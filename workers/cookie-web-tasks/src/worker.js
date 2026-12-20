import { createApiWorker } from '../../../shared/apiWorker.js';
import { issueSignedToken, presignUrl, put } from '@vercel/blob';
import { createSql } from '../../../shared/db.js';
import { hybridSearch } from '../../../shared/meili.js';
import { validId } from '../../../shared/pagination.js';
import { createRouter } from '../../../shared/router.js';
import { getDailyNoteSeed, putDailyNoteSeed } from './dailyNoteSeed.js';
import { getDocumentMentions, getDocumentOutgoingLinks } from './documentLinksApi.js';
import { createDocument, deleteDocument, getDocuments, updateDocument } from './documents.js';
import {
  getDocumentVersions,
  nameDocumentVersion,
  renameDocumentVersion,
  restoreDocumentVersion,
} from './documentVersions.js';
import { updateTagStyle } from './documentTagStyles.js';
import { getEnrichmentSettings, putEnrichmentSettings } from './enrichmentSettings.js';
import { deleteFile, getFile, getFileContent, listFiles, updateFile, uploadFile } from './files.js';
import { getDocumentImageUrl, postImageUpload } from './imageUpload.js';
import { runObjectCleanup } from './objectCleanup.js';
import { getInterests, putInterests } from './interests.js';
import { createProject, deleteProject, getProjects, updateProject } from './projects.js';
import { getTaskActivity, getTaskProgress, putTaskGoals } from './taskActivity.js';
import {
  addTaskDependency,
  getTaskDependencies,
  removeTaskDependency,
} from './taskDependencies.js';
import { getTaskFilters, putTaskFilters } from './taskFilters.js';
import {
  createTaskComment,
  deleteTaskComment,
  getTaskCommentAttachment,
  getTaskComments,
  updateTaskComment,
} from './taskComments.js';
import { createTaskLabel, deleteTaskLabel, getTaskLabels, updateTaskLabel } from './taskLabels.js';
import { allowRequest } from '../../../shared/rate-limit.js';
import { postRefresh } from './refresh.js';
import { captureHandledException, createSentryOptions, tagTrigger } from './sentry.js';
import {
  deleteTodoistSettings,
  getTodoistSettings,
  postTodoistSync,
  putTodoistSettings,
} from './todoistSettings.js';
import {
  createTaskItem,
  deleteTaskItem,
  getTaskItems,
  reorderTaskItems,
  updateTaskItem,
} from './taskItems.js';
import { createAiTask, interpretTask } from './taskAi.js';
import { getTasks, postTasks } from './tasks.js';

import { configureOpenAi } from '../../../shared/openai.js';
// Vercel's body cap is 4.5 MB; keep that for document payloads, but use a much
// smaller default for the ordinary command endpoints this Worker serves.
const MAX_BODY_BYTES = 4.5 * 1024 * 1024;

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
 * @typedef {{
 *   url: URL,
 *   request: Request,
 *   sql: import('postgres').Sql,
 *   userId: string,
 *   env: import('./sentry.js').TasksEnv,
 * }} TasksContext
 * @typedef {import('../../../shared/router.js').RouteContext<TasksContext>} Context
 */

/**
 * The reporter handlers get for failures they recover from.
 *
 * @param {import('./sentry.js').TasksEnv} env
 * @returns {(operation: string, error: unknown, extra?: Record<string, unknown>) => void}
 */
const reportWith = (env) => (operation, error, extra) =>
  captureHandledException(operation, error, env, extra);

/**
 * The reporter for the two AI task routes, which never pass extra context.
 *
 * @param {import('./sentry.js').TasksEnv} env
 * @returns {(operation: string, error: unknown) => void}
 */
const reportPlain = (env) => (operation, error) => captureHandledException(operation, error, env);

/** @param {Context} context */
const documentDeps = ({ env }) => ({ env, hybridSearch, captureHandledException });

/**
 * The owner-only routes answer anyone else with this 403.
 *
 * @param {Context} context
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
 * GET/POST /tasks and its sub-resources (refresh, interests,
 * enrichment-settings, daily-note-seed, image-upload, document-image,
 * todoist), /task-items (with reorder, generate and interpret), /projects,
 * /task-labels, /task-dependencies, /task-filters, /task-activity,
 * /task-progress, /task-goals, /task-comments (and /:id, /:id/attachment),
 * /files (and /:id, /:id/content), and /documents (with links, versions and
 * versions/restore) — the resources Cookie-Web's api/tasks.js served,
 * previously reached only via
 * api/tasks.js?resource=(refresh|interests|documents|daily-note-seed|image-upload)
 * to stay under Vercel Hobby's 12-function cap. This Worker has no such
 * limit, so each is its own clean path. Ids in paths must be validId; any
 * other id is a 404.
 */
const router = createRouter(
  /** @type {import('../../../shared/router.js').RouteTable<TasksContext>} */ ({
    'GET /task-activity': ({ sql, userId, url }) => getTaskActivity(sql, userId, url),
    'GET /task-progress': ({ sql, userId, url }) => getTaskProgress(sql, userId, url),
    'PUT /task-goals': async ({ sql, userId, body }) => putTaskGoals(sql, userId, await body()),

    'POST /task-items/reorder': async ({ sql, userId, body }) =>
      reorderTaskItems(sql, userId, await body()),
    'POST /task-items/generate': async ({ sql, userId, env, body }) =>
      createAiTask(sql, userId, await body(), env, { report: reportPlain(env) }),
    'POST /task-items/interpret': async ({ sql, userId, env, body }) =>
      interpretTask(sql, userId, await body(), env, { report: reportPlain(env) }),
    'GET /task-items': ({ sql, userId, url }) => getTaskItems(sql, userId, url),
    'POST /task-items': async ({ sql, userId, env, body }) =>
      createTaskItem(sql, userId, await body(), env),
    'PATCH /task-items': async ({ sql, userId, env, body }) =>
      updateTaskItem(sql, userId, await body(), env),
    'DELETE /task-items': async ({ sql, userId, env, body }) =>
      deleteTaskItem(sql, userId, await body(), env, { report: reportWith(env) }),

    'GET /projects': ({ sql, userId }) => getProjects(sql, userId),
    'POST /projects': async ({ sql, userId, body }) => createProject(sql, userId, await body()),
    'PATCH /projects': async ({ sql, userId, body }) => updateProject(sql, userId, await body()),
    'DELETE /projects': async ({ sql, userId, env, body }) =>
      deleteProject(sql, userId, await body(), env, { report: reportWith(env) }),

    'GET /task-labels': ({ sql, userId }) => getTaskLabels(sql, userId),
    'POST /task-labels': async ({ sql, userId, body }) =>
      createTaskLabel(sql, userId, await body()),
    'PATCH /task-labels': async ({ sql, userId, body }) =>
      updateTaskLabel(sql, userId, await body()),
    'DELETE /task-labels': async ({ sql, userId, body }) =>
      deleteTaskLabel(sql, userId, await body()),

    // What a task waits on and what waits on it (taskDependencies.js).
    'GET /task-dependencies': ({ sql, userId, url }) => getTaskDependencies(sql, userId, url),
    'POST /task-dependencies': async ({ sql, userId, body }) =>
      addTaskDependency(sql, userId, await body()),
    'DELETE /task-dependencies': async ({ sql, userId, body }) =>
      removeTaskDependency(sql, userId, await body()),

    // Saved task filters are one document per user, replaced whole at a
    // revision (taskFilters.js), so the routes are GET and PUT only.
    'GET /task-filters': ({ sql, userId }) => getTaskFilters(sql, userId),
    'PUT /task-filters': async ({ sql, userId, body }) => putTaskFilters(sql, userId, await body()),

    // A task's discussion thread (taskComments.js): the list under
    // ?task=<id>, one entry under /task-comments/:id, and its bytes under
    // /task-comments/:id/attachment — the path shapes of /files.
    'GET /task-comments': ({ sql, userId, url }) => getTaskComments(sql, userId, url),
    'POST /task-comments': ({ request, sql, userId, env }) =>
      createTaskComment(request, sql, userId, env, { allowRequest, report: reportWith(env) }),
    'PATCH /task-comments/:id': async ({ sql, userId, env, params, body }) =>
      updateTaskComment(sql, userId, params.id, await body(), env, { report: reportWith(env) }),
    'DELETE /task-comments/:id': ({ sql, userId, env, params }) =>
      deleteTaskComment(sql, userId, params.id, env, { report: reportWith(env) }),
    'GET /task-comments/:id/attachment': ({ sql, userId, env, params }) =>
      getTaskCommentAttachment(sql, userId, params.id, env),

    'GET /files': ({ sql, userId, url }) => listFiles(sql, userId, url),
    'POST /files': ({ request, sql, userId, env }) =>
      uploadFile(request, sql, userId, env, { allowRequest }),
    'GET /files/:id': ({ sql, userId, params }) => getFile(sql, userId, params.id),
    'PATCH /files/:id': async ({ sql, userId, params, body }) =>
      updateFile(sql, userId, params.id, await body()),
    'DELETE /files/:id': ({ sql, userId, env, params }) =>
      deleteFile(sql, userId, params.id, env, { report: reportWith(env) }),
    'GET /files/:id/content': ({ sql, userId, env, params }) =>
      getFileContent(sql, userId, params.id, env),

    'GET /documents/links': ({ sql, userId, url }) =>
      url.searchParams.has('document')
        ? getDocumentOutgoingLinks(sql, userId, url)
        : getDocumentMentions(sql, userId, url),
    // Version history (documentVersions.js): list/read, name and rename, and
    // restore.
    'POST /documents/versions/restore': async (context) =>
      restoreDocumentVersion(
        context.sql,
        context.userId,
        await context.body(),
        documentDeps(context),
        context.env,
      ),
    'GET /documents/versions': ({ sql, userId, url }) => getDocumentVersions(sql, userId, url),
    'POST /documents/versions': async ({ sql, userId, body }) =>
      nameDocumentVersion(sql, userId, await body()),
    'PATCH /documents/versions': async ({ sql, userId, body }) =>
      renameDocumentVersion(sql, userId, await body()),
    'GET /documents': (context) =>
      getDocuments(context.sql, context.userId, context.url, documentDeps(context)),
    'POST /documents': async (context) =>
      createDocument(
        context.sql,
        context.userId,
        await context.body({ maxBytes: MAX_BODY_BYTES }),
        documentDeps(context),
        context.env,
      ),
    'PATCH /documents': async (context) => {
      const { sql, userId, env } = context;
      const body = await context.body({ maxBytes: MAX_BODY_BYTES });
      // A tag's icon and colour belong to the tag, not to one document.
      if (body?.kind === 'tag') return updateTagStyle(sql, userId, body);
      return updateDocument(sql, userId, body, documentDeps(context), env);
    },
    'DELETE /documents': async ({ sql, userId, env, body }) =>
      deleteDocument(sql, userId, await body({ maxBytes: MAX_BODY_BYTES }), env),

    // Todoist sync (todoistSettings.js): the connection under /tasks/todoist
    // and a manual run under /tasks/todoist/sync.
    'POST /tasks/todoist/sync': ({ sql, userId, env }) => postTodoistSync(sql, userId, env),
    'GET /tasks/todoist': ({ sql, userId, env }) => getTodoistSettings(sql, userId, env),
    'PUT /tasks/todoist': async ({ sql, userId, env, body }) =>
      putTodoistSettings(sql, userId, await body(), env),
    'DELETE /tasks/todoist': ({ sql, userId }) => deleteTodoistSettings(sql, userId),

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
    'GET /tasks/enrichment-settings': (context) =>
      ownerOnly(context, 'AI Today settings are limited to the mailbox owner', () =>
        getEnrichmentSettings(context.sql, context.userId),
      ),
    'PUT /tasks/enrichment-settings': (context) =>
      ownerOnly(context, 'AI Today settings are limited to the mailbox owner', async () =>
        putEnrichmentSettings(context.sql, context.userId, await context.body()),
      ),
    'POST /tasks/image-upload': ({ request, sql, userId, env }) =>
      postImageUpload(
        request,
        { put, allowRequest, sql, userId, report: reportPlain(env) },
        env.BLOB_READ_WRITE_TOKEN,
      ),
    'GET /tasks/document-image': ({ url, sql, userId, env }) =>
      getDocumentImageUrl(url, userId, {
        issueSignedToken,
        presignUrl,
        sql,
        token: env.BLOB_READ_WRITE_TOKEN,
      }),
    'GET /tasks/interests': ({ sql, userId }) => getInterests(sql, userId),
    'PUT /tasks/interests': async ({ sql, userId, body }) =>
      putInterests(sql, userId, await body()),
    'GET /tasks/daily-note-seed': ({ sql, userId }) => getDailyNoteSeed(sql, userId),
    'PUT /tasks/daily-note-seed': async ({ sql, userId, body }) =>
      putDailyNoteSeed(sql, userId, await body()),
    'GET /tasks': ({ sql, userId, url }) => getTasks(sql, userId, url),
    'POST /tasks': async ({ sql, userId, env, body }) => postTasks(sql, userId, await body(), env),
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
        await runObjectCleanup(env, (error) =>
          captureHandledException('object_cleanup', error, env),
        );
      } catch (error) {
        captureHandledException('scheduled', error, env);
      }
    },
  },
});

export { Internal };
export default worker;
