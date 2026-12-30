import { validTimestamp } from '../../../shared/pagination.js';
import { createTimings } from '../../../shared/performance.js';
import { isTransientDbError } from '../../../shared/transient-db.js';
// Ported from Cookie-Web's api/emails.js. Behaviorally identical (same
// queries, same validation, same response shapes/status codes) — only the
// (req, res) mutation style becomes returning a Response, and the
// ?resource=state multiplexing becomes its own clean /emails/state route.

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const MAX_LABEL_NAME = 100;
const CURSOR_RE = /^(.+)\|([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const FOLDERS = new Set([
  'inbox',
  'sent',
  'spam',
  'snoozed',
  'done',
  'starred',
  'label',
  'screening',
  'blocked',
  'processing',
]);

// Folder predicates are inlined (not `${folder} = 'inbox'`) so Postgres can
// use the 0035 partial indexes. Parameterized OR-across-folders cannot.
/**
 * @param {import('postgres').Sql} sql
 * @param {string} folder
 * @param {string} labelName
 */
function folderPredicate(sql, folder, labelName) {
  if (folder === 'processing')
    return sql`NOT m.is_archived AND NOT m.is_sent AND ai.status IS DISTINCT FROM 'completed'`;
  if (folder === 'screening') return sql`NOT m.is_sent AND m.screening_status = 'held'`;
  if (folder === 'blocked') return sql`NOT m.is_sent AND m.screening_status = 'blocked'`;
  if (folder === 'done') return sql`m.is_archived`;
  if (folder === 'sent') return sql`NOT m.is_archived AND m.is_sent`;
  if (folder === 'spam') {
    return sql`NOT m.is_archived AND NOT m.is_sent AND ai.spam_verdict = 'spam'`;
  }
  if (folder === 'snoozed') {
    return sql`NOT m.is_archived AND NOT m.is_sent
    AND ai.status = 'completed'
      AND COALESCE(ai.spam_verdict, 'inbox') <> 'spam'
      AND m.scheduled_for > now()`;
  }
  if (folder === 'starred') return sql`m.is_starred`;
  if (folder === 'label') {
    return sql`EXISTS (
      SELECT 1
      FROM message_labels tagged
      JOIN labels tagged_l ON tagged_l.id = tagged.label_id
      WHERE tagged.message_id = m.id
        AND tagged_l.user_id = m.user_id
        AND tagged_l.name = ${labelName}
    )`;
  }
  return sql`(${receivedInboxPredicate(sql)}) OR (${followUpPredicate(sql)})`;
}

function receivedInboxPredicate(sql) {
  return sql`NOT m.is_archived AND NOT m.is_sent
    AND ai.status = 'completed'
    AND COALESCE(ai.spam_verdict, 'inbox') <> 'spam'
    AND (m.scheduled_for IS NULL OR m.scheduled_for <= now())`;
}

function followUpPredicate(sql) {
  return sql`NOT m.is_archived AND m.is_sent AND m.follow_up_at <= now()
    AND NOT EXISTS (
      SELECT 1 FROM messages reply
      WHERE reply.user_id = m.user_id AND reply.thread_id = m.thread_id
        AND NOT reply.is_sent AND NOT reply.is_deleted AND reply.sent_at > m.sent_at
        AND reply.screening_status = 'allowed'
    )`;
}

function sortExpression(sql, folder) {
  return folder === 'inbox'
    ? sql`CASE WHEN m.is_sent THEN m.follow_up_at ELSE coalesce(m.scheduled_for, m.sent_at) END`
    : sql`m.sent_at`;
}

// Keyset pagination on (sort_at, id) DESC. Inbox reminders use follow_up_at;
// returned snoozes use their wake time and other rows use sent_at. The cursor is "<sort_at>|<id>" of the previous page.
// Fetch one extra row to learn whether another page exists.
// folder selects inbox, sent/outbox, high-confidence AI spam, snoozed, or
// archived (Done) mail. Recipients let the client render "To: <address>" for
// outbound rows.
// Message bodies are deliberately excluded: list rows render the AI preview
// or, without one, the stored snippet, while the authoritative body is
// fetched only when the reader opens.
/**
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {number} limit
 * @param {{sentAt: string, id: string} | null} cursor
 * @param {string} folder
 * @param {string} [labelName]
 */
export function fetchEmails(sql, userId, limit, cursor, folder, labelName = '') {
  const sortAt = sortExpression(sql, folder);
  // Limit each disjoint inbox branch in its native index order, before
  // aggregating labels and looking up summary metadata. Each branch needs
  // at most one page to produce the globally newest page.
  const candidatePage = (order, predicate) => sql`
    SELECT m.id, ${order} AS sort_at
    FROM messages m
    JOIN threads t ON t.id = m.thread_id AND t.user_id = m.user_id
    LEFT JOIN message_ai ai ON ai.message_id = m.id
    WHERE m.user_id = ${userId} AND NOT m.is_deleted AND (${predicate})
      ${['screening', 'blocked'].includes(folder) ? sql`` : sql`AND m.screening_status = 'allowed'`}
      ${cursor ? sql`AND (${order}, m.id) < (${cursor.sentAt}::text::timestamptz, ${cursor.id}::uuid)` : sql``}
    ORDER BY ${order} DESC, m.id DESC
    LIMIT ${limit + 1}
  `;
  const candidates =
    folder === 'inbox'
      ? sql`SELECT id, sort_at FROM (
        (${candidatePage(sql`m.sent_at`, sql`(${receivedInboxPredicate(sql)}) AND m.scheduled_for IS NULL`)})
        UNION ALL
        (${candidatePage(sql`m.scheduled_for`, sql`(${receivedInboxPredicate(sql)}) AND m.scheduled_for <= now()`)})
        UNION ALL
        (${candidatePage(sql`m.follow_up_at`, followUpPredicate(sql))})
      ) candidates ORDER BY sort_at DESC, id DESC LIMIT ${limit + 1}`
      : candidatePage(sortAt, folderPredicate(sql, folder, labelName));
  return sql`
    WITH page AS MATERIALIZED (${candidates}),
    thread_meta AS MATERIALIZED (
      SELECT DISTINCT ON (pt.thread_id)
        pt.thread_id,
        (
          SELECT newest.id
          FROM messages newest
          WHERE newest.thread_id = pt.thread_id AND newest.user_id = ${userId}
            AND NOT newest.is_deleted
          ORDER BY newest.sent_at DESC, newest.id DESC
          LIMIT 1
        ) AS newest_message_id,
        EXISTS (
          SELECT 1 FROM messages tm JOIN attachments a ON a.message_id = tm.id
          WHERE tm.user_id = ${userId} AND tm.thread_id = pt.thread_id AND NOT tm.is_deleted
        ) AS has_attachments
      FROM (
        SELECT DISTINCT m2.thread_id
        FROM page p2
        JOIN messages m2 ON m2.id = p2.id AND m2.user_id = ${userId}
      ) pt
    )
    SELECT m.id, m.from_name, m.from_address,
           CASE WHEN jsonb_typeof(m.recipients) = 'string'
                THEN (m.recipients #>> '{}')::jsonb
                ELSE m.recipients END AS recipients,
           m.subject, m.snippet, ${sortAt} AS sort_at,
           to_char((${sortAt}) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS sort_cursor,
           m.sent_at, m.is_unread, m.is_starred, m.screening_status,
           m.is_sent, m.is_archived, m.scheduled_for, CASE WHEN m.scheduled_for > now() THEN m.smart_snooze END AS smart_snooze, m.follow_up_at, ai.spam_score, ai.spam_verdict,
           ai.priority, ai.status AS ai_status, ai.enrichment_attempts,
           -- The classifier's one-line preview (mail-app-ingest enrich.js);
           -- NULL for sent mail and mail classified before previews existed.
           ai.preview AS ai_preview,
           -- Email Expiry: when the sweep will delete the message, for the list
           -- marker. The batch function gives a row only to mail the classifier
           -- gave an expiry type that the rules still let expire (starred,
           -- kept and sent mail get none), and does it for the whole page in
           -- one call: the per-message function costs ~4 ms a row.
           expiring.expires_at,
           (
             NULLIF(BTRIM(t.ai_summary), '') IS NOT NULL
             AND t.ai_summary_message_id = tmeta.newest_message_id
           ) AS has_ai_summary,
           (m.body_html IS NOT NULL) AS has_html,
           -- Thread-wide: the row for a reply still shows the paperclip when
           -- an earlier message of its conversation carries the files.
           tmeta.has_attachments,
           COALESCE(
             json_agg(json_build_object('name', l.name, 'color', l.color, 'kind', l.kind)
                      ORDER BY l.name)
               FILTER (WHERE l.id IS NOT NULL),
             '[]'
           ) AS labels,
           CASE WHEN c.id IS NULL THEN NULL
                ELSE json_build_object('id', c.id, 'name', c.name, 'color', c.color)
           END AS category
    FROM page JOIN messages m ON m.id = page.id
    JOIN threads t ON t.id = m.thread_id AND t.user_id = m.user_id
    JOIN thread_meta tmeta ON tmeta.thread_id = m.thread_id
    LEFT JOIN message_ai ai ON ai.message_id = m.id
    LEFT JOIN email_categories c ON c.id = m.category_id AND c.user_id = m.user_id
    LEFT JOIN message_labels ml ON ml.message_id = m.id
    LEFT JOIN labels l ON l.id = ml.label_id
    LEFT JOIN message_expires_at_batch(${userId}, (SELECT array_agg(id) FROM page)) expiring
      ON expiring.message_id = m.id
    WHERE m.user_id = ${userId}
    GROUP BY m.id, t.ai_summary, t.ai_summary_message_id, tmeta.newest_message_id, tmeta.has_attachments, ai.spam_score, ai.spam_verdict, ai.priority, ai.status, ai.enrichment_attempts, ai.preview, expiring.expires_at, c.id
    ORDER BY ${sortAt} DESC, m.id DESC
    LIMIT ${limit + 1}
  `;
}

// Each count uses the same predicate as its folder (folderPredicate plus the
// list's NOT is_deleted), so the sidebar never shows a folder that opens
// empty. A bare aggregate always returns one row, even with no matches.
// Unread keeps is_unread in the WHERE for the partial index
// messages_unread_idx, and spam exclusion in the FILTER because it depends on
// the joined message_ai row. Presence restates NOT is_sent in the WHERE so the
// partial index messages_screening_queue_idx applies.
/**
 * Fetch the sidebar counts with one database round trip.
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 */
export function fetchMailboxCounts(sql, userId) {
  return sql`
    SELECT
      (
        SELECT count(m.id) FILTER (
          WHERE ai.status = 'completed' AND COALESCE(ai.spam_verdict, 'inbox') <> 'spam'
        )::int
        FROM messages m
        LEFT JOIN message_ai ai ON ai.message_id = m.id
        WHERE m.user_id = ${userId} AND m.is_unread AND m.screening_status = 'allowed'
          AND NOT m.is_archived AND NOT m.is_sent AND NOT m.is_deleted
          AND (m.scheduled_for IS NULL OR m.scheduled_for <= now())
      ) AS unread,
      mailbox.spam, mailbox.snoozed, mailbox.processing, mailbox.next_wake,
      (
        SELECT count(*)::int FROM scheduled_sends s
        WHERE s.user_id = ${userId} AND s.status IN ('pending', 'failed', 'uncertain')
      ) AS scheduled,
      (
        SELECT json_build_object(
          'starred', count(*) FILTER (WHERE m.is_starred AND m.screening_status = 'allowed')::int,
          'screening', count(*) FILTER (WHERE NOT m.is_sent AND m.screening_status = 'held')::int,
          'blocked', count(*) FILTER (WHERE NOT m.is_sent AND m.screening_status = 'blocked')::int
        )
        FROM messages m
        WHERE m.user_id = ${userId} AND NOT m.is_deleted
          AND (m.is_starred OR (NOT m.is_sent AND m.screening_status <> 'allowed'))
      ) AS presence
    FROM (
      SELECT min(m.scheduled_for) FILTER (WHERE m.scheduled_for > now() AND m.smart_snooze->>'kind' = 'event') AS next_wake,
             count(*) FILTER (WHERE ai.spam_verdict = 'spam')::int AS spam,
             count(*) FILTER (
               WHERE ai.status = 'completed'
                 AND COALESCE(ai.spam_verdict, 'inbox') <> 'spam'
                 AND m.scheduled_for > now()
             )::int AS snoozed,
             count(*) FILTER (WHERE ai.status IS DISTINCT FROM 'completed')::int AS processing
      FROM messages m LEFT JOIN message_ai ai ON ai.message_id = m.id
      WHERE m.user_id = ${userId} AND m.screening_status = 'allowed'
        AND NOT m.is_deleted AND NOT m.is_archived AND NOT m.is_sent
    ) AS mailbox
  `;
}

/**
 * GET /emails/state — lightweight app bootstrap for routes that need the
 * unread badge and Realtime channel identity but do not render the mailbox
 * list. Previously reached as /api/emails?resource=state.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 */
export async function handleState(sql, userId) {
  try {
    const [counts] = await fetchMailboxCounts(sql, userId);
    const presenceRow = counts?.presence;
    return Response.json({
      unreadCount: counts?.unread ?? 0,
      spamCount: counts?.spam ?? 0,
      snoozedCount: counts?.snoozed ?? 0,
      nextMeetingWake: counts?.next_wake,
      scheduledCount: counts?.scheduled ?? 0,
      processingCount: counts?.processing ?? 0,
      starredCount: presenceRow?.starred ?? 0,
      screeningCount: presenceRow?.screening ?? 0,
      blockedCount: presenceRow?.blocked ?? 0,
      userId,
    });
  } catch (err) {
    // A dropped connection is the worker's to retry on a fresh client, not
    // this handler's to turn into a 500.
    if (isTransientDbError(err)) throw err;
    console.error('GET /emails/state failed:', err);
    return Response.json({ error: 'Failed to load inbox state' }, { status: 500 });
  }
}

/**
 * GET /emails?limit=50&before=<sent_at>|<id>&folder=inbox|sent|spam|snoozed|done|starred|label
 * returns the authenticated user's selected folder (inbox by default), newest
 * first. Responds {emails, nextCursor, readReceiptsAvailable, unreadCount,
 * spamCount, snoozedCount, userId}; nextCursor is null on the last page.
 * unreadCount always covers the inbox (sent mail is never unread), and
 * sidebar count hints on the inbox's first page; cursor pages and other
 * folders omit them. userId lets the client subscribe to its
 * Realtime inbox-ping channel.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {URL} url
 */
export async function handleList(sql, userId, url) {
  const requestedFolder = url.searchParams.get('folder') || 'inbox';
  const folder = FOLDERS.has(requestedFolder) ? requestedFolder : null;
  if (!folder) {
    return Response.json({ error: 'Invalid folder' }, { status: 400 });
  }
  const labelName = String(url.searchParams.get('label') || '')
    .trim()
    .slice(0, MAX_LABEL_NAME);
  if (folder === 'label' && !labelName) {
    return Response.json({ error: 'label is required' }, { status: 400 });
  }
  const limitParam = Number.parseInt(url.searchParams.get('limit') ?? '', 10);
  const limit = Number.isFinite(limitParam)
    ? Math.min(Math.max(limitParam, 1), MAX_LIMIT)
    : DEFAULT_LIMIT;

  /** @type {{sentAt: string, id: string} | null} */
  let cursor = null;
  const before = url.searchParams.get('before');
  if (before) {
    const match = CURSOR_RE.exec(before);
    if (!match || !validTimestamp(match[1])) {
      return Response.json({ error: 'Invalid before cursor' }, { status: 400 });
    }
    cursor = { sentAt: match[1], id: match[2] };
  }

  const timing = createTimings();
  try {
    // Only the inbox consumes sidebar counts. Avoid re-running the aggregates
    // when the first page of another folder is opened.
    const includeCounts = !cursor && folder === 'inbox';
    const [rows, countRows] = await Promise.all([
      timing.run('list', () => fetchEmails(sql, userId, limit, cursor, folder, labelName)),
      includeCounts ? timing.run('counts', () => fetchMailboxCounts(sql, userId)) : [],
    ]);
    const counts = countRows[0];
    const presenceRow = counts?.presence;
    const hasMore = rows.length > limit;
    const emails = hasMore ? rows.slice(0, limit) : rows;
    const last = emails[emails.length - 1];
    const publicEmails = emails.map((row) => {
      const email = { ...row };
      delete email.sort_at;
      delete email.sort_cursor;
      return email;
    });
    /** @type {Record<string, unknown>} */
    const payload = {
      emails: publicEmails,
      // Preserve PostgreSQL microseconds through both the JSON cursor and
      // text-typed SQL binding; postgres.js Date serialization truncates them.
      nextCursor: hasMore ? `${last.sort_cursor ?? last.sort_at.toISOString()}|${last.id}` : null,
      readReceiptsAvailable: folder === 'sent',
    };
    if (includeCounts) {
      payload.unreadCount = counts?.unread ?? 0;
      payload.spamCount = counts?.spam ?? 0;
      payload.snoozedCount = counts?.snoozed ?? 0;
      payload.nextMeetingWake = counts?.next_wake;
      payload.scheduledCount = counts?.scheduled ?? 0;
      payload.processingCount = counts?.processing ?? 0;
      payload.starredCount = presenceRow?.starred ?? 0;
      payload.screeningCount = presenceRow?.screening ?? 0;
      payload.blockedCount = presenceRow?.blocked ?? 0;
    }
    if (!cursor) {
      payload.userId = userId;
    }
    return timing.response(Response.json(payload));
  } catch (err) {
    if (isTransientDbError(err)) throw err;
    console.error('GET /emails failed:', err);
    return Response.json({ error: 'Failed to load emails' }, { status: 500 });
  }
}
