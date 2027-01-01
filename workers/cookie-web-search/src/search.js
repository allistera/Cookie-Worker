// Meilisearch ranks mail, documents and tasks. Calendar and file results come
// directly from owned Postgres rows and share the scoped page.
import { searchFiles } from './files.js';
import { localNow, searchEvents } from './events.js';
import { validDate } from '../../../shared/availabilityTime.js';
import { hasMailOnlyFilters, planMailQuery } from './mailQuery.js';
import {
  MESSAGES_INDEX,
  escapeFilter,
  hybridSearch as realHybridSearch,
  federatedSearch as realFederatedSearch,
} from '../../../shared/meili.js';
import { DOCUMENTS_INDEX } from '../../../shared/meili/documents.js';
import { TASKS_INDEX } from '../../../shared/meili/tasks.js';
import { isTransientMeiliError } from '../../../shared/meiliErrors.js';
import { createTimings } from '../../../shared/performance.js';
import { setSpanAttributes } from '../../../shared/tracing.js';
import { captureHandledException } from './sentry.js';

const MAX_QUERY_CHARS = 500;
// ids= reads: more than a drawer answer cites (ten per search), fewer than a page.
const MAX_IDS = 20;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RESULTS = 20;

// GET /search?scope=… defaults and cap. Fixed by the response contract the
// frontend is built against — see handleScopedSearch.
const DEFAULT_SCOPED_LIMIT = 20;
const MAX_SCOPED_LIMIT = 50;
// Verified mail pagination scans only the first 1,000 indexed hits. Reaching
// this bound is reported separately from a confirmed end of results.
const VERIFIED_MAIL_SCAN_CAP = 1000;
const SCOPES = new Set(['all', 'mail', 'documents', 'tasks', 'events', 'files']);

/**
 * @typedef {{
 *   hybridSearch: (env: any, descriptor: any, query: {userId: string, text?: string, filter?: string, limit: number, semanticRatio?: number, sort?: string[]}, client?: any) => Promise<{id: string}[]>,
 *   federatedSearch: (env: any, units: import('../../../shared/meili.js').FederatedSearchUnit[], options: {userId: string, limit: number, offset?: number}, client?: any) => Promise<{hits: {id: string, _federation: any}[], estimatedTotalHits: number}>,
 * }} SearchDeps
 */

/** @type {SearchDeps} */
const DEFAULT_DEPS = { hybridSearch: realHybridSearch, federatedSearch: realFederatedSearch };

// What a trace may say about a search: its shape and its outcome, never its
// text. Scope, mode, legs and outcome come from fixed vocabularies; the
// counts (hits, hydrated rows, estimated total, verified batches) are what
// make a slow or empty search explainable in Honeycomb — hits that did not
// hydrate are stale index entries, and hits of zero on a hybrid query is a
// relevance question rather than an availability one.

/** @param {string} message */
function invalidRequest(message) {
  setSpanAttributes({ 'cookie.search.outcome': 'invalid' });
  return Response.json({ error: message }, { status: 400 });
}

// A query the mail search language can't read (see mailQuery.js). The
// code tells Cookie-Web to show the message to the user as it is.
/** @param {string} message */
function invalidQuery(message) {
  setSpanAttributes({ 'cookie.search.outcome': 'invalid_query' });
  return Response.json({ error: message, code: 'invalid_query' }, { status: 400 });
}

/**
 * One compiled branch of a mail query as a federatedSearch unit. Semantic
 * ranking needs words to rank by, and ignores -words, so a branch without
 * positive words or with -words runs keyword-only.
 * @param {{q: string, filter: string, positive: boolean, negated: boolean}} branch
 * @param {boolean} semantic
 * @returns {import('../../../shared/meili.js').FederatedSearchUnit}
 */
function mailUnit(branch, semantic) {
  return {
    descriptor: MESSAGES_INDEX,
    q: branch.q,
    filter: branch.filter,
    ...(semantic && branch.positive && !branch.negated ? {} : { semantic: false }),
  };
}

/**
 * The mail units for a compiled query. When no branch has words to rank by,
 * there is no relevance signal, so every branch sorts newest first (one
 * branch or several: federation merges same-sort queries by that sort).
 * @param {{q: string, filter: string, positive: boolean, negated: boolean}[]} branches
 * @param {boolean} semantic
 * @param {boolean} [recency] false leaves sorting to the caller
 */
