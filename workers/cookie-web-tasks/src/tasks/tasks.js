// The GET (tasks + digest + news) and POST (complete/reschedule) handlers for
// AI Today's task list.

import { isCalendarDate, updateTaskItem } from './taskItems.js';
import { extractOtpCode, LIVE_CODE_WINDOW_MINUTES } from '../../../../shared/otpCode.js';
import { validId } from '../../../../shared/pagination.js';

const RESULTS = 25;
const LIVE_CODE_LIMIT = 3;
const LIVE_MAIL_LIMIT = 10;

// The authenticated user's gathered tasks, most-pressing first: soonest due,
// then highest priority. Two sources are unioned: AI-extracted email action
// items from the overnight enricher's `tasks` table (restricted to
// source = 'email' - any other row left over from a retired source is
// ignored), and Cookie's own built-in top-level task_items. Both are scoped
// to due today or overdue - AI Today is a daily view, so anything
// due later would just be backlog noise here. `date` lets the caller pick
// which day is "today"; a missing or invalid one falls back to the
// database's CURRENT_DATE. A gathered task with no due date at all has no
// "today" claim to make either way, but is shown anyway since there is no
// future date to defer it by; a task_item with no due date is backlog, not
// "today", so it is excluded rather than shown by default.
/** @param {import('postgres').Sql} sql @param {string} userId @param {string | null} date */
export function fetchTasks(sql, userId, date) {
  return sql`
    SELECT * FROM (
      SELECT t.id, t.source, t.content, t.description,
             to_char(t.due_date, 'YYYY-MM-DD') AS due_date,
             t.priority, t.url, t.message_id, t.gathered_at,
             m.from_address AS reply_to, m.subject AS message_subject, t.created_at,
             NULL::text AS due_time, NULL::integer AS duration_minutes,
             NULL::text AS time_zone, NULL::uuid AS project_id, NULL::text AS recurrence
      FROM tasks t
      LEFT JOIN messages m ON m.id = t.message_id AND m.user_id = t.user_id
      WHERE t.user_id = ${userId}
        AND t.source = 'email'
        AND (t.due_date IS NULL OR t.due_date <= COALESCE(${date}::date, CURRENT_DATE))
        -- An action item extracted from mail retires with its source: once
        -- the email is done, the work it described is handled.
        AND (t.message_id IS NULL OR (NOT m.is_archived AND m.screening_status = 'allowed'))
      UNION ALL
      SELECT t.id, 'task' AS source, t.content, t.description,
             to_char(t.due_date, 'YYYY-MM-DD') AS due_date,
             CASE WHEN t.priority < 4 THEN (5 - t.priority)::smallint ELSE NULL::smallint END AS priority,
             NULL::text AS url, NULL::uuid AS message_id,
             NULL::timestamptz AS gathered_at, NULL::text AS reply_to,
             NULL::text AS message_subject, t.created_at,
             to_char(t.due_time, 'HH24:MI') AS due_time, t.duration_minutes,
             t.time_zone, t.project_id, t.recurrence
      FROM task_items t
      WHERE t.user_id = ${userId}
        AND t.kind = 'task'
        AND t.parent_id IS NULL
        AND t.completed_at IS NULL
        AND t.due_date <= COALESCE(${date}::date, CURRENT_DATE)
    ) combined
    ORDER BY due_date ASC NULLS LAST, priority DESC NULLS LAST, created_at DESC
    LIMIT ${RESULTS}
  `;
}

// Recent unread inbox candidates for live verification codes (OTPs), including
// mail still awaiting AI enrichment so a code surfaces immediately on Today.
/** @param {import('postgres').Sql} sql @param {string} userId */
export function fetchLiveCodeCandidates(sql, userId) {
  return sql`
    SELECT m.id, m.from_name, m.from_address, m.subject, m.snippet,
           LEFT(COALESCE(m.body_text, ''), 4000) AS body_text,
           m.sent_at, m.created_at,
           COALESCE(m.rule_expiry_type, ai.expiry_type) AS expiry_type
    FROM messages m
    LEFT JOIN message_ai ai ON ai.message_id = m.id
    WHERE m.user_id = ${userId}
      AND m.is_unread
      AND NOT m.is_deleted
      AND NOT m.is_archived
      AND NOT m.is_sent
      AND m.screening_status = 'allowed'
      AND COALESCE(ai.spam_verdict, 'inbox') <> 'spam'
      AND (m.scheduled_for IS NULL OR m.scheduled_for <= now())
      AND m.created_at >= now() - (${LIVE_CODE_WINDOW_MINUTES} * interval '1 minute')
      AND m.sent_at >= now() - interval '1 hour'
    ORDER BY m.created_at DESC, m.id DESC
    LIMIT 15
  `;
}

