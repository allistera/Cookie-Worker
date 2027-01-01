import { containsPattern } from '../../../shared/like-pattern.js';
import { validId } from '../../../shared/pagination.js';
import { expandEventsPage } from '../../../shared/recurrence.js';
import { normalizeContactAddress } from './contactInsights.js';
import { noStore } from './noStore.js';

const DAY_MS = 86_400_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATE_KINDS = new Set(['birthday', 'anniversary', 'custom']);
const KEEP_IN_TOUCH_ACTIONS = new Set(['set', 'snooze', 'done', 'dismiss', 'clear']);

const KEEP_IN_TOUCH_MIN_DAYS = 7;
const KEEP_IN_TOUCH_MAX_DAYS = 365;
const KEEP_IN_TOUCH_DEFAULT_DAYS = 90;
const KEEP_IN_TOUCH_MIN_SENT = 2;
const KEEP_IN_TOUCH_MIN_RECEIVED = 2;
const KEEP_IN_TOUCH_MIN_TOTAL = 5;
const KEEP_IN_TOUCH_SILENT_DAYS = 90;
const WAITING_ON_THEM_DAYS = 14;
const UPCOMING_DATES_WINDOW_DAYS = 30;
const MAX_PEOPLE = 500;
const MAX_SUGGESTIONS = 10;
const MAX_CONVERSATIONS = 60;
const MAX_FILES = 100;
const EVENT_WINDOW_DAYS = 180;
// Default People directory mail aggregation covers this many days before
// `today` so opening People does not scan the caller's full history.
// Keep-in-touch suggestions need 90 silent days, so 180 still includes that
// quiet period. Saved contacts (contact_insights and contact_dates) still
// appear with no mail in the window. Search (`q`) still looks across the
// full history.
const DIRECTORY_MAIL_WINDOW_DAYS = 180;

/** @param {unknown} value */
function validIsoDate(value) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

/** @param {string | null | undefined} value */
function resolveToday(value) {
  if (value && validIsoDate(value)) return value;
  return new Date().toISOString().slice(0, 10);
}

/**
 * @param {string} from YYYY-MM-DD
 * @param {string} to YYYY-MM-DD
 */
function daysBetween(from, to) {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
}

/**
 * @param {string} date YYYY-MM-DD
 * @param {number} days
 */