function mailUnits(branches, semantic, recency = !branches.some((branch) => branch.positive)) {
  return branches.map((branch) => ({
    ...mailUnit(branch, semantic),
    ...(recency ? { sort: ['sent_at:desc'] } : {}),
  }));
}

// A failure retrieving indexed results is a 503 for
// the user and worth a Sentry issue on its first occurrence rather than a
// log line that reaches Workers Logs one request in five. A gateway blip
// (502-504 or 520-530 from the tunnel, or the SDK's disguised parse error)
// and a rejection by Meilisearch itself (a filter on an attribute the index
// does not declare filterable, say) need different fixes, so they are
// reported under different operation names and stay separate issues.
/**
 * @param {unknown} error
 * @param {any} env
 * @param {{event: string, scope: string, mode: string}} context
 */
function searchUnavailable(error, env, context) {
  const transient = isTransientMeiliError(error);
  console.log(
    JSON.stringify({
      event: context.event,
      transient,
      message: /** @type {Error} */ (error).message,
    }),
  );
  setSpanAttributes({ 'cookie.search.outcome': transient ? 'meili_transient' : 'meili_rejected' });
  captureHandledException(
    transient ? 'meili_search_transient' : 'meili_search_rejected',
    error,
    env,
    { scope: context.scope, mode: context.mode },
  );
  return Response.json({ error: 'Search is unavailable' }, { status: 503 });
}

// Fetches the fused result ids in one list-shaped query. Only summary presence
// is exposed here; the generated text remains on the owned-message endpoint.
// Bodies are excluded for the same reason as the emails Worker's fetchEmails:
// results render the stored snippet and fetch the authoritative body only
// when opened.
/**
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {string[]} ids
 */
export function fetchSearchEmails(sql, userId, ids) {
  return sql`
    WITH thread_meta AS MATERIALIZED (
      SELECT DISTINCT ON (pt.thread_id)
        pt.thread_id,
        (
          SELECT newest.id
          FROM messages newest
          WHERE newest.thread_id = pt.thread_id AND newest.user_id = ${userId}
            AND NOT newest.is_deleted
          ORDER BY newest.sent_at DESC, newest.id DESC
          LIMIT 1
        ) AS newest_message_id
      FROM (
        SELECT DISTINCT m2.thread_id
        FROM messages m2
        WHERE m2.user_id = ${userId}
          AND NOT m2.is_deleted
          AND m2.screening_status = 'allowed'
          AND m2.id = ANY(${ids}::uuid[])
      ) pt
    )
    SELECT m.id, m.from_name, m.from_address,
           CASE WHEN jsonb_typeof(m.recipients) = 'string'
                THEN (m.recipients #>> '{}')::jsonb
                ELSE m.recipients END AS recipients,
           m.subject, m.snippet,
           m.sent_at, m.is_unread, m.is_starred,
           m.is_sent, m.is_archived, m.scheduled_for,
           CASE WHEN m.scheduled_for > now() THEN m.smart_snooze END AS smart_snooze,
           m.follow_up_at, ai.spam_score, ai.spam_verdict,
           -- Email Expiry: when the sweep will delete the message, for the list
           -- marker; see the emails Worker's fetchEmails.
           expiring.expires_at,
           (
             NULLIF(BTRIM(t.ai_summary), '') IS NOT NULL
             AND t.ai_summary_message_id = tmeta.newest_message_id
           ) AS has_ai_summary,
           (m.body_html IS NOT NULL) AS has_html,
           EXISTS (SELECT 1 FROM attachments a WHERE a.message_id = m.id) AS has_attachments,
           COALESCE(
             json_agg(json_build_object('name', l.name, 'color', l.color, 'kind', l.kind)
                      ORDER BY l.name)
               FILTER (WHERE l.id IS NOT NULL),
             '[]'
           ) AS labels,
           CASE WHEN c.id IS NULL THEN NULL
                ELSE json_build_object('id', c.id, 'name', c.name, 'color', c.color)
           END AS category
    FROM messages m
    JOIN threads t ON t.id = m.thread_id AND t.user_id = m.user_id
    JOIN thread_meta tmeta ON tmeta.thread_id = m.thread_id
    LEFT JOIN message_ai ai ON ai.message_id = m.id
    LEFT JOIN email_categories c ON c.id = m.category_id AND c.user_id = m.user_id
    LEFT JOIN message_labels ml ON ml.message_id = m.id
    LEFT JOIN labels l ON l.id = ml.label_id
    LEFT JOIN message_expires_at_batch(${userId}, ${ids}::uuid[]) expiring
      ON expiring.message_id = m.id
    WHERE m.user_id = ${userId}
      AND NOT m.is_deleted
      AND m.screening_status = 'allowed'
      AND m.id = ANY(${ids}::uuid[])
    GROUP BY m.id, t.ai_summary, t.ai_summary_message_id, tmeta.newest_message_id, ai.spam_score, ai.spam_verdict, expiring.expires_at, c.id
  `;
}