// Live inbox items that matter right now: due sent follow-ups, woken snoozes,
// and unread high-priority / Important-category mail from the last 24 hours.
/** @param {import('postgres').Sql} sql @param {string} userId */
export function fetchLiveMail(sql, userId) {
  return sql`
    SELECT m.id, m.from_name, m.from_address, m.subject, m.snippet,
           ai.preview AS ai_preview, m.sent_at, m.is_unread, m.is_sent,
           m.scheduled_for, m.follow_up_at,
           CASE
             WHEN m.is_sent AND m.follow_up_at <= now() THEN 'follow_up'
             WHEN m.scheduled_for IS NOT NULL AND m.scheduled_for <= now() THEN 'snoozed'
             ELSE 'important'
           END AS reason,
           CASE
             WHEN m.is_sent THEN m.follow_up_at
             ELSE COALESCE(m.scheduled_for, m.sent_at)
           END AS sort_at
    FROM messages m
    LEFT JOIN message_ai ai ON ai.message_id = m.id
    LEFT JOIN email_categories c ON c.id = m.category_id AND c.user_id = m.user_id
    WHERE m.user_id = ${userId}
      AND NOT m.is_deleted
      AND NOT m.is_archived
      AND m.screening_status = 'allowed'
      AND (
        (
          m.is_sent
          AND m.follow_up_at <= now()
          AND NOT EXISTS (
            SELECT 1 FROM messages reply
            WHERE reply.user_id = m.user_id AND reply.thread_id = m.thread_id
              AND NOT reply.is_sent AND NOT reply.is_deleted AND reply.sent_at > m.sent_at
              AND reply.screening_status = 'allowed'
          )
        )
        OR (
          NOT m.is_sent
          AND ai.status = 'completed'
          AND COALESCE(ai.spam_verdict, 'inbox') <> 'spam'
          AND COALESCE(m.rule_expiry_type, ai.expiry_type) IS DISTINCT FROM 'code'
          AND (
            (m.scheduled_for IS NOT NULL AND m.scheduled_for <= now())
            OR (
              m.is_unread
              AND m.scheduled_for IS NULL
              AND m.sent_at >= now() - interval '24 hours'
              AND (ai.priority = 'high' OR lower(btrim(c.name)) = 'important')
            )
          )
        )
      )
    ORDER BY sort_at DESC, m.id DESC
    LIMIT ${LIVE_MAIL_LIMIT}
  `;
}

/** @param {any[]} rows */
export function buildLiveCodes(rows) {
  const codes = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const result = extractOtpCode({
      subject: row.subject,
      bodyText: row.body_text,
      snippet: row.snippet,
      expiryType: row.expiry_type,
    });
    if (!result.matched) continue;
    codes.push({
      message_id: row.id,
      from_name: row.from_name ?? null,
      from_address: row.from_address ?? '',
      subject: row.subject ?? '',
      code: result.code,
      snippet: row.snippet ?? '',
      received_at: row.created_at ?? row.sent_at,
    });
    if (codes.length >= LIVE_CODE_LIMIT) break;
  }
  return codes;
}

/** @param {any[]} rows @param {Set<string>} excludeIds */
export function buildLiveMail(rows, excludeIds = new Set()) {
  const items = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row?.id || excludeIds.has(row.id)) continue;
    items.push({
      message_id: row.id,
      from_name: row.from_name ?? null,
      from_address: row.from_address ?? '',
      subject: row.subject ?? '',
      preview: String(row.ai_preview ?? '').trim() || String(row.snippet ?? '').trim(),
      sent_at: row.sent_at,
      sort_at: row.sort_at ?? row.sent_at,
      reason: row.reason === 'follow_up' || row.reason === 'snoozed' ? row.reason : 'important',
      unread: Boolean(row.is_unread),
      is_sent: Boolean(row.is_sent),
      follow_up_at: row.follow_up_at ?? null,
      scheduled_for: row.scheduled_for ?? null,
    });
  }
  return items;
}