function addCalendarDays(date, days) {
  const [year, month, day] = date.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

/** @param {number} year */
function isLeapYear(year) {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/**
 * @param {number} month 1..12
 * @param {number} day 1..31
 * @param {number | null} year
 */
export function validContactDate(month, day, year) {
  if (!Number.isInteger(month) || month < 1 || month > 12) return false;
  if (!Number.isInteger(day) || day < 1 || day > 31) return false;
  if (year !== null && (!Number.isInteger(year) || year < 1900 || year > 2200)) return false;
  // When no year is supplied, allow 29 February (leap birthdays).
  const checkYear = year ?? 2024;
  const maxDay = new Date(Date.UTC(checkYear, month, 0)).getUTCDate();
  return day <= maxDay;
}

/**
 * @param {number} year
 * @param {number} month
 * @param {number} day
 */
function formatYmd(year, month, day) {
  const clampedDay = month === 2 && day === 29 && !isLeapYear(year) ? 28 : day;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(clampedDay).padStart(2, '0')}`;
}

/**
 * @param {{
 *   id: string,
 *   address: string,
 *   label: string,
 *   kind: string,
 *   month: number,
 *   day: number,
 *   year: number | null,
 *   repeats_yearly?: boolean,
 *   repeatsYearly?: boolean,
 * }} row
 * @param {string} today YYYY-MM-DD
 */
export function formatContactDate(row, today) {
  const month = Number(row.month);
  const day = Number(row.day);
  const year = row.year === null || row.year === undefined ? null : Number(row.year);
  const repeatsYearly =
    row.repeats_yearly !== undefined ? Boolean(row.repeats_yearly) : Boolean(row.repeatsYearly);

  let nextOccurrence;
  let daysUntil;
  /** @type {number | null} */
  let upcomingYears = null;

  if (!repeatsYearly && year !== null) {
    nextOccurrence = formatYmd(year, month, day);
    daysUntil = daysBetween(today, nextOccurrence);
  } else {
    const currentYear = Number(today.slice(0, 4));
    let candidate = formatYmd(currentYear, month, day);
    if (candidate < today) {
      candidate = formatYmd(currentYear + 1, month, day);
    }
    nextOccurrence = candidate;
    daysUntil = daysBetween(today, candidate);
    if (year !== null) {
      const diff = Number(candidate.slice(0, 4)) - year;
      if (diff > 0) upcomingYears = diff;
    }
  }

  return {
    id: row.id,
    address: row.address,
    label: row.label,
    kind: row.kind,
    month,
    day,
    year,
    repeatsYearly,
    nextOccurrence,
    daysUntil,
    upcomingYears,
  };
}

/**
 * @param {{
 *   sentCount: number,
 *   receivedCount: number,
 *   totalCount: number,
 *   daysSinceContact: number | null,
 *   keepInTouchDays: number | null,
 *   keepInTouchNextAt: string | null,
 *   keepInTouchDismissedAt: string | null,
 *   blocked: boolean,
 * }} info
 * @param {string} today
 */
function buildKeepInTouch(info, today) {
  const days = info.keepInTouchDays ? Number(info.keepInTouchDays) : null;
  const nextAt = info.keepInTouchNextAt ? String(info.keepInTouchNextAt).slice(0, 10) : null;
  const dismissedAt = info.keepInTouchDismissedAt
    ? new Date(info.keepInTouchDismissedAt).toISOString()
    : null;
  const overdue = Boolean(days && nextAt && nextAt < today);
  const dueToday = Boolean(days && nextAt && nextAt === today);
  const due = overdue || dueToday;
  const suggested = Boolean(
    !days &&
    !dismissedAt &&
    !info.blocked &&
    info.sentCount >= KEEP_IN_TOUCH_MIN_SENT &&
    info.receivedCount >= KEEP_IN_TOUCH_MIN_RECEIVED &&
    info.totalCount >= KEEP_IN_TOUCH_MIN_TOTAL &&
    info.daysSinceContact !== null &&
    info.daysSinceContact >= KEEP_IN_TOUCH_SILENT_DAYS,
  );
  return {
    days,
    nextAt,
    dismissedAt,
    due,
    overdue,
    dueToday,
    suggested,
  };
}

/**
 * @param {string | Date | null | undefined} ts
 * @param {string} today
 */
function daysSinceTimestamp(ts, today) {
  if (!ts) return null;
  const isoDay = new Date(ts).toISOString().slice(0, 10);
  const diff = daysBetween(isoDay, today);
  return diff >= 0 ? diff : 0;
}

/**
 * Decide whether a thread is waiting on a reply.
 * @param {any} row
 * @param {string} today
 * @returns {'waiting_on_you' | 'waiting_on_them' | null}
 */
export function classifyWaitingState(row, today) {
  if (!row.is_sent) {
    return !row.is_archived || row.is_unread ? 'waiting_on_you' : null;
  }
  if (row.follow_up_at) return 'waiting_on_them';
  const sentDay = new Date(row.sent_at).toISOString().slice(0, 10);
  const ageDays = daysBetween(sentDay, today);
  return ageDays <= WAITING_ON_THEM_DAYS ? 'waiting_on_them' : null;
}

/**
 * Only match calendar event titles/descriptions by name when the person has a
 * multi-word full name, avoiding false positives on common single words like "Sam".
 * @param {string | null | undefined} name
 */
function safeFullNamePattern(name) {
  const cleaned = String(name ?? '')
    .trim()
    .replace(/\s+/g, ' ');
  if (cleaned.length < 5 || !cleaned.includes(' ')) return null;
  return containsPattern(cleaned);
}

// ---------------------------------------------------------------------------
// GET /messages/people

/**
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {string | null} [queryPattern]
 * @param {string} today YYYY-MM-DD
 */
function fetchPeopleDirectory(
  sql,
  userId,
  queryPattern = null,
  today = new Date().toISOString().slice(0, 10),
) {
  const recentMailOnly = queryPattern === null;
  return sql`
    WITH mail_history AS (
      SELECT p.address,
             p.name,
             m.is_sent,
             m.sent_at,
             m.created_at
      FROM contact_message_projection p
      JOIN messages m ON m.id = p.message_id AND m.user_id = p.user_id
      JOIN users u ON u.id = p.user_id
      LEFT JOIN message_ai ai ON ai.message_id = m.id
      WHERE p.user_id = ${userId}
        AND NOT m.is_deleted
        AND m.screening_status = 'allowed'
        AND COALESCE(ai.spam_verdict, 'inbox') <> 'spam'
        AND p.address <> lower(u.email)
        AND (
          NOT ${recentMailOnly}
          OR m.sent_at >= (${today}::date - (${DIRECTORY_MAIL_WINDOW_DAYS}::int * interval '1 day'))
        )
    ),
    mail_stats AS (
      SELECT address,
             (array_agg(name ORDER BY sent_at DESC) FILTER (WHERE name IS NOT NULL))[1] AS name,
             count(*) FILTER (WHERE is_sent)::int AS sent_count,
             count(*) FILTER (WHERE NOT is_sent)::int AS received_count,
             count(*)::int AS total_count,
             max(sent_at) AS last_contact_at,
             min(sent_at) AS first_contact_at
      FROM mail_history
      GROUP BY address
    ),
    all_addresses AS (
      SELECT address FROM mail_stats
      UNION
      SELECT address FROM contact_insights WHERE user_id = ${userId}
      UNION
      SELECT address FROM contact_dates WHERE user_id = ${userId}
    )
    SELECT a.address,
           ms.name,
           i.company,
           i.role,
           i.linkedin_url,
           i.keep_in_touch_days,
           to_char(i.keep_in_touch_next_at, 'YYYY-MM-DD') AS keep_in_touch_next_at,
           i.keep_in_touch_dismissed_at,
           coalesce(ms.sent_count, 0)::int AS sent_count,
           coalesce(ms.received_count, 0)::int AS received_count,
           coalesce(ms.total_count, 0)::int AS total_count,
           ms.last_contact_at,
           ms.first_contact_at,
           EXISTS (
             SELECT 1
             FROM sender_decisions d
             WHERE d.user_id = ${userId}
               AND d.decision = 'blocked'
               AND (
                 d.address = a.address
                 OR d.address = '@' || split_part(a.address, '@', 2)
               )
           ) AS blocked
    FROM all_addresses a
    LEFT JOIN mail_stats ms ON ms.address = a.address
    LEFT JOIN contact_insights i ON i.user_id = ${userId} AND i.address = a.address
    WHERE (
      ${queryPattern}::text IS NULL
      OR a.address ILIKE ${queryPattern}
      OR coalesce(ms.name, '') ILIKE ${queryPattern}
      OR coalesce(i.company, '') ILIKE ${queryPattern}
      OR coalesce(i.role, '') ILIKE ${queryPattern}
    )
    ORDER BY ms.last_contact_at DESC NULLS LAST, ms.name NULLS LAST, a.address ASC
    LIMIT ${MAX_PEOPLE}
  `;
}

function fetchWaitingCounts(sql, userId) {
  return sql`
    WITH latest AS (
      SELECT DISTINCT ON (m.thread_id)
             m.id,
             m.thread_id,
             m.is_sent,
             m.is_archived,
             m.is_unread,
             m.follow_up_at,
             m.sent_at
      FROM messages m
      LEFT JOIN message_ai ai ON ai.message_id = m.id
      WHERE m.user_id = ${userId}
        AND NOT m.is_deleted
        AND m.screening_status = 'allowed'
        AND COALESCE(ai.spam_verdict, 'inbox') <> 'spam'
        AND (
          NOT m.is_archived
          OR m.is_unread
          OR m.follow_up_at IS NOT NULL
          OR m.sent_at >= now() - interval '180 days'
        )
      ORDER BY m.thread_id, m.sent_at DESC, m.id DESC
    ),
    waiting AS (
      SELECT id,
             (NOT is_sent AND (NOT is_archived OR is_unread)) AS waiting_on_you,
             (is_sent AND (follow_up_at IS NOT NULL OR sent_at >= now() - interval '14 days')) AS waiting_on_them
      FROM latest
      WHERE (NOT is_sent AND (NOT is_archived OR is_unread))
         OR (is_sent AND (follow_up_at IS NOT NULL OR sent_at >= now() - interval '14 days'))
    )
    SELECT p.address,
           count(*) FILTER (WHERE w.waiting_on_you)::int AS waiting_on_you,
           count(*) FILTER (WHERE w.waiting_on_them)::int AS waiting_on_them
    FROM waiting w
    JOIN contact_message_projection p ON p.message_id = w.id AND p.user_id = ${userId}
    GROUP BY p.address
  `;
}

function fetchOpenCommitmentCounts(sql, userId) {
  return sql`
    SELECT p.address,
           count(DISTINCT c.id)::int AS open_commitments
    FROM commitments c
    JOIN messages m ON m.id = c.message_id
    LEFT JOIN message_ai ai ON ai.message_id = m.id
    JOIN contact_message_projection p ON p.message_id = m.id AND p.user_id = c.user_id
    WHERE c.user_id = ${userId}
      AND c.status = 'open'
      AND m.user_id = ${userId}
      AND NOT m.is_deleted
      AND m.screening_status = 'allowed'
      AND COALESCE(ai.spam_verdict, 'inbox') <> 'spam'
    GROUP BY p.address
  `;
}

function fetchAllContactDates(sql, userId) {
  return sql`
    SELECT id, address, label, kind, month, day, year, repeats_yearly
    FROM contact_dates
    WHERE user_id = ${userId}
    ORDER BY month ASC, day ASC, id ASC
  `;
}

/**
 * GET /messages/people
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {URL} url
 */
export async function listPeople(sql, userId, url) {
  const today = resolveToday(url.searchParams.get('today'));
  const queryText = (url.searchParams.get('q') ?? '').trim().toLowerCase();
  const queryPattern = queryText ? containsPattern(queryText) : null;

  const [rows, waitingRows, commitmentRows, dateRows] = await Promise.all([
    fetchPeopleDirectory(sql, userId, queryPattern, today),
    fetchWaitingCounts(sql, userId),
    fetchOpenCommitmentCounts(sql, userId),
    fetchAllContactDates(sql, userId),
  ]);

  const waitingByAddress = new Map();
  for (const row of waitingRows) {
    waitingByAddress.set(row.address, {
      waitingOnYou: Number(row.waiting_on_you) || 0,
      waitingOnThem: Number(row.waiting_on_them) || 0,
    });
  }

  const commitmentsByAddress = new Map();
  for (const row of commitmentRows) {
    commitmentsByAddress.set(row.address, Number(row.open_commitments) || 0);
  }

  const datesByAddress = new Map();
  for (const row of dateRows) {
    const formatted = formatContactDate(row, today);
    const list = datesByAddress.get(row.address) ?? [];
    list.push(formatted);
    datesByAddress.set(row.address, list);
  }

  const allPeople = rows.map((/** @type {any} */ row) => {
    const sentCount = Number(row.sent_count) || 0;
    const receivedCount = Number(row.received_count) || 0;
    const totalCount = Number(row.total_count) || 0;
    const daysSinceContact = daysSinceTimestamp(row.last_contact_at, today);
    const blocked = Boolean(row.blocked);
    const keepInTouch = buildKeepInTouch(
      {
        sentCount,
        receivedCount,
        totalCount,
        daysSinceContact,
        keepInTouchDays: row.keep_in_touch_days,
        keepInTouchNextAt: row.keep_in_touch_next_at,
        keepInTouchDismissedAt: row.keep_in_touch_dismissed_at,
        blocked,
      },
      today,
    );
    const waiting = waitingByAddress.get(row.address) ?? { waitingOnYou: 0, waitingOnThem: 0 };
    const dates = (datesByAddress.get(row.address) ?? []).sort((a, b) => {
      const aUpcoming = a.daysUntil >= 0 ? a.daysUntil : 1_000_000;
      const bUpcoming = b.daysUntil >= 0 ? b.daysUntil : 1_000_000;
      return aUpcoming - bUpcoming;
    });
    const nextDate = dates.find((d) => d.daysUntil >= 0) ?? null;

    return {
      address: row.address,
      name: row.name ?? null,
      company: row.company ?? null,
      role: row.role ?? null,
      linkedinUrl: row.linkedin_url ?? null,
      blocked,
      sentCount,
      receivedCount,
      totalCount,
      lastContactAt: row.last_contact_at ? new Date(row.last_contact_at).toISOString() : null,
      firstContactAt: row.first_contact_at ? new Date(row.first_contact_at).toISOString() : null,
      daysSinceContact,
      waitingOnYouCount: waiting.waitingOnYou,
      waitingOnThemCount: waiting.waitingOnThem,
      waitingOnReplyCount: waiting.waitingOnYou + waiting.waitingOnThem,
      openCommitmentsCount: commitmentsByAddress.get(row.address) ?? 0,
      keepInTouch,
      nextDate,
    };
  });

  const personByAddress = new Map(allPeople.map((p) => [p.address, p]));

  const suggestions = allPeople
    .filter((p) => p.keepInTouch.suggested)
    .sort((a, b) => {
      if (b.totalCount !== a.totalCount) return b.totalCount - a.totalCount;
      return (a.daysSinceContact ?? 0) - (b.daysSinceContact ?? 0);
    })
    .slice(0, MAX_SUGGESTIONS)
    .map((p) => ({
      address: p.address,
      name: p.name,
      company: p.company,
      role: p.role,
      sentCount: p.sentCount,
      receivedCount: p.receivedCount,
      totalCount: p.totalCount,
      lastContactAt: p.lastContactAt,
      daysSinceContact: p.daysSinceContact,
    }));

  const dueReminders = allPeople
    .filter((p) => p.keepInTouch.due)
    .sort((a, b) => String(a.keepInTouch.nextAt).localeCompare(String(b.keepInTouch.nextAt)))
    .map((p) => ({
      address: p.address,
      name: p.name,
      company: p.company,
      role: p.role,
      daysSinceContact: p.daysSinceContact,
      keepInTouch: p.keepInTouch,
    }));

  const upcomingDates = [];
  for (const row of dateRows) {
    const formatted = formatContactDate(row, today);
    if (formatted.daysUntil < 0 || formatted.daysUntil > UPCOMING_DATES_WINDOW_DAYS) continue;
    const owner = personByAddress.get(row.address);
    upcomingDates.push({
      ...formatted,
      personName: owner?.name ?? null,
      personCompany: owner?.company ?? null,
    });
  }
  upcomingDates.sort((a, b) =>
    a.daysUntil !== b.daysUntil ? a.daysUntil - b.daysUntil : a.address.localeCompare(b.address),
  );

  const people = queryText
    ? allPeople.filter((p) => {
        const haystack = [p.name, p.address, p.company, p.role]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        return haystack.includes(queryText);
      })
    : allPeople;

  return noStore(
    Response.json({
      today,
      people,
      suggestions,
      dueReminders,
      upcomingDates,
    }),
  );
}

// ---------------------------------------------------------------------------
// GET /messages/people/detail

function fetchPersonProfileAndStats(sql, userId, address) {
  return sql`
    WITH stats AS (
      SELECT (array_agg(p.name ORDER BY m.sent_at DESC) FILTER (WHERE p.name IS NOT NULL))[1] AS name,
             count(*) FILTER (WHERE m.is_sent)::int AS sent_count,
             count(*) FILTER (WHERE NOT m.is_sent)::int AS received_count,
             count(*)::int AS total_count,
             max(m.sent_at) AS last_contact_at,
             min(m.sent_at) AS first_contact_at
      FROM contact_message_projection p
      JOIN messages m ON m.id = p.message_id AND m.user_id = p.user_id
      LEFT JOIN message_ai ai ON ai.message_id = m.id
      WHERE p.user_id = ${userId}
        AND p.address = ${address}
        AND NOT m.is_deleted
        AND m.screening_status = 'allowed'
        AND COALESCE(ai.spam_verdict, 'inbox') <> 'spam'
    )
    SELECT coalesce(s.name, c.name) AS name,
           i.company,
           i.role,
           i.linkedin_url,
           i.notes,
           i.keep_in_touch_days,
           to_char(i.keep_in_touch_next_at, 'YYYY-MM-DD') AS keep_in_touch_next_at,
           i.keep_in_touch_dismissed_at,
           coalesce(s.sent_count, 0)::int AS sent_count,
           coalesce(s.received_count, 0)::int AS received_count,
           coalesce(s.total_count, 0)::int AS total_count,
           s.last_contact_at,
           s.first_contact_at,
           (
             SELECT json_build_object('key', d.address, 'decision', d.decision)
             FROM sender_decisions d
             WHERE d.user_id = ${userId}
               AND (
                 d.address = ${address}
                 OR d.address = '@' || split_part(${address}, '@', 2)
               )
             ORDER BY (d.address = ${address}) DESC
             LIMIT 1
           ) AS screening
    FROM (SELECT ${address}::text AS address) req
    LEFT JOIN stats s ON true
    LEFT JOIN contacts c ON c.user_id = ${userId} AND c.address = req.address
    LEFT JOIN contact_insights i ON i.user_id = ${userId} AND i.address = req.address
  `;
}

function fetchPersonConversations(sql, userId, address) {
  return sql`
    WITH person_threads AS (
      SELECT DISTINCT m.thread_id
      FROM contact_message_projection p
      JOIN messages m ON m.id = p.message_id AND m.user_id = p.user_id
      LEFT JOIN message_ai ai ON ai.message_id = m.id
      WHERE p.user_id = ${userId}
        AND p.address = ${address}
        AND NOT m.is_deleted
        AND m.screening_status = 'allowed'
        AND COALESCE(ai.spam_verdict, 'inbox') <> 'spam'
    ),
    thread_counts AS (
      SELECT m.thread_id,
             count(*)::int AS message_count,
             bool_or(EXISTS (
               SELECT 1 FROM attachments a WHERE a.message_id = m.id AND NOT a.is_inline
             )) AS has_attachments
      FROM messages m
      JOIN person_threads pt ON pt.thread_id = m.thread_id
      LEFT JOIN message_ai ai ON ai.message_id = m.id
      WHERE m.user_id = ${userId}
        AND NOT m.is_deleted
        AND m.screening_status = 'allowed'
        AND COALESCE(ai.spam_verdict, 'inbox') <> 'spam'
      GROUP BY m.thread_id
    ),
    latest AS (
      SELECT DISTINCT ON (m.thread_id)
             m.id,
             m.thread_id,
             m.from_name,
             m.from_address,
             m.recipients,
             m.subject,
             m.snippet,
             m.sent_at,
             m.is_sent,
             m.is_unread,
             m.is_starred,
             m.is_archived,
             m.scheduled_for,
             m.follow_up_at,
             (m.body_html IS NOT NULL) AS has_html
      FROM messages m
      JOIN person_threads pt ON pt.thread_id = m.thread_id
      LEFT JOIN message_ai ai ON ai.message_id = m.id
      WHERE m.user_id = ${userId}
        AND NOT m.is_deleted
        AND m.screening_status = 'allowed'
        AND COALESCE(ai.spam_verdict, 'inbox') <> 'spam'
      ORDER BY m.thread_id, m.sent_at DESC, m.id DESC
    )
    SELECT l.*,
           tc.message_count,
           tc.has_attachments
    FROM latest l
    JOIN thread_counts tc ON tc.thread_id = l.thread_id
    ORDER BY l.sent_at DESC, l.id DESC
    LIMIT ${MAX_CONVERSATIONS}
  `;
}

function fetchPersonFiles(sql, userId, address, includeEmbedded) {
  return sql`
    SELECT a.id,
           a.filename,
           a.content_type,
           a.size_bytes,
           (a.blob_url IS NOT NULL) AS downloadable,
           a.is_inline AS embedded,
           m.id AS message_id,
           m.subject,
           m.is_sent,
           m.from_name,
           m.from_address,
           m.is_unread,
           m.is_starred,
           m.is_archived,
           to_char(m.sent_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS sent_at
    FROM attachments a
    JOIN messages m ON m.id = a.message_id
    JOIN contact_message_projection p ON p.message_id = m.id AND p.user_id = m.user_id
    LEFT JOIN message_ai ai ON ai.message_id = m.id
    WHERE m.user_id = ${userId}
      AND p.address = ${address}
      AND NOT m.is_deleted
      AND m.screening_status = 'allowed'
      AND COALESCE(ai.spam_verdict, 'inbox') <> 'spam'
      AND (${includeEmbedded}::boolean OR NOT a.is_inline)
    ORDER BY m.sent_at DESC, a.id DESC
    LIMIT ${MAX_FILES}
  `;
}

function fetchPersonCommitments(sql, userId, address) {
  return sql`
    SELECT c.id,
           c.status,
           c.quote,
           to_char(c.due_on, 'YYYY-MM-DD') AS "dueOn",
           c.completed_by IS NOT NULL AS "autoCompleted",
           t.id AS "taskId",
           json_build_object(
             'id', m.id,
             'subject', m.subject,
             'sent_at', m.sent_at,
             'from_name', m.from_name,
             'from_address', m.from_address,
             'recipients', json_build_object('to', m.recipients->'to', 'cc', m.recipients->'cc'),
             'snippet', m.snippet,
             'is_sent', m.is_sent,
             'is_archived', m.is_archived,
             'is_unread', m.is_unread,
             'is_starred', m.is_starred
           ) AS message
    FROM commitments c
    JOIN messages m ON m.id = c.message_id
    JOIN contact_message_projection p ON p.message_id = m.id AND p.user_id = c.user_id
    LEFT JOIN message_ai ai ON ai.message_id = m.id
    LEFT JOIN task_items t ON t.source_commitment_id = c.id AND t.user_id = c.user_id
    WHERE c.user_id = ${userId}
      AND c.status = 'open'
      AND p.address = ${address}
      AND m.user_id = ${userId}
      AND NOT m.is_deleted
      AND m.screening_status = 'allowed'
      AND COALESCE(ai.spam_verdict, 'inbox') <> 'spam'
    ORDER BY c.due_on ASC NULLS LAST, c.updated_at DESC, c.id ASC
    LIMIT 100
  `;
}

function fetchPersonDates(sql, userId, address) {
  return sql`
    SELECT id, address, label, kind, month, day, year, repeats_yearly
    FROM contact_dates
    WHERE user_id = ${userId}
      AND address = ${address}
    ORDER BY month ASC, day ASC, id ASC
  `;
}

function fetchPersonCalendarEvents(sql, userId, address, addressPattern, namePattern) {
  return sql`
    SELECT ce.id,
           ce.title,
           ce.description,
           ce.location,
           ce.event_date AS date,
           ce.start_time AS start,
           ce.duration_minutes AS duration,
           ce.all_day AS "allDay",
           ce.recurrence_rule AS "recurrenceRule",
           ce.excluded_dates AS "excludedDates",
           c.id::text AS calendar,
           c.name AS "calendarName",
           c.color AS "calendarColor",
           ci.response AS response,
           ci.message_id AS "messageId"
    FROM calendar_events ce
    JOIN calendars c ON c.user_id = ce.user_id AND c.id = ce.calendar
    LEFT JOIN calendar_invitations ci ON ci.id = ce.invitation_id AND ci.user_id = ce.user_id
    WHERE ce.user_id = ${userId}
      AND (
        lower(btrim(coalesce(ci.organizer_address, ''))) = ${address}
        OR lower(btrim(coalesce(ci.attendee_address, ''))) = ${address}
        OR ce.title ILIKE ${addressPattern}
        OR coalesce(ce.description, '') ILIKE ${addressPattern}
        OR (
          ${namePattern}::text IS NOT NULL
          AND (
            ce.title ILIKE ${namePattern}
            OR coalesce(ce.description, '') ILIKE ${namePattern}
          )
        )
      )
    ORDER BY ce.event_date DESC, ce.start_time DESC
    LIMIT 200
  `;
}

function fetchPersonStandaloneInvitations(sql, userId, address) {
  return sql`
    SELECT ci.id,
           ci.title,
           ci.description,
           ci.location,
           to_char(ci.start_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS date,
           to_char(ci.start_at AT TIME ZONE 'UTC', 'HH24:MI') AS start,
           greatest(1, round(extract(epoch FROM (ci.end_at - ci.start_at)) / 60))::int AS duration,
           ci.all_day AS "allDay",
           ci.response,
           ci.message_id AS "messageId"
    FROM calendar_invitations ci
    WHERE ci.user_id = ${userId}
      AND ci.status = 'active'
      AND (
        lower(btrim(ci.organizer_address)) = ${address}
        OR lower(btrim(coalesce(ci.attendee_address, ''))) = ${address}
      )
      AND NOT EXISTS (
        SELECT 1 FROM calendar_events ce
        WHERE ce.invitation_id = ci.id AND ce.user_id = ci.user_id
      )
    ORDER BY ci.start_at DESC
    LIMIT 100
  `;
}

/**
 * GET /messages/people/detail?address=<email>
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {URL} url
 */
export async function getPersonDetail(sql, userId, url) {
  const address = normalizeContactAddress(url.searchParams.get('address'));
  if (!address) {
    return noStore(Response.json({ error: 'A valid email address is required' }, { status: 400 }));
  }

  const today = resolveToday(url.searchParams.get('today'));
  const includeEmbedded = url.searchParams.get('embedded') === '1';

  const [profileRows, conversationRows, fileRows, commitmentRows, dateRows] = await Promise.all([
    fetchPersonProfileAndStats(sql, userId, address),
    fetchPersonConversations(sql, userId, address),
    fetchPersonFiles(sql, userId, address, includeEmbedded),
    fetchPersonCommitments(sql, userId, address),
    fetchPersonDates(sql, userId, address),
  ]);

  const profile = profileRows[0] ?? {};
  const addressPattern = containsPattern(address);
  const namePattern = safeFullNamePattern(profile.name);

  const [calendarRows, invitationRows] = await Promise.all([
    fetchPersonCalendarEvents(sql, userId, address, addressPattern, namePattern),
    fetchPersonStandaloneInvitations(sql, userId, address),
  ]);

  const sentCount = Number(profile.sent_count) || 0;
  const receivedCount = Number(profile.received_count) || 0;
  const totalCount = Number(profile.total_count) || 0;
  const daysSinceContact = daysSinceTimestamp(profile.last_contact_at, today);
  const screening = profile.screening ?? { key: null, decision: null };
  const blocked = screening.decision === 'blocked';

  const keepInTouch = buildKeepInTouch(
    {
      sentCount,
      receivedCount,
      totalCount,
      daysSinceContact,
      keepInTouchDays: profile.keep_in_touch_days,
      keepInTouchNextAt: profile.keep_in_touch_next_at,
      keepInTouchDismissedAt: profile.keep_in_touch_dismissed_at,
      blocked,
    },
    today,
  );

  // Conversations: waiting_on_you first, then waiting_on_them, then recent.
  const waitingRank = (/** @type {string | null} */ state) =>
    state === 'waiting_on_you' ? 0 : state === 'waiting_on_them' ? 1 : 2;
  const conversations = conversationRows
    .map((/** @type {any} */ row) => {
      const waitingState = classifyWaitingState(row, today);
      return {
        threadId: row.thread_id,
        messageId: row.id,
        subject: row.subject || '(No subject)',
        snippet: row.snippet || '',
        lastMessageAt: new Date(row.sent_at).toISOString(),
        messageCount: Number(row.message_count) || 1,
        lastDirection: row.is_sent ? 'sent' : 'received',
        waitingState,
        isUnread: Boolean(row.is_unread),
        isStarred: Boolean(row.is_starred),
        isArchived: Boolean(row.is_archived),
        followUpAt: row.follow_up_at ? new Date(row.follow_up_at).toISOString() : null,
        hasAttachments: Boolean(row.has_attachments),
        latestMessage: {
          id: row.id,
          from_name: row.from_name,
          from_address: row.from_address,
          recipients: row.recipients,
          subject: row.subject,
          snippet: row.snippet,
          sent_at: row.sent_at,
          is_sent: Boolean(row.is_sent),
          is_unread: Boolean(row.is_unread),
          is_starred: Boolean(row.is_starred),
          is_archived: Boolean(row.is_archived),
          scheduled_for: row.scheduled_for,
          follow_up_at: row.follow_up_at,
          has_html: Boolean(row.has_html),
          has_attachments: Boolean(row.has_attachments),
        },
      };
    })
    .sort((a, b) => {
      const rankDiff = waitingRank(a.waitingState) - waitingRank(b.waitingState);
      if (rankDiff !== 0) return rankDiff;
      return b.lastMessageAt.localeCompare(a.lastMessageAt);
    });

  const files = fileRows.map((/** @type {any} */ row) => ({
    id: row.id,
    filename: row.filename || null,
    contentType: row.content_type || null,
    sizeBytes: (row.size_bytes ?? null) === null ? null : Number(row.size_bytes),
    downloadable: Boolean(row.downloadable),
    embedded: Boolean(row.embedded),
    direction: row.is_sent ? 'sent' : 'received',
    messageId: row.message_id,
    subject: row.subject || null,
    date: row.sent_at,
    unread: Boolean(row.is_unread),
    starred: Boolean(row.is_starred),
    archived: Boolean(row.is_archived),
  }));

  // Expand recurring calendar events within ±180 days of today; keep non-recurring
  // rows as-is so older historical meetings stay visible.
  const recurringRows = calendarRows.filter((/** @type {any} */ row) => row.recurrenceRule);
  const singleRows = calendarRows.filter((/** @type {any} */ row) => !row.recurrenceRule);
  const expandedRecurring = recurringRows.length
    ? expandEventsPage(recurringRows, new Date(`${today}T00:00:00Z`), {
        from: addCalendarDays(today, -EVENT_WINDOW_DAYS),
        to: addCalendarDays(today, EVENT_WINDOW_DAYS),
      }).events
    : [];

  const allEvents = [
    ...singleRows.map((/** @type {any} */ row) => ({
      id: row.id,
      title: row.title,
      description: row.description ?? null,
      location: row.location ?? null,
      date: row.date,
      start: row.start,
      duration: Number(row.duration) || 30,
      allDay: Boolean(row.allDay),
      calendar: row.calendar ?? null,
      calendarName: row.calendarName ?? null,
      calendarColor: row.calendarColor ?? null,
      response: row.response ?? null,
      messageId: row.messageId ?? null,
      source: 'cookie',
    })),
    ...expandedRecurring.map((/** @type {any} */ row) => ({
      id: row.id,
      title: row.title,
      description: row.description ?? null,
      location: row.location ?? null,
      date: row.date,
      start: row.start,
      duration: Number(row.duration) || 30,
      allDay: Boolean(row.allDay),
      calendar: row.calendar ?? null,
      calendarName: row.calendarName ?? null,
      calendarColor: row.calendarColor ?? null,
      response: row.response ?? null,
      messageId: row.messageId ?? null,
      source: 'cookie',
    })),
    ...invitationRows.map((/** @type {any} */ row) => ({
      id: `invitation:${row.id}`,
      title: row.title,
      description: row.description ?? null,
      location: row.location ?? null,
      date: row.date,
      start: row.start,
      duration: Number(row.duration) || 30,
      allDay: Boolean(row.allDay),
      calendar: null,
      calendarName: 'Invitation',
      calendarColor: null,
      response: row.response ?? null,
      messageId: row.messageId ?? null,
      source: 'invitation',
    })),
  ];

  const upcomingEvents = allEvents
    .filter((event) => event.date >= today)
    .sort((a, b) =>
      a.date !== b.date ? a.date.localeCompare(b.date) : a.start.localeCompare(b.start),
    )
    .slice(0, 50);

  const pastEvents = allEvents
    .filter((event) => event.date < today)
    .sort((a, b) =>
      a.date !== b.date ? b.date.localeCompare(a.date) : b.start.localeCompare(a.start),
    )
    .slice(0, 50);

  const commitments = commitmentRows.map((/** @type {any} */ row) => ({
    ...row,
    direction: row.message?.is_sent ? 'from_you' : 'from_them',
  }));

  const dates = dateRows
    .map((/** @type {any} */ row) => formatContactDate(row, today))
    .sort((a, b) => {
      const aUpcoming = a.daysUntil >= 0 ? a.daysUntil : 1_000_000 - a.daysUntil;
      const bUpcoming = b.daysUntil >= 0 ? b.daysUntil : 1_000_000 - b.daysUntil;
      return aUpcoming - bUpcoming;
    });

  return noStore(
    Response.json({
      today,
      person: {
        address,
        name: profile.name ?? null,
        company: profile.company ?? null,
        role: profile.role ?? null,
        linkedinUrl: profile.linkedin_url ?? null,
        notes: profile.notes ?? '',
        screening,
        stats: {
          sentCount,
          receivedCount,
          totalCount,
          lastContactAt: profile.last_contact_at
            ? new Date(profile.last_contact_at).toISOString()
            : null,
          firstContactAt: profile.first_contact_at
            ? new Date(profile.first_contact_at).toISOString()
            : null,
          daysSinceContact,
        },
        keepInTouch,
      },
      conversations,
      files,
      events: {
        upcoming: upcomingEvents,
        past: pastEvents,
      },
      commitments,
      dates,
    }),
  );
}

// ---------------------------------------------------------------------------
// PATCH /messages/people/keep-in-touch

/**
 * PATCH /messages/people/keep-in-touch
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 */
export async function updateKeepInTouch(sql, userId, body) {
  const address = normalizeContactAddress(body?.address);
  if (!address) {
    return noStore(Response.json({ error: 'A valid email address is required' }, { status: 400 }));
  }
  const action = String(body?.action ?? '');
  if (!KEEP_IN_TOUCH_ACTIONS.has(action)) {
    return noStore(Response.json({ error: 'Invalid keep-in-touch action' }, { status: 400 }));
  }

  const today = resolveToday(body?.today);

  if (action === 'dismiss') {
    const [saved] = await sql`
      INSERT INTO contact_insights (user_id, address, keep_in_touch_dismissed_at)
      VALUES (${userId}, ${address}, now())
      ON CONFLICT (user_id, address) DO UPDATE SET
        keep_in_touch_days = NULL,
        keep_in_touch_next_at = NULL,
        keep_in_touch_dismissed_at = now(),
        updated_at = now()
      RETURNING keep_in_touch_days,
                to_char(keep_in_touch_next_at, 'YYYY-MM-DD') AS keep_in_touch_next_at,
                keep_in_touch_dismissed_at
    `;
    return noStore(
      Response.json({
        address,
        keepInTouch: buildKeepInTouch(
          {
            sentCount: 0,
            receivedCount: 0,
            totalCount: 0,
            daysSinceContact: null,
            keepInTouchDays: saved.keep_in_touch_days,
            keepInTouchNextAt: saved.keep_in_touch_next_at,
            keepInTouchDismissedAt: saved.keep_in_touch_dismissed_at,
            blocked: false,
          },
          today,
        ),
      }),
    );
  }

  if (action === 'clear') {
    const [saved] = await sql`
      INSERT INTO contact_insights (user_id, address, keep_in_touch_days, keep_in_touch_next_at, keep_in_touch_dismissed_at)
      VALUES (${userId}, ${address}, NULL, NULL, NULL)
      ON CONFLICT (user_id, address) DO UPDATE SET
        keep_in_touch_days = NULL,
        keep_in_touch_next_at = NULL,
        keep_in_touch_dismissed_at = NULL,
        updated_at = now()
      RETURNING keep_in_touch_days,
                to_char(keep_in_touch_next_at, 'YYYY-MM-DD') AS keep_in_touch_next_at,
                keep_in_touch_dismissed_at
    `;
    return noStore(
      Response.json({
        address,
        keepInTouch: buildKeepInTouch(
          {
            sentCount: 0,
            receivedCount: 0,
            totalCount: 0,
            daysSinceContact: null,
            keepInTouchDays: saved.keep_in_touch_days,
            keepInTouchNextAt: saved.keep_in_touch_next_at,
            keepInTouchDismissedAt: saved.keep_in_touch_dismissed_at,
            blocked: false,
          },
          today,
        ),
      }),
    );
  }

  if (action === 'set') {
    const rawDays = body?.days === undefined ? KEEP_IN_TOUCH_DEFAULT_DAYS : Number(body.days);
    if (
      !Number.isInteger(rawDays) ||
      rawDays < KEEP_IN_TOUCH_MIN_DAYS ||
      rawDays > KEEP_IN_TOUCH_MAX_DAYS
    ) {
      return noStore(
        Response.json(
          {
            error: `Cadence must be between ${KEEP_IN_TOUCH_MIN_DAYS} and ${KEEP_IN_TOUCH_MAX_DAYS} days`,
          },
          { status: 400 },
        ),
      );
    }
    let nextAt = addCalendarDays(today, rawDays);
    if (body?.nextAt !== undefined && body?.nextAt !== null && body?.nextAt !== '') {
      if (!validIsoDate(body.nextAt)) {
        return noStore(
          Response.json({ error: 'nextAt must be a valid YYYY-MM-DD date' }, { status: 400 }),
        );
      }
      nextAt = body.nextAt;
    }
    const [saved] = await sql`
      INSERT INTO contact_insights (user_id, address, keep_in_touch_days, keep_in_touch_next_at, keep_in_touch_dismissed_at)
      VALUES (${userId}, ${address}, ${rawDays}, ${nextAt}::date, NULL)
      ON CONFLICT (user_id, address) DO UPDATE SET
        keep_in_touch_days = EXCLUDED.keep_in_touch_days,
        keep_in_touch_next_at = EXCLUDED.keep_in_touch_next_at,
        keep_in_touch_dismissed_at = NULL,
        updated_at = now()
      RETURNING keep_in_touch_days,
                to_char(keep_in_touch_next_at, 'YYYY-MM-DD') AS keep_in_touch_next_at,
                keep_in_touch_dismissed_at
    `;
    return noStore(
      Response.json({
        address,
        keepInTouch: buildKeepInTouch(
          {
            sentCount: 0,
            receivedCount: 0,
            totalCount: 0,
            daysSinceContact: null,
            keepInTouchDays: saved.keep_in_touch_days,
            keepInTouchNextAt: saved.keep_in_touch_next_at,
            keepInTouchDismissedAt: saved.keep_in_touch_dismissed_at,
            blocked: false,
          },
          today,
        ),
      }),
    );
  }

  // 'done' or 'snooze' requires an existing cadence (or uses provided days / default).
  const [existing] = await sql`
    SELECT keep_in_touch_days,
           to_char(keep_in_touch_next_at, 'YYYY-MM-DD') AS keep_in_touch_next_at
    FROM contact_insights
    WHERE user_id = ${userId} AND address = ${address}
  `;
  const cadence = existing?.keep_in_touch_days
    ? Number(existing.keep_in_touch_days)
    : KEEP_IN_TOUCH_DEFAULT_DAYS;

  let nextAt;
  if (action === 'done') {
    nextAt = addCalendarDays(today, cadence);
  } else {
    const snoozeDays = body?.days === undefined ? 14 : Number(body.days);
    if (!Number.isInteger(snoozeDays) || snoozeDays < 1 || snoozeDays > KEEP_IN_TOUCH_MAX_DAYS) {
      return noStore(
        Response.json({ error: 'Snooze days must be between 1 and 365' }, { status: 400 }),
      );
    }
    const base =
      existing?.keep_in_touch_next_at && existing.keep_in_touch_next_at > today
        ? existing.keep_in_touch_next_at
        : today;
    nextAt = addCalendarDays(base, snoozeDays);
  }

  const [saved] = await sql`
    INSERT INTO contact_insights (user_id, address, keep_in_touch_days, keep_in_touch_next_at, keep_in_touch_dismissed_at)
    VALUES (${userId}, ${address}, ${cadence}, ${nextAt}::date, NULL)
    ON CONFLICT (user_id, address) DO UPDATE SET
      keep_in_touch_days = EXCLUDED.keep_in_touch_days,
      keep_in_touch_next_at = EXCLUDED.keep_in_touch_next_at,
      keep_in_touch_dismissed_at = NULL,
      updated_at = now()
    RETURNING keep_in_touch_days,
              to_char(keep_in_touch_next_at, 'YYYY-MM-DD') AS keep_in_touch_next_at,
              keep_in_touch_dismissed_at
  `;
  return noStore(
    Response.json({
      address,
      keepInTouch: buildKeepInTouch(
        {
          sentCount: 0,
          receivedCount: 0,
          totalCount: 0,
          daysSinceContact: null,
          keepInTouchDays: saved.keep_in_touch_days,
          keepInTouchNextAt: saved.keep_in_touch_next_at,
          keepInTouchDismissedAt: saved.keep_in_touch_dismissed_at,
          blocked: false,
        },
        today,
      ),
    }),
  );
}

// ---------------------------------------------------------------------------
// POST / PATCH / DELETE /messages/people/dates

/** @param {any} body */
function parseDatePayload(body) {
  const kind = body?.kind === undefined ? 'custom' : String(body.kind);
  if (!DATE_KINDS.has(kind)) return { error: 'Date kind must be birthday, anniversary, or custom' };

  const defaultLabel =
    kind === 'birthday' ? 'Birthday' : kind === 'anniversary' ? 'Anniversary' : '';
  const label = String(body?.label ?? defaultLabel).trim();
  if (!label || label.length > 120) {
    return { error: 'Date label must be between 1 and 120 characters' };
  }

  const month = Number(body?.month);
  const day = Number(body?.day);
  const rawYear = body?.year;
  const year = rawYear === null || rawYear === undefined || rawYear === '' ? null : Number(rawYear);
  if (!validContactDate(month, day, year)) {
    return { error: 'Enter a valid calendar date' };
  }

  const repeatsYearly = body?.repeatsYearly === undefined ? true : Boolean(body.repeatsYearly);
  if (!repeatsYearly && year === null) {
    return { error: 'A one-off date must include a year' };
  }

  return { kind, label, month, day, year, repeatsYearly };
}

/**
 * POST /messages/people/dates
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 */
export async function createContactDate(sql, userId, body) {
  const address = normalizeContactAddress(body?.address);
  if (!address) {
    return noStore(Response.json({ error: 'A valid email address is required' }, { status: 400 }));
  }
  const parsed = parseDatePayload(body);
  if ('error' in parsed) {
    return noStore(Response.json({ error: parsed.error }, { status: 400 }));
  }
  const today = resolveToday(body?.today);

  const [created] = await sql`
    INSERT INTO contact_dates (user_id, address, label, kind, month, day, year, repeats_yearly)
    VALUES (${userId}, ${address}, ${parsed.label}, ${parsed.kind}, ${parsed.month}, ${parsed.day}, ${parsed.year}, ${parsed.repeatsYearly})
    RETURNING id, address, label, kind, month, day, year, repeats_yearly
  `;
  return noStore(
    Response.json(
      { date: formatContactDate(/** @type {any} */ (created), today) },
      { status: 201 },
    ),
  );
}

/**
 * PATCH /messages/people/dates
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 */
export async function updateContactDate(sql, userId, body) {
  if (!validId(body?.id)) {
    return noStore(Response.json({ error: 'A valid date id is required' }, { status: 400 }));
  }
  const parsed = parseDatePayload(body);
  if ('error' in parsed) {
    return noStore(Response.json({ error: parsed.error }, { status: 400 }));
  }
  const today = resolveToday(body?.today);

  const [updated] = await sql`
    UPDATE contact_dates
    SET label = ${parsed.label},
        kind = ${parsed.kind},
        month = ${parsed.month},
        day = ${parsed.day},
        year = ${parsed.year},
        repeats_yearly = ${parsed.repeatsYearly},
        updated_at = now()
    WHERE id = ${body.id} AND user_id = ${userId}
    RETURNING id, address, label, kind, month, day, year, repeats_yearly
  `;
  if (!updated) {
    return noStore(Response.json({ error: 'Date not found' }, { status: 404 }));
  }
  return noStore(Response.json({ date: formatContactDate(/** @type {any} */ (updated), today) }));
}

/**
 * DELETE /messages/people/dates?id=<uuid>
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {string | null} id
 */
export async function deleteContactDate(sql, userId, id) {
  if (!validId(id)) {
    return noStore(Response.json({ error: 'A valid date id is required' }, { status: 400 }));
  }
  const [deleted] = await sql`
    DELETE FROM contact_dates
    WHERE id = ${id} AND user_id = ${userId}
    RETURNING id
  `;
  if (!deleted) {
    return noStore(Response.json({ error: 'Date not found' }, { status: 404 }));
  }
  return noStore(Response.json({ deleted: true, id: deleted.id }));
}