// Ported from cookie-web-tasks/src/documents/documents.js's fetchSearchDocuments, narrowed
// to the fields the federated response contract exposes for a document hit
// (type "document" — see mergeFederatedResults). user_id is a second gate on
// top of the escaped filter federatedSearch already applied in Meilisearch —
// same belt-and-suspenders pattern fetchSearchEmails uses above.
/**
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {string[]} ids
 */
function fetchSearchDocuments(sql, userId, ids) {
  return sql`
    SELECT d.id, d.title, d.tags, d.starred, d.updated_at
    FROM documents d
    WHERE d.user_id = ${userId} AND d.id = ANY(${ids}::uuid[])
  `;
}

// Task hits hydrate the fields the Tasks view needs to render and open a
// result: projectId routes to /tasks?project=…&task=…, and completedAt is
// belt-and-suspenders — the tasks leg filters `completed = false` in
// Meilisearch, but a stale index could still surface one.
/**
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {string[]} ids
 */
function fetchSearchTasks(sql, userId, ids) {
  return sql`
    SELECT t.id, t.content, t.description, t.project_id AS "projectId",
           to_char(t.due_date, 'YYYY-MM-DD') AS "dueDate", t.completed_at AS "completedAt"
    FROM task_items t
    WHERE t.user_id = ${userId} AND t.id = ANY(${ids}::uuid[])
  `;
}

// Hydrates a Meilisearch id list into full email rows (in id order) and
// wraps them in the search response shape.
/**
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {string[]} ids
 * @param {ReturnType<typeof createTimings>} timing
 */
async function respondWithEmails(sql, userId, ids, timing) {
  if (ids.length === 0) {
    setSpanAttributes({ 'cookie.search.hydrated': 0, 'cookie.search.outcome': 'ok' });
    return timing.response(Response.json({ emails: [] }));
  }

  const rows = await timing.run('hydrate', () => fetchSearchEmails(sql, userId, ids));
  const byId = new Map(rows.map((/** @type {any} */ row) => [row.id, row]));
  const emails = ids.map((id) => byId.get(id)).filter(Boolean);

  setSpanAttributes({ 'cookie.search.hydrated': emails.length, 'cookie.search.outcome': 'ok' });
  return timing.response(Response.json({ emails }));
}

// Message search. hits carry only ids (attributesToRetrieve inside
// hybridSearch), so the rows still come from Postgres via respondWithEmails.
// Meilisearch is required: a failure here is an error (503), never a silent
// fallback.
/**
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {{q: string, filter: string, positive: boolean, negated: boolean}[]} branches
 *   compiled by planMailQuery
 * @param {any} env
 * @param {boolean} semantic false when mode=keyword — forces keyword-only
 *   (semanticRatio 0) so type-ahead never spends an embedding call.
 * @param {SearchDeps} deps
 */
async function searchViaMeili(sql, userId, branches, env, semantic, deps) {
  const timing = createTimings();
  setSpanAttributes({ 'cookie.search.legs': MESSAGES_INDEX.name });
  let hits;
  try {
    if (branches.length === 1) {
      const [branch] = branches;
      hits = await timing.run('meili', () =>
        deps.hybridSearch(env, MESSAGES_INDEX, {
          userId,
          text: branch.q,
          filter: branch.filter,
          limit: RESULTS,
          // mode=keyword maps to semanticRatio 0 — Meilisearch's keyword-only
          // setting, matching the old Postgres keyword leg. Omitting the key
          // entirely (rather than sending semanticRatio: undefined) lets
          // hybridSearch fall back to the index descriptor's default ratio.
          // -words are keyword-only too: semantic matching ignores them.
          ...(semantic && !branch.negated ? {} : { semanticRatio: 0 }),
          // No words to rank by means no relevance signal, so fall back to
          // newest-first — what the recency leg did.
          ...(branch.positive ? {} : { sort: ['sent_at:desc'] }),
        }),
      );
    } else {
      // OR across free text: one query per branch, merged by Meilisearch.
      const page = await timing.run('meili', () =>
        deps.federatedSearch(env, mailUnits(branches, semantic), { userId, limit: RESULTS }),
      );
      hits = page.hits;
    }
  } catch (error) {
    return timing.response(
      searchUnavailable(error, env, {
        event: 'message_search_meili_failed',
        scope: 'mail',
        mode: semantic ? 'hybrid' : 'keyword',
      }),
    );
  }

  setSpanAttributes({ 'cookie.search.hits': hits.length });
  const ids = hits.map((hit) => hit.id);
  return await respondWithEmails(sql, userId, ids, timing);
}