// The newest whole-mailbox summary of each kind AI Today shows, written by
// the data-enricher Worker: the legacy 'daily_digest' kind now carries
// three-tier inbox triage, 'daily_news' carries the news round-up and
// 'news_picks' the stories picked for its last section. These are the rows
// carrying no message_id. One statement returns at most one row per kind, each
// with its kind, rather than a read for each.
/** @param {import('postgres').Sql} sql @param {string} userId */
export function fetchLatestSummaries(sql, userId) {
  return sql`
    SELECT DISTINCT ON (s.kind) s.kind, s.summary, s.raw, s.created_at
    FROM summaries s
    WHERE s.user_id = ${userId}
      AND s.kind IN ('daily_digest', 'daily_news', 'news_picks')
      AND s.message_id IS NULL
      -- A generated overview or topic title can mention a contributor that is
      -- no longer visible. Hide that whole snapshot, not just its linked items.
      AND (s.kind <> 'daily_digest' OR NOT EXISTS (
        SELECT 1 FROM messages held
        WHERE held.user_id = s.user_id AND held.screening_status <> 'allowed'
          AND CASE WHEN jsonb_typeof(s.raw -> 'source_message_ids') = 'array'
            THEN (s.raw -> 'source_message_ids') ? held.id::text
            ELSE held.created_at <= s.created_at AND held.sent_at > s.created_at - interval '1 day'
          END
      ))
    ORDER BY s.kind, s.created_at DESC
  `;
}

// Only ever hand the browser a real web link. The Worker already discards
// picks whose url was not among the candidates it fetched, but these links
// leave the app, so the render path does not take that on trust.
/** @param {any} url */
function safeLink(url) {
  try {
    const { protocol } = new URL(url);
    return protocol === 'https:' || protocol === 'http:' ? url : null;
  } catch {
    return null;
  }
}

/** @param {any} items */
function newsItems(items) {
  return (Array.isArray(items) ? items : [])
    .filter((/** @type {any} */ item) => safeLink(item?.url))
    .map((/** @type {any} */ item) => ({
      title: String(item.title ?? ''),
      url: item.url,
      description: String(item.description ?? ''),
      note: String(item.note ?? ''),
      meta: String(item.meta ?? ''),
    }));
}

// Every run replaces the picks. They go once they are a day old, so that failed
// runs, or a switched-off automation, never leave old stories behind.
const PICKS_MAX_AGE_MS = 26 * 3_600_000;

/** @param {string} url */
const withoutTrailingSlash = (url) => url.replace(/\/$/u, '');

// Shape the stored news round-up for the client, dropping anything that is not
// a usable link. The day's picks follow as the last section, without any story
// an earlier section already shows.
/** @param {any} row @param {any} [picksRow] @param {number} [now] */
export function buildNews(row, picksRow = null, now = Date.now()) {
  const sections = [];
  for (const section of Array.isArray(row?.raw?.sections) ? row.raw.sections : []) {
    const items = newsItems(section?.items);
    if (items.length > 0) {
      sections.push({
        emoji: String(section.emoji ?? ''),
        title: String(section.title ?? ''),
        items,
      });
    }
  }
  if (picksRow && now - new Date(picksRow.created_at).getTime() <= PICKS_MAX_AGE_MS) {
    const shown = new Set(
      sections.flatMap((section) => section.items.map((item) => withoutTrailingSlash(item.url))),
    );
    const items = newsItems(picksRow.raw?.items).filter(
      (item) => !shown.has(withoutTrailingSlash(item.url)),
    );
    if (items.length > 0) sections.push({ emoji: '✨', title: 'Picked for you', items });
  }
  if (!row && sections.length === 0) return null;
  return { created_at: (row ?? picksRow).created_at, sections };
}

// Read live message state so stored triage can exclude mail marked Done,
// deleted, or rescheduled after generation.
/** @param {import('postgres').Sql} sql @param {string} userId @param {string[]} ids */
export function fetchMessageStates(sql, userId, ids) {
  return sql`
    SELECT m.id, m.is_unread, m.is_archived, m.archived_at, m.scheduled_for
    FROM messages m
    WHERE m.user_id = ${userId}
      AND m.id = ANY(${ids}::uuid[])
      AND NOT m.is_deleted
      AND m.screening_status = 'allowed'
  `;
}

// Message ids the stored triage cites, in citation order. Written by a model,
// so anything that is not a plain uuid is discarded rather than reaching a
// ::uuid[] cast.
/** @param {any} row */
export function digestMessageIds(row) {
  const topics = Array.isArray(row?.raw?.topics) ? row.raw.topics : [];
  const ids = topics.flatMap((/** @type {any} */ topic) =>
    (Array.isArray(topic?.items) ? topic.items : []).map(
      (/** @type {any} */ item) => item?.message_id,
    ),
  );
  return [...new Set(ids.filter((/** @type {any} */ id) => validId(String(id))))];
}

