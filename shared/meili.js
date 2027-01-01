import { Meilisearch, MeilisearchApiError } from 'meilisearch';
import { isTransientMeiliError } from './meiliErrors.js';

export { MESSAGES_INDEX } from './meili/messages.js';

const MEILI_VPC_BASE_URL = 'http://meilisearch:7700';

/**
 * Checks whether Meilisearch is configured for this environment. Used
 * by the sync paths (mail-app-ingest, cookie-web-tasks) to no-op when
 * Meilisearch isn't configured.
 *
 * @param {any} env
 * @returns {boolean}
 */
export function meiliAvailable(env) {
  return Boolean((env.MEILISEARCH_VPC || env.MEILISEARCH_URL) && env.MEILISEARCH_API_KEY);
}

// Folder predicates. This is the ground truth for folder-filter semantics —
// see meiliMessageFilter below, which builds a Meilisearch filter expression
// from these:
//
//   all      NOT deleted
//   done     NOT deleted AND archived
//   sent     NOT deleted AND NOT archived AND is_sent
//   spam     NOT deleted AND NOT archived AND NOT sent AND spam_verdict = 'spam'
//   snoozed  NOT deleted AND NOT archived AND NOT sent AND spam_verdict <> 'spam' AND scheduled_for > now()
//   inbox    NOT deleted AND NOT archived AND NOT sent AND spam_verdict <> 'spam' AND (scheduled_for IS NULL OR scheduled_for <= now())
//   trash    is_deleted = true (not a value cookie-web-search's mailQuery.js MAIL_FOLDERS produces
//            today, but included so this stays correct if that changes —
//            see meiliMessageFilter's own comment)
//   (none)   NOT deleted (search includes Done)
//
// is_spam stands in for spam_verdict = 'spam' (computed at index time from
// message_ai, false when there is no ai row — same as folderClause's
// COALESCE(ai.spam_verdict, 'inbox') <> 'spam'). scheduled_for is epoch
// seconds with 0 for NULL, so `scheduled_for <= now` alone covers Postgres's
// "IS NULL OR <= now()", and `scheduled_for > now` correctly excludes 0.
//
// @param {string | undefined} folder
// @returns {string[]}
export function folderFilterParts(folder) {
  const now = Math.floor(Date.now() / 1000);
  if (folder === 'all') return ['is_deleted = false'];
  if (folder === 'done') return ['is_deleted = false', 'is_archived = true'];
  if (folder === 'sent') return ['is_deleted = false', 'is_archived = false', 'is_sent = true'];
  if (folder === 'spam') {
    return ['is_deleted = false', 'is_archived = false', 'is_sent = false', 'is_spam = true'];
  }
  if (folder === 'snoozed') {
    return [
      'is_deleted = false',
      'is_archived = false',
      'is_sent = false',
      'is_spam = false',
      `scheduled_for > ${now}`,
    ];
  }
  if (folder === 'inbox') {
    return [
      'is_deleted = false',
      'is_archived = false',
      'is_sent = false',
      'is_spam = false',
      `scheduled_for <= ${now}`,
    ];
  }
  if (folder === 'trash') return ['is_deleted = true'];
  return ['is_deleted = false'];
}

/**
 * Structured message filters (the legacy {text, filters} shape; see cookie-web-search's mailQuery.js) as a Meilisearch filter
 * expression. user_id is added separately by hybridSearch — deliberately
 * absent here so it is never duplicated.
 *
 * from:/to: are exact matches: Postgres did substring, but Meilisearch
 * filters can't express that without the experimental containsFilter, and
 * exact match is the accepted behaviour change for phase 1. to_address is a
 * filterable array on the index, so `=` matches any element, same as labels.
 *
 * in: replaces the SQL folder predicates via folderFilterParts above —
 * cookie-web-search's mailQuery.js MAIL_FOLDERS set is {inbox, sent, spam, snoozed, done, all};
 * "done" is the archived folder ("archived" itself is not a recognized
 * value). in:trash is not currently a value the parser produces (there is
 * no trash folder in FOLDERS today), but the filter it would need —
 * is_deleted = true instead of the default exclusion — is included anyway
 * so this stays correct if that ever changes.
 *
 * @param {Record<string, any>} [filters]
 * @returns {string | undefined}
 */