/**
 * GET /search?q=… — hybrid (keyword + semantic) search over the authenticated
 * user's messages, served by Meilisearch. A Meilisearch failure returns 503
 * rather than degrading to anything else. Response shape matches the emails
 * Worker's GET /emails.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {URL} url
 * @param {{OPENAI_API_KEY?: string}} env
 * @param {SearchDeps} [deps]
 */
export async function handleSearch(sql, userId, url, env, deps = DEFAULT_DEPS) {
  // scope=all|mail|documents is the federated (mail + documents) path added
  // for Cookie's cross-content search; its own fixed response shape (see
  // handleScopedSearch) is unrelated to the shape below, which Cookie-iOS
  // depends on byte-for-byte. Absent scope keeps that behavior untouched.
  const scope = url.searchParams.get('scope');
  if (scope) return handleScopedSearch(sql, userId, url, env, scope, deps);

  // ids=<uuid,...> hydrates known messages in the order given, in the same
  // response shape as a query, without touching Meilisearch. The assistant
  // drawer uses it to show the emails an answer listed as the inbox list's
  // results (Cookie-Web stores/inbox.js showAssistantEmails); the ids come
  // from Meilisearch sources the owner's tenant token already scoped, and
  // fetchSearchEmails gates on the owner again.
  const ids = url.searchParams.get('ids');
  if (ids !== null) {
    const list = ids.split(',').map((id) => id.trim());
    if (list.length === 0 || list.length > MAX_IDS || !list.every((id) => UUID.test(id))) {
      return invalidRequest(`ids must be 1 to ${MAX_IDS} message ids`);
    }
    setSpanAttributes({
      'cookie.search.scope': 'ids',
      'cookie.search.federated': false,
      'cookie.search.hits': list.length,
    });
    return respondWithEmails(sql, userId, list, createTimings());
  }

  const q = (url.searchParams.get('q') || '').trim();
  const semantic = url.searchParams.get('mode') !== 'keyword';
  setSpanAttributes({
    'cookie.search.scope': 'mail',
    'cookie.search.federated': false,
    'cookie.search.mode': semantic ? 'hybrid' : 'keyword',
  });
  if (!q || q.length > MAX_QUERY_CHARS) {
    return invalidRequest('q is required (max 500 chars)');
  }

  // Compile the query (words, operators, OR/NOT; see mailQuery.js). A query
  // with nothing to search for has no work to do and must not spend AI quota.
  const plan = planMailQuery(q);
  if (!plan.ok) return invalidQuery(plan.error);
  setSpanAttributes({
    'cookie.search.has_text': plan.branches.some((branch) => branch.positive),
    'cookie.search.branches': plan.branches.length,
  });
  if (plan.empty) {
    setSpanAttributes({ 'cookie.search.outcome': 'empty_query' });
    return Response.json({ emails: [] });
  }

  return await searchViaMeili(sql, userId, plan.branches, env, semantic, deps);
}

/** @param {{tag?: string, starred?: true, [key: string]: any}} filters */
function documentsFilterFor(filters) {
  const parts = [];
  if (filters.tag) parts.push(`tags = '${escapeFilter(String(filters.tag))}'`);
  if (filters.starred) parts.push('starred = true');
  return parts.join(' AND ') || undefined;
}

/** @param {URL} url */
function parseScopedLimit(url) {
  const raw = Number(url.searchParams.get('limit'));
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_SCOPED_LIMIT;
  return Math.min(Math.floor(raw), MAX_SCOPED_LIMIT);
}

/** @param {URL} url */
function parseScopedOffset(url) {
  const raw = Number(url.searchParams.get('offset'));
  if (!Number.isFinite(raw) || raw < 0) return 0;
  return Math.floor(raw);
}