// Fold live message state into stored triage, excluding Done and rescheduled
// mail and dropping empty priority groups.
// Noise is already category-only, but is sanitized again before it reaches
// the browser because summaries.raw ultimately contains model data.
/** @param {any} row @param {any[]} states @param {number} [now] */
export function buildDigest(row, states, now = Date.now()) {
  if (!row) return null;
  const stateById = new Map(states.map((state) => [state.id, state]));
  const topics = [];
  for (const topic of Array.isArray(row.raw?.topics) ? row.raw.topics : []) {
    const items = (Array.isArray(topic?.items) ? topic.items : [])
      .filter((/** @type {any} */ item) => {
        const state = stateById.get(item?.message_id);
        if (!state) return false;
        if (state.is_archived) return false;
        if (state.scheduled_for && new Date(state.scheduled_for) > new Date(now)) return false;
        return true;
      })
      .map((/** @type {any} */ item) => ({
        message_id: item.message_id,
        headline: String(item.headline ?? ''),
        note: String(item.note ?? ''),
        unread: stateById.get(item.message_id).is_unread,
        done: Boolean(stateById.get(item.message_id).is_archived),
      }));
    if (items.length > 0) {
      topics.push({ emoji: String(topic.emoji ?? ''), title: String(topic.title ?? ''), items });
    }
  }
  const categories = (Array.isArray(row.raw?.noise?.categories) ? row.raw.noise.categories : [])
    .map((/** @type {any} */ item) => ({
      category: item?.category?.trim?.() ?? '',
      count: item?.count,
    }))
    .filter(
      (/** @type {any} */ item) => item.category && Number.isInteger(item.count) && item.count > 0,
    );
  return {
    overview: row.summary ?? '',
    created_at: row.created_at,
    topics,
    noise: {
      count: categories.reduce(
        (/** @type {number} */ total, /** @type {any} */ item) => total + item.count,
        0,
      ),
      categories,
    },
  };
}

// One gathered task owned by the caller, scoped by id alone: postTasks tries
// this table first and falls back to task_items when it comes up empty.
/** @param {import('postgres').Sql} sql @param {string} id @param {string} userId */
export function fetchOwnedTask(sql, id, userId) {
  return sql`
    SELECT t.id
    FROM tasks t
    WHERE t.id = ${id} AND t.user_id = ${userId}
  `;
}

// The schedule of one of the caller's own task_items rows: what completing it
// from AI Today has to hand updateTaskItem when it repeats.
/** @param {import('postgres').Sql} sql @param {string} id @param {string} userId */
function fetchOwnedTaskItemSchedule(sql, id, userId) {
  return sql`
    SELECT t.recurrence, to_char(t.due_date, 'YYYY-MM-DD') AS "dueDate"
    FROM task_items t
    WHERE t.id = ${id} AND t.user_id = ${userId}
  `;
}

// Completing a gathered task removes it from the gathered set; there is no
// done column.
/** @param {import('postgres').Sql} sql @param {string} id @param {string} userId */
export function deleteOwnedTask(sql, id, userId) {
  return sql`
    DELETE FROM tasks t
    WHERE t.id = ${id} AND t.user_id = ${userId}
  `;
}

// Moves a gathered task's due date, taking it off today's list until then.
/** @param {import('postgres').Sql} sql @param {string} id @param {string} userId @param {string} dueDate */
export function updateTaskDueDate(sql, id, userId, dueDate) {
  return sql`
    UPDATE tasks t SET due_date = ${dueDate}
    WHERE t.id = ${id} AND t.user_id = ${userId}
    RETURNING t.id, to_char(t.due_date, 'YYYY-MM-DD') AS due_date
  `;
}

// Completes a gathered task: it simply drops out of the gathered set.
/** @param {import('postgres').Sql} sql @param {string} userId @param {any} task */
async function completeTask(sql, userId, task) {
  await deleteOwnedTask(sql, task.id, userId);
  return Response.json({ ok: true });
}

// Reschedules a gathered task to another day.
/**
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} task
 * @param {string} dueDate
 */
async function rescheduleTask(sql, userId, task, dueDate) {
  const [updated] = await updateTaskDueDate(sql, task.id, userId, dueDate);
  return Response.json({ ok: true, task: updated });
}