export function meiliMessageFilter(filters = {}) {
  const parts = [];

  if (filters.from) parts.push(`from_address = '${escapeFilter(String(filters.from))}'`);
  if (filters.to) parts.push(`to_address = '${escapeFilter(String(filters.to))}'`);
  if (filters.tag) parts.push(`labels = '${escapeFilter(String(filters.tag))}'`);
  if (filters.hasAttachment) parts.push('has_attachments = true');
  // A caller may pass any YYYY-MM-DD shape, so `before:2026-13-45` reaches
  // here and parses to NaN. Emitting `sent_at < NaN` makes Meilisearch reject
  // the whole request, which surfaces as a 503 — a typo in a date operator
  // would take search down rather than simply not matching. Skip the clause.
  const before = Date.parse(String(filters.before));
  if (filters.before && Number.isFinite(before)) {
    parts.push(`sent_at < ${Math.floor(before / 1000)}`);
  }
  const after = Date.parse(String(filters.after));
  if (filters.after && Number.isFinite(after)) {
    parts.push(`sent_at >= ${Math.floor(after / 1000)}`);
  }

  parts.push(...folderFilterParts(filters.in));

  return parts.join(' AND ') || undefined;
}

const MEILI_REQUEST_TIMEOUT_MS = 15_000;

/**
 * Calls Meilisearch through the private Workers VPC binding when present,
 * rewriting the scheme to `http:` so plaintext `http_port: 7700` is used.
 *
 * @param {any} env
 * @param {RequestInfo | URL} input
 * @param {RequestInit} [init]
 * @returns {Promise<Response>}
 */
export function meiliFetch(env, input, init) {
  if (!env.MEILISEARCH_VPC) return fetch(input, init);
  const url = input instanceof URL ? new URL(input.href) : new URL(String(input));
  url.protocol = 'http:';
  return env.MEILISEARCH_VPC.fetch(url, init);
}

/** @param {any} env */
function meiliHttpClient(env) {
  return async (
    /** @type {Parameters<typeof fetch>[0]} */ input,
    /** @type {Parameters<typeof fetch>[1]} */ init,
  ) => {
    const response = await meiliFetch(env, input, init);
    const text = await response.text();
    let parsed;
    try {
      parsed = text === '' ? undefined : JSON.parse(text);
    } catch (error) {
      throw response.ok ? error : new MeilisearchApiError(response);
    }
    if (!response.ok) throw new MeilisearchApiError(response, parsed);
    return parsed;
  };
}

/**
 * @param {any} env
 * @param {{timeout?: number}} [options]
 * @returns {Meilisearch}
 */
export function createMeiliClient(env, options = {}) {
  const timeout = options.timeout ?? MEILI_REQUEST_TIMEOUT_MS;
  if (!env.MEILISEARCH_VPC) {
    /** @type {Record<string, string>} */
    const headers = {};
    if (env.CF_ACCESS_CLIENT_ID && env.CF_ACCESS_CLIENT_SECRET) {
      headers['CF-Access-Client-Id'] = env.CF_ACCESS_CLIENT_ID;
      headers['CF-Access-Client-Secret'] = env.CF_ACCESS_CLIENT_SECRET;
    }
    return new Meilisearch({
      host: env.MEILISEARCH_URL,
      apiKey: env.MEILISEARCH_API_KEY,
      timeout,
      ...(Object.keys(headers).length ? { requestInit: { headers } } : {}),
    });
  }
  return new Meilisearch({
    host: env.MEILISEARCH_URL || MEILI_VPC_BASE_URL,
    apiKey: env.MEILISEARCH_API_KEY,
    timeout,
    httpClient: meiliHttpClient(env),
  });
}

/**
 * @param {any} env
 * @returns {Meilisearch}
 */