// Re-merges federated hits — ordered by Meilisearch's federation ranking —
// with the Postgres rows hydrated for each index, preserving that order. A
// hit whose row never hydrated (e.g. deleted between the Meilisearch query
// and the Postgres read) is dropped, matching the .filter(Boolean) every
// other id-hydration path in this file already does.
/**
 * @param {{id: string, _federation?: {indexUid?: string}}[]} hits
 * @param {any[]} emailRows
 * @param {any[]} documentRows
 * @param {any[]} [taskRows]
 * @param {any[]} [localRows]
 */
export function mergeFederatedResults(
  hits,
  emailRows,
  documentRows,
  taskRows = [],
  localRows = [],
) {
  const localById = new Map(localRows.map((row) => [`${row.type}/${row.id}`, row]));
  const emailsById = new Map(emailRows.map((row) => [row.id, row]));
  const documentsById = new Map(documentRows.map((row) => [row.id, row]));
  const tasksById = new Map(taskRows.map((row) => [row.id, row]));

  return hits
    .map((hit) => {
      const indexUid = hit._federation?.indexUid;
      if (indexUid === 'calendar_events') return localById.get('event/' + hit.id) ?? null;
      if (indexUid === 'files') return localById.get('file/' + hit.id) ?? null;
      if (indexUid === MESSAGES_INDEX.name) {
        const row = emailsById.get(hit.id);
        return row ? { type: 'email', ...row } : null;
      }
      if (indexUid === DOCUMENTS_INDEX.name) {
        const row = documentsById.get(hit.id);
        return row
          ? {
              type: 'document',
              id: row.id,
              title: row.title,
              tags: row.tags,
              starred: row.starred,
              updated_at: row.updated_at,
            }
          : null;
      }
      if (indexUid === TASKS_INDEX.name) {
        const row = tasksById.get(hit.id);
        return row
          ? {
              type: 'task',
              id: row.id,
              content: row.content,
              description: row.description,
              projectId: row.projectId,
              dueDate: row.dueDate,
              completedAt: row.completedAt,
            }
          : null;
      }
      return null;
    })
    .filter(Boolean);
}

/**
 * Opt-in saved-view pagination. Collect up to `limit` hydrated mail rows and
 * one more live hit, so neither estimated totals nor stale indexed rows can
 * manufacture or hide a Next page. The returned cursor is a raw-hit offset.
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} env
 * @param {import('../../../shared/meili.js').FederatedSearchUnit[]} units the mail query's
 *   compiled branches
 * @param {string} query
 * @param {number} limit
 * @param {number} offset
 * @param {SearchDeps} deps
 */
async function handleVerifiedMailPage(sql, userId, env, units, query, limit, offset, deps) {
  const timing = createTimings();
  /** @type {{type: string, [key: string]: any}[]} */
  const results = [];
  let scanOffset = offset;
  let estimatedTotalHits = 0;
  let nextOffset = null;
  let exhausted = false;
  let batches = 0;
  let scanned = 0;

  while (scanOffset < VERIFIED_MAIL_SCAN_CAP) {
    const batchLimit = Math.min(MAX_SCOPED_LIMIT, VERIFIED_MAIL_SCAN_CAP - scanOffset);
    let page;
    try {
      page = await timing.run('meili', () =>
        deps.federatedSearch(env, units, {
          userId,
          limit: batchLimit,
          offset: scanOffset,
        }),
      );
    } catch (error) {
      return timing.response(
        searchUnavailable(error, env, {
          event: 'federated_search_meili_failed',
          scope: 'mail',
          mode: 'keyword',
        }),
      );
    }
    batches += 1;
    scanned += page.hits.length;
    if (scanOffset === offset) estimatedTotalHits = page.estimatedTotalHits;
    if (!page.hits.length) {
      exhausted = true;
      break;
    }

    const mailIds = page.hits
      .filter((hit) => hit._federation?.indexUid === MESSAGES_INDEX.name)
      .map((hit) => hit.id);
    const rows = mailIds.length
      ? await timing.run('hydrate', () => fetchSearchEmails(sql, userId, mailIds))
      : [];
    const byId = new Map();
    for (const row of rows) byId.set(row.id, row);
    for (const [index, hit] of page.hits.entries()) {
      const row = byId.get(hit.id);
      if (!row) continue;
      if (results.length === limit) {
        nextOffset = scanOffset + index;
        break;
      }
      results.push({ type: 'email', ...row });
    }
    if (nextOffset !== null) break;
    scanOffset += page.hits.length;
    if (page.hits.length < batchLimit) {
      exhausted = true;
      break;
    }
  }

  setSpanAttributes({
    'cookie.search.verified_batches': batches,
    'cookie.search.hits': scanned,
    'cookie.search.hydrated': results.length,
    'cookie.search.estimated_total': estimatedTotalHits,
    'cookie.search.outcome': 'ok',
  });
  return timing.response(
    Response.json({
      query,
      results,
      estimatedTotalHits,
      limit,
      offset,
      nextOffset,
      scanLimitReached: nextOffset === null && !exhausted && scanOffset >= VERIFIED_MAIL_SCAN_CAP,
    }),
  );
}