// POST /tasks — { id, action: 'complete', today? } marks a task done (a
// repeating task_items row moves on to its next occurrence instead); { id,
// action: 'reschedule', due_date } moves it to another day. The id may belong to
// either source: a gathered `tasks` row is tried first, and a miss there
// falls back to `task_items` via updateTaskItem, which owns that table's
// validation, ownership check and Meilisearch sync.
/**
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 * @param {any} env Meilisearch config, passed through to updateTaskItem.
 */
export async function postTasks(sql, userId, body, env) {
  const id = String(body.id ?? '');
  const { action } = body;
  if (!validId(id)) {
    return Response.json({ error: 'A valid task id is required' }, { status: 400 });
  }
  if (action !== 'complete' && action !== 'reschedule') {
    return Response.json({ error: "action must be 'complete' or 'reschedule'" }, { status: 400 });
  }

  /** @type {string | null} */
  let dueDate = null;
  if (action === 'reschedule') {
    // A real calendar date, not just the shape: 2026-02-31 would otherwise
    // reach the ::date cast and come back a 500.
    dueDate = isCalendarDate(body.due_date) ? String(body.due_date) : null;
    if (!dueDate) {
      return Response.json({ error: 'A valid due_date (YYYY-MM-DD) is required' }, { status: 400 });
    }
  }

  const [task] = await fetchOwnedTask(sql, id, userId);
  if (task) {
    return action === 'complete'
      ? completeTask(sql, userId, task)
      : rescheduleTask(sql, userId, task, /** @type {string} */ (dueDate));
  }

  /** @type {Record<string, unknown>} */
  let itemBody = { id, dueDate };
  if (action === 'complete') {
    const [item] = await fetchOwnedTaskItemSchedule(sql, id, userId);
    if (!item) return Response.json({ error: 'Task not found' }, { status: 404 });
    itemBody = { id, completed: true };
    // A recurring task advances to its next occurrence rather than closing,
    // and updateTaskItem needs the caller's day and the occurrence being
    // completed to do that safely. AI Today has only ever sent { id, action },
    // so the occurrence is the one stored now, and the day is the caller's
    // `today` (the same YYYY-MM-DD GET /tasks takes as `date`) when sent,
    // falling back to UTC like GET /tasks falls back to CURRENT_DATE.
    if (item.recurrence) {
      itemBody.expectedDueDate = item.dueDate;
      itemBody.today = isCalendarDate(body.today)
        ? String(body.today)
        : new Date().toISOString().slice(0, 10);
    }
  }
  const response = await updateTaskItem(sql, userId, itemBody, env);
  if (!response.ok) return response;
  const { item } = /** @type {any} */ (await response.json());
  return action === 'complete'
    ? Response.json({ ok: true })
    : Response.json({ ok: true, task: { id: item.id, due_date: item.dueDate } });
}

// GET /tasks — { tasks: [...], digest: {...} | null, news: {...} | null, live: { codes, mail } }
// for Today and the daily briefing. All signals are fetched together so Today
// stays live in one round-trip.
/** @param {import('postgres').Sql} sql @param {string} userId @param {URL} url */
export async function getTasks(sql, userId, url) {
  const rawDate = url.searchParams.get('date');
  const date = isCalendarDate(rawDate) ? rawDate : null;
  const [tasks, summaries, codeCandidates, liveMailRows] = await Promise.all([
    fetchTasks(sql, userId, date),
    fetchLatestSummaries(sql, userId),
    fetchLiveCodeCandidates(sql, userId),
    fetchLiveMail(sql, userId),
  ]);
  const digestRow = summaries.find((row) => row.kind === 'daily_digest');
  const newsRow = summaries.find((row) => row.kind === 'daily_news');
  const picksRow = summaries.find((row) => row.kind === 'news_picks');
  const ids = digestMessageIds(digestRow);
  const states = ids.length ? await fetchMessageStates(sql, userId, ids) : [];
  const codes = buildLiveCodes(codeCandidates);
  const codeIds = new Set(codes.map((entry) => entry.message_id));
  const mail = buildLiveMail(liveMailRows, codeIds);
  return Response.json(
    {
      tasks,
      digest: buildDigest(digestRow, states),
      news: buildNews(newsRow, picksRow),
      live: { codes, mail },
    },
    { headers: { 'Cache-Control': 'private, no-store' } },
  );
}