function getClient(env) {
  return createMeiliClient(env);
}

/**
 * Escapes a value for use inside a single-quoted Meilisearch filter string.
 *
 * @param {string} value
 * @returns {string}
 */
export function escapeFilter(value) {
  return value.replace(/[\\']/g, '\\$&');
}

/**
 * Resolves the client to use: the one injected by tests, or a real one built
 * from env.
 *
 * @param {any} env
 * @param {any} [client]
 */
function clientFor(env, client) {
  return client ?? getClient(env);
}

/**
 * Applies an index descriptor's settings — searchable/filterable/sortable
 * attributes, ranking rules, the embedder, and the chat settings that tell
 * Meilisearch's conversational search what the index holds and how to render
 * a hit for the model — in one updateSettings call.
 *
 * @param {any} env
 * @param {any} descriptor an index descriptor, e.g. MESSAGES_INDEX
 * @param {any} [client] injected by tests
 */
export async function configureIndex(env, descriptor, client) {
  const meili = clientFor(env, client);
  const index = meili.index(descriptor.name);
  await completedTask(
    meili,
    index.updateSettings({
      searchableAttributes: descriptor.searchable,
      filterableAttributes: descriptor.filterable,
      sortableAttributes: descriptor.sortable,
      ...(descriptor.rankingRules ? { rankingRules: descriptor.rankingRules } : {}),
      ...(descriptor.typoTolerance ? { typoTolerance: descriptor.typoTolerance } : {}),
      ...(descriptor.chat ? { chat: descriptor.chat } : {}),
      embedders: {
        default: { ...descriptor.embedder, apiKey: env.OPENAI_API_KEY },
      },
    }),
  );
}

// Polling a task costs a request each time, and a write that embeds through
// OpenAI rarely finishes in under a second, so wait 500ms, then 1s, then
// every 2s up to TASK_TIMEOUT_MS.
const TASK_POLL_DELAYS_MS = [500, 1000, 2000];
const TASK_TIMEOUT_MS = 20_000;

/**
 * Polls an already-accepted Meilisearch task until it finishes and rejects
 * unless it succeeded. Exported so batch syncs can enqueue every chunk first
 * and wait for all accepted tasks concurrently.
 *
 * @param {any} env
 * @param {number} taskUid
 * @param {any} [client]
 */
export async function waitForMeiliTask(env, taskUid, client) {
  return pollTask(clientFor(env, client), taskUid);
}

/**
 * @param {Meilisearch} meili
 * @param {number} taskUid
 */
async function pollTask(meili, taskUid) {
  const deadline = Date.now() + TASK_TIMEOUT_MS;
  for (let attempt = 0; ; attempt++) {
    const delay = TASK_POLL_DELAYS_MS[Math.min(attempt, TASK_POLL_DELAYS_MS.length - 1)];
    if (Date.now() + delay > deadline) {
      throw new Error(`Meilisearch task ${taskUid} not finished after ${TASK_TIMEOUT_MS}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, delay));
    let task;
    try {
      task = await meili.tasks.getTask(taskUid);
    } catch (error) {
      // The write was already accepted. Keep polling its task instead of
      // re-enqueuing the document batch after one transient gateway failure.
      if (isTransientMeiliError(error)) continue;
      throw error;
    }
    if (task.status === 'enqueued' || task.status === 'processing') continue;
    if (task.status !== 'succeeded') throw new Error(`Meilisearch task ${taskUid} ${task.status}`);
    return { taskUid, status: task.status };
  }
}

/**
 * Waits for an enqueued write to finish and rejects unless it succeeded.
 * Only writes whose caller acts on the outcome go through here: configureIndex
 * (documents pushed before the embedder exists never get a vector) and
 * addDocuments unless told not to wait (callers stamp search_indexed_at, and a
 * task Meilisearch fails after accepting it must stay unstamped for the drift
 * sweep).
 *
 * @param {Meilisearch} meili
 * @param {import('meilisearch').EnqueuedTaskPromise} pending
 */
async function completedTask(meili, pending) {
  const { taskUid } = await pending;
  return pollTask(meili, taskUid);
}

/**
 * Maps rows through the descriptor's toDocument and pushes them to its index.
 *
 * By default this waits for the task to finish (see completedTask). With
 * `waitForTask: false` it resolves as soon as Meilisearch has accepted the
 * write, for paths that cannot spend up to TASK_TIMEOUT_MS polling inside a
 * waitUntil budget. Such a caller must not stamp search_indexed_at on the
 * result: a task can still fail after acceptance, and only the drift sweep
 * will notice. Meilisearch runs an index's tasks in enqueue order, so a later
 * write still lands after this one.
 *
 * @param {any} env
 * @param {any} descriptor
 * @param {Record<string, unknown>[]} rows
 * @param {any} [client]
 * @param {{waitForTask?: boolean}} [options]
 */
export async function addDocuments(env, descriptor, rows, client, { waitForTask = true } = {}) {
  const meili = clientFor(env, client);
  const index = meili.index(descriptor.name);
  const pending = index.addDocuments(rows.map(descriptor.toDocument), {
    primaryKey: descriptor.primaryKey,
  });
  if (waitForTask) return completedTask(meili, pending);
  const { taskUid, status } = await pending;
  return { taskUid, status };
}

/**
 * Resolves once Meilisearch has accepted the delete, without waiting for it to
 * run: nothing is stamped on a delete, and search hydrates hits from Postgres
 * by id, so a stale id that outlives a failed task is dropped there anyway.
 *
 * @param {any} env
 * @param {any} descriptor
 * @param {string[]} ids
 * @param {any} [client]
 */
export async function deleteDocuments(env, descriptor, ids, client) {
  const { taskUid, status } = await clientFor(env, client)
    .index(descriptor.name)
    .deleteDocuments(ids);
  return { taskUid, status };
}

/**
 * One page of document ids from an index, for the drift sweep's leftover
 * pass. Only ids are retrieved: the sweep compares them with Postgres and
 * never needs the indexed content.
 *
 * @param {any} env
 * @param {any} descriptor
 * @param {{offset?: number, limit: number}} page
 * @param {any} [client]
 * @returns {Promise<{ids: string[], total: number}>}
 */
export async function listDocumentIds(env, descriptor, { offset = 0, limit }, client) {
  const result = await clientFor(env, client)
    .index(descriptor.name)
    .getDocuments({ fields: ['id'], offset, limit });
  const ids = (result.results ?? [])
    .map((doc) => (doc?.id === null || doc?.id === undefined ? '' : String(doc.id)))
    .filter(Boolean);
  return { ids, total: Number(result.total ?? ids.length) };
}

/**
 * Indexing tasks Meilisearch accepted and then failed since `since` — a
 * document it could not index, or an embedder call OpenAI refused. Nothing
 * else notices these: addDocuments callers that do not wait for the task, and
 * the drift sweeps, only see that the row stays unstamped. Only the total and
 * one sample's uid, index, type and error code come back; a task's `details`
 * can name document ids and settings and never needs to leave this function.
 *
 * @param {any} env
 * @param {Date} since
 * @param {any} [client] injected by tests
 * @returns {Promise<{total: number, sample?: {uid: number, indexUid?: string, type: string, errorCode?: string}}>}
 */
export async function failedTasksSince(env, since, client) {
  const result = await clientFor(env, client).tasks.getTasks({
    statuses: ['failed'],
    afterEnqueuedAt: since.toISOString(),
    limit: 1,
  });
  const [task] = result.results;
  return {
    total: result.total,
    ...(task
      ? {
          sample: {
            uid: task.uid,
            indexUid: task.indexUid ?? undefined,
            type: task.type,
            errorCode: task.error?.code,
          },
        }
      : {}),
  };
}

/**
 * One hybrid query against an index descriptor. user_id is always filtered:
 * Postgres did that with a WHERE clause, and leaving it off here would
 * return another user's rows — it is the only thing separating users once
 * retrieval leaves Postgres.
 *
 * @param {any} env
 * @param {any} descriptor
 * @param {{userId: string, text?: string, filter?: string, limit: number, semanticRatio?: number, sort?: string[]}} query
 * @param {any} [client]
 * @returns {Promise<{id: string}[]>}
 */
export async function hybridSearch(env, descriptor, query, client) {
  const index = clientFor(env, client).index(descriptor.name);
  const filters = [`user_id = '${escapeFilter(query.userId)}'`];
  // Parenthesized so an OR inside the caller's filter can't escape the
  // user_id conjunction.
  if (query.filter) filters.push(`(${query.filter})`);

  const result = await index.search(query.text ?? '', {
    limit: query.limit,
    filter: filters.join(' AND '),
    attributesToRetrieve: ['id'],
    ...(query.text && descriptor.rankingScoreThreshold !== undefined
      ? { rankingScoreThreshold: descriptor.rankingScoreThreshold }
      : {}),
    ...(query.sort ? { sort: query.sort } : {}),
    hybrid: {
      embedder: 'default',
      semanticRatio: query.semanticRatio ?? descriptor.semanticRatio,
    },
  });
  return result.hits.map((hit) => ({ id: hit.id }));
}

/**
 * One index's leg of a federatedSearch call. Pagination (limit/offset) is
 * deliberately not here — Meilisearch federation paginates the merged result
 * list, not each query, so it lives in federatedSearch's `options` instead.
 *
 * @typedef {{
 *   descriptor: any,
 *   q?: string,
 *   filter?: string,
 *   semantic?: boolean,
 *   semanticRatio?: number,
 *   weight?: number,
 *   sort?: string[],
 * }} FederatedSearchUnit
 */

/**
 * Federated (cross-index) search via Meilisearch's /multi-search endpoint
 * with `federation` set, merging hits from several indexes into one
 * relevance-ranked list instead of running one index at a time. Mirrors
 * hybridSearch's security guarantee: user_id is filtered inside this
 * function for every unit, so a caller can never omit it for one leg of a
 * federated query.
 *
 * `semantic: false` on a unit omits `hybrid` entirely for that query (plain
 * keyword search, no embedding call) — matching the "mode=keyword is
 * keyword-only, no hybrid" contract type-ahead relies on. Any other value
 * (including undefined) applies hybrid at the unit's semanticRatio, falling
 * back to the descriptor's default.
 *
 * @param {any} env
 * @param {FederatedSearchUnit[]} units
 * @param {{userId: string, limit: number, offset?: number}} options
 * @param {any} [client]
 * @returns {Promise<{hits: {id: string, _federation: any}[], estimatedTotalHits: number}>}
 */
export async function federatedSearch(env, units, options, client) {
  const meili = clientFor(env, client);
  const userFilter = `user_id = '${escapeFilter(options.userId)}'`;

  const queries = units.map((unit) => {
    const filters = [userFilter];
    if (unit.filter) filters.push(`(${unit.filter})`);

    return {
      indexUid: unit.descriptor.name,
      q: unit.q ?? '',
      filter: filters.join(' AND '),
      attributesToRetrieve: ['id'],
      ...(unit.q && unit.descriptor.rankingScoreThreshold !== undefined
        ? { rankingScoreThreshold: unit.descriptor.rankingScoreThreshold }
        : {}),
      ...(unit.sort ? { sort: unit.sort } : {}),
      ...(unit.semantic === false
        ? {}
        : {
            hybrid: {
              embedder: 'default',
              semanticRatio: unit.semanticRatio ?? unit.descriptor.semanticRatio,
            },
          }),
      ...(unit.weight !== undefined ? { federationOptions: { weight: unit.weight } } : {}),
    };
  });

  const result = await meili.multiSearch({
    federation: { limit: options.limit, offset: options.offset ?? 0 },
    queries,
  });

  return {
    hits: result.hits.map((hit) => ({ id: hit.id, _federation: hit._federation })),
    estimatedTotalHits: result.estimatedTotalHits ?? result.hits.length,
  };
}