// GET /search?q=…&scope=all|mail|documents|tasks|events — federated mail + documents
// + tasks search via Meilisearch's multi-search federation (shared/meili.js's
// federatedSearch). Single-index scopes run the same federated path with a
// single query unit rather than a separate one, so there is one merge/hydrate
// code path regardless of scope. tag:/is:starred apply to mail and documents;
// the mail-only operators (in:/from:/to:/has:/before:/after:) drop the
// documents leg entirely under scope=all rather than running it with the
// operator silently ignored (see hasMailOnlyFilters). Tasks understand no
// operator at all, so any filter drops the tasks leg the same way.
/**
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {URL} url
 * @param {any} env
 * @param {string} scope
 * @param {SearchDeps} deps
 */
async function handleScopedSearch(sql, userId, url, env, scope, deps) {
  if (!SCOPES.has(scope)) {
    return invalidRequest('scope must be one of: all, mail, documents, tasks, events, files');
  }
  setSpanAttributes({ 'cookie.search.scope': scope, 'cookie.search.federated': true });

  const q = (url.searchParams.get('q') || '').trim();
  if (!q || q.length > MAX_QUERY_CHARS) {
    return invalidRequest('q is required (max 500 chars)');
  }

  const limit = parseScopedLimit(url);
  const offset = parseScopedOffset(url);
  const verifiedPagination = url.searchParams.get('pagination') === 'verified';
  setSpanAttributes({ 'cookie.search.verified': verifiedPagination });
  if (verifiedPagination) {
    if (scope !== 'mail' || url.searchParams.get('mode') !== 'keyword') {
      return invalidRequest('Verified pagination requires mail scope and keyword mode');
    }
    const rawOffset = url.searchParams.get('offset') ?? '0';
    if (
      !/^(0|[1-9]\d*)$/.test(rawOffset) ||
      !Number.isSafeInteger(Number(rawOffset)) ||
      Number(rawOffset) >= VERIFIED_MAIL_SCAN_CAP
    ) {
      return invalidRequest('Verified search offset is out of range');
    }
  }

  const plan = planMailQuery(q);
  if (!plan.ok) return invalidQuery(plan.error);
  setSpanAttributes({
    'cookie.search.has_text': plan.branches.some((branch) => branch.positive),
    'cookie.search.branches': plan.branches.length,
  });
  if (plan.empty) {
    setSpanAttributes({ 'cookie.search.outcome': 'empty_query' });
    return Response.json({ query: q, results: [], estimatedTotalHits: 0, limit, offset });
  }
  // The legs other than mail understand only a plain AND of the older
  // operators: plan.simple, in the old {text, filters} shape. Anything richer
  // (OR, NOT, is:unread, larger:, filename:) drops those legs rather than
  // running them with the operators ignored — the rule mail-only operators
  // already follow below. Mail always runs the compiled branches.
  const spec = plan.simple;
  const hasFilters = !spec || Object.keys(spec.filters).length > 0;

  // Documents have no sender/recipients/attachments/sent date/folder — a
  // mail-only operator under scope=documents has nothing to filter on, so
  // this must not run and return every document as if the operator weren't
  // there (the same failure mode scope=all's leg-dropping avoids).
  if (scope === 'documents' && (!spec || hasMailOnlyFilters(spec.filters))) {
    setSpanAttributes({ 'cookie.search.outcome': 'skipped' });
    return Response.json({ query: q, results: [], estimatedTotalHits: 0, limit, offset });
  }

  // Tasks understand no structured operator at all — not even tag:/is:starred
  // (a task has no tags or star). Same rule as above: any operator under
  // scope=tasks must not run and return every task as if it weren't there.
  if (scope === 'tasks' && hasFilters) {
    setSpanAttributes({ 'cookie.search.outcome': 'skipped' });
    return Response.json({ query: q, results: [], estimatedTotalHits: 0, limit, offset });
  }

  // Filter-only queries (no free text) have no relevance signal, so — like
  // the unscoped mail path — they must not spend an embedding call.
  const hybridMode = url.searchParams.get('mode') !== 'keyword';
  const semantic = hybridMode && plan.branches.some((branch) => branch.positive);
  setSpanAttributes({ 'cookie.search.mode': semantic ? 'hybrid' : 'keyword' });

  const eventFilters = Boolean(
    spec && Object.keys(spec.filters).every((key) => key === 'before' || key === 'after'),
  );
  const wantsFiles = (scope === 'files' || scope === 'all') && !hasFilters;
  const wantsEvents = (scope === 'events' || scope === 'all') && eventFilters;
  if (wantsEvents && spec && Object.values(spec.filters).some((value) => !validDate(value)))
    return invalidRequest('Invalid event date');
  const units = [];
  if (scope === 'mail' || scope === 'all') {
    units.push(...mailUnits(plan.branches, hybridMode, false));
  }
  const wantsDocuments = Boolean(
    spec && (scope === 'documents' || (scope === 'all' && !hasMailOnlyFilters(spec.filters))),
  );
  if (spec && wantsDocuments) {
    units.push({
      descriptor: DOCUMENTS_INDEX,
      q: spec.text,
      filter: documentsFilterFor(spec.filters),
      ...(semantic ? {} : { semantic: false }),
    });
  }
  // No operator applies to tasks, so any filter drops this leg under
  // scope=all (scope=tasks already short-circuited above). Completed tasks
  // stay indexed but out of results — see TASKS_INDEX.
  const wantsTasks = Boolean(spec) && (scope === 'tasks' || (scope === 'all' && !hasFilters));
  if (spec && wantsTasks) {
    units.push({
      descriptor: TASKS_INDEX,
      q: spec.text,
      filter: 'completed = false',
      ...(semantic ? {} : { semantic: false }),
    });
  }

  // No free text means no relevance signal to sort by; fall back to
  // newest-first, mirroring the unscoped mail path's sort:['sent_at:desc']
  // (searchViaMeili). Only safe with one index running — sent_at
  // (messages, epoch seconds) and updated_at (documents, epoch
  // milliseconds) are not cross-comparable, so scope=all with both legs
  // still running gets no sort at all. Several mail branches share sent_at,
  // so they all sort by it.
  const onlyMail = units.every((unit) => unit.descriptor === MESSAGES_INDEX);
  if (onlyMail && !plan.branches.some((branch) => branch.positive)) {
    for (const unit of units) unit.sort = ['sent_at:desc'];
  }
  if (units.length === 1 && units[0].descriptor !== MESSAGES_INDEX && !spec?.text) {
    units[0].sort = ['updated_at:desc'];
  }

  setSpanAttributes({
    'cookie.search.legs': [
      ...units.map((unit) => unit.descriptor.name),
      ...(wantsEvents ? ['calendar_events'] : []),
      ...(wantsFiles ? ['files'] : []),
    ].join(','),
  });

  if (verifiedPagination) {
    return handleVerifiedMailPage(sql, userId, env, units, q, limit, offset, deps);
  }

  const timing = createTimings();
  // On the first page, Meilisearch's offset/limit are always 0 and limit,
  // independent of localRows.length, so overlap the remote search with Postgres.
  const canOverlapMeili = scope !== 'events' && scope !== 'files' && offset === 0;
  const earlyMeili = canOverlapMeili
    ? timing
        .run('meili', () => deps.federatedSearch(env, units, { userId, limit, offset: 0 }))
        .then(
          (value) => /** @type {{ ok: true, value: any }} */ ({ ok: true, value }),
          (error) => /** @type {{ ok: false, error: any }} */ ({ ok: false, error }),
        )
    : null;
  const [foundEvents, files] = await Promise.all([
    wantsEvents
      ? timing.run('calendar', () =>
          searchEvents(
            sql,
            userId,
            {
              text: spec?.text ?? '',
              now: localNow(url.searchParams.get('timeZone')),
              after: spec?.filters.after,
              before: spec?.filters.before,
              timeZone: url.searchParams.get('timeZone') ?? undefined,
            },
            env,
          ),
        )
      : Promise.resolve({ events: [], truncated: false, googleError: null }),
    wantsFiles
      ? timing.run('files', () => searchFiles(sql, userId, spec?.text ?? ''))
      : Promise.resolve([]),
  ]);
  const events = foundEvents.events;
  // Alternate local result types so either one can be found on the first page.
  const localRows = [];
  for (let i = 0; i < Math.max(events.length, files.length); i++) {
    if (files[i]) localRows.push(files[i]);
    if (events[i]) localRows.push(events[i]);
  }
  const eventMeta = wantsEvents
    ? {
        truncated: foundEvents.truncated,
        ...(foundEvents.googleError ? { googleError: foundEvents.googleError } : {}),
      }
    : {};
  if (scope === 'events' || scope === 'files') {
    const results = localRows.slice(offset, offset + limit);
    setSpanAttributes({
      'cookie.search.mode': 'keyword',
      'cookie.search.hits': results.length,
      'cookie.search.hydrated': results.length,
      'cookie.search.estimated_total': localRows.length,
      'cookie.search.outcome': 'ok',
    });
    return timing.response(
      Response.json({
        query: q,
        results,
        estimatedTotalHits: localRows.length,
        limit,
        offset,
        ...eventMeta,
      }),
    );
  }

  // Slot one local result after the first indexed hit in every group of four.
  // Work in raw hits before hydration so a stale id cannot shift the next
  // page. Once either side runs out, the other fills every remaining slot.
  // Read enough preceding ids to locate the actual end of the indexed
  // results. The estimated total can be wrong in either direction. The
  // overlap is bounded by the number of local matches, even for a deep link.
  const indexedOffset = Math.max(0, offset - localRows.length);
  const preceding =
    offset - Math.min(localRows.length, Math.floor((offset + 2) / 4)) - indexedOffset;
  const indexedLimit = limit + preceding;
  let federated;
  try {
    if (earlyMeili) {
      const outcome = await earlyMeili;
      if (!outcome.ok) throw outcome.error;
      federated = outcome.value;
    } else {
      federated = await timing.run('meili', () =>
        deps.federatedSearch(env, units, { userId, limit: indexedLimit, offset: indexedOffset }),
      );
    }
  } catch (error) {
    return timing.response(
      searchUnavailable(error, env, {
        event: 'federated_search_meili_failed',
        scope,
        mode: semantic ? 'hybrid' : 'keyword',
      }),
    );
  }
  if (localRows.length) {
    let indexed = Math.min(preceding, federated.hits.length);
    let localIndex = offset - indexedOffset - indexed;
    const hits = [];
    for (let position = offset; hits.length < limit; position++) {
      if (
        localIndex < localRows.length &&
        (position % 4 === 1 || indexed >= federated.hits.length)
      ) {
        const row = localRows[localIndex++];
        hits.push({
          id: row.id,
          _federation: { indexUid: row.type === 'file' ? 'files' : 'calendar_events' },
        });
      } else if (indexed < federated.hits.length) hits.push(federated.hits[indexed++]);
      else break;
    }
    const seen = indexedOffset + federated.hits.length;
    const total =
      federated.hits.length < indexedLimit ? seen : Math.max(seen, federated.estimatedTotalHits);
    federated = { hits, estimatedTotalHits: total + localRows.length };
  }
  setSpanAttributes({
    'cookie.search.hits': federated.hits.length,
    'cookie.search.estimated_total': federated.estimatedTotalHits,
  });

  const mailIds = federated.hits
    .filter((hit) => hit._federation?.indexUid === MESSAGES_INDEX.name)
    .map((hit) => hit.id);
  const documentIds = federated.hits
    .filter((hit) => hit._federation?.indexUid === DOCUMENTS_INDEX.name)
    .map((hit) => hit.id);
  const taskIds = federated.hits
    .filter((hit) => hit._federation?.indexUid === TASKS_INDEX.name)
    .map((hit) => hit.id);

  const [emailRows, documentRows, taskRows] = await timing.run('hydrate', () =>
    Promise.all([
      mailIds.length ? fetchSearchEmails(sql, userId, mailIds) : Promise.resolve([]),
      documentIds.length ? fetchSearchDocuments(sql, userId, documentIds) : Promise.resolve([]),
      taskIds.length ? fetchSearchTasks(sql, userId, taskIds) : Promise.resolve([]),
    ]),
  );

  const results = mergeFederatedResults(
    federated.hits,
    emailRows,
    documentRows,
    taskRows,
    localRows,
  );
  setSpanAttributes({ 'cookie.search.hydrated': results.length, 'cookie.search.outcome': 'ok' });

  return timing.response(
    Response.json({
      query: q,
      results,
      estimatedTotalHits: federated.estimatedTotalHits,
      limit,
      offset,
      ...eventMeta,
    }),
  );
}
