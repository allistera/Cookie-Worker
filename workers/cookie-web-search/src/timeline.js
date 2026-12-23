// GET /timeline — what happened across Cookie in a date window: mail received
// and sent, tasks created, completed, reopened and deleted, documents created
// and edited. Assembled on read from the tables each app already keeps, so
// the history reaches back as far as they do. The Web adds ended calendar
// events from the calendar API, which merges Google.
import { addDays, validTimeZone } from '../../cookie-web-calendar/src/availabilityTime.js';

export const TIMELINE_KINDS = /** @type {const} */ ([
  'mail_received',
  'mail_sent',
  'task_created',
  'task_completed',
  'task_reopened',
  'task_deleted',
  'document_created',
  'document_edited',
]);
const MAIL_KINDS = new Set(['mail_received', 'mail_sent']);
const TASK_KINDS = new Set(['task_created', 'task_completed', 'task_reopened', 'task_deleted']);
const MAX_DAYS = 31;
const DAY_MS = 86_400_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** @param {string | null} value */
function dayNumber(value) {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const ms = Date.parse(`${value}T00:00:00Z`);
  // Date.parse rolls 2026-02-30 over; a real date round-trips.
  return Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== value ? null : ms / DAY_MS;
}

/**
 * @typedef {{from: string, to: string, timeZone: string, kinds: Set<string>,
 *   person: string | null, project: string | null}} TimelineQuery
 * @param {URL} url
 * @returns {TimelineQuery | {error: string}}
 */
export function parseTimelineQuery(url) {
  const params = url.searchParams;
  const from = params.get('from') ?? '';
  const to = params.get('to') ?? '';
  const start = dayNumber(from);
  const end = dayNumber(to);
  if (start === null || end === null) return { error: 'from and to must be dates.' };
  if (end <= start || end - start > MAX_DAYS) return { error: 'Choose a window of 1 to 31 days.' };
  const timeZone = params.get('timeZone') ?? '';
  if (!validTimeZone(timeZone)) return { error: 'Unknown time zone.' };

  /** @type {Set<string>} */
  let kinds = new Set(TIMELINE_KINDS);
  const types = params.get('types');
  if (types) {
    const asked = types
      .split(',')
      .map((type) => type.trim())
      .filter(Boolean);
    const unknown = asked.find((type) => !kinds.has(type));
    if (unknown) return { error: `Unknown activity type: ${unknown}.` };
    kinds = new Set(asked);
  }

  const person = params.get('person')?.trim().toLowerCase() || null;
  const project = params.get('project')?.trim() || null;
  if (project && !UUID.test(project)) return { error: 'project must be a project id.' };
  // A filter that can only match one kind of activity hides the rest.
  if (person) kinds = new Set([...kinds].filter((kind) => MAIL_KINDS.has(kind)));
  if (project) kinds = new Set([...kinds].filter((kind) => TASK_KINDS.has(kind)));
  return { from, to, timeZone, kinds, person, project };
}

const MAX_ITEMS = 500;
const TASK_ACTIONS = /** @type {Record<string, string>} */ ({
  created: 'task_created',
  completed: 'task_completed',
  reopened: 'task_reopened',
  deleted: 'task_deleted',
});

/**
 * @typedef {{
 *   id: string, kind: string, at: string, title: string,
 *   person: {name: string | null, address: string} | null,
 *   project: {id: string, name: string} | null,
 *   ai: boolean, ref: string | null,
 * }} TimelineItem
 */

/** A recipient is stored as an address or as {name, address}. @param {unknown} entry */
function recipient(entry) {
  if (typeof entry === 'string') return entry ? { name: null, address: entry } : null;
  const { name = null, address = '' } = /** @type {any} */ (entry ?? {});
  return address ? { name: name || null, address } : null;
}

/** @param {Date | string} value */
const iso = (value) => new Date(value).toISOString();

/**
 * @param {import('postgres').Sql} sql @param {string} userId @param {TimelineQuery} query
 * @returns {Promise<{items: TimelineItem[], truncated: boolean}>}
 */
export async function loadTimeline(sql, userId, { from, to, timeZone, kinds, person, project }) {
  const wanted = (/** @type {string[]} */ names) => names.some((name) => kinds.has(name));
  const actions = Object.keys(TASK_ACTIONS).filter((action) => kinds.has(TASK_ACTIONS[action]));
  // Every query reads at most one more row than is shown, to tell when a
  // window was cut short. The bounds are the caller's local midnights.
  const [mail, tasks, edits, created] = await Promise.all([
    wanted(['mail_received', 'mail_sent'])
      ? sql`
        SELECT m.id, m.is_sent, m.sent_at, m.subject, m.from_name, m.from_address, rc.recipients
        FROM messages m
        LEFT JOIN message_ai ai ON ai.message_id = m.id
        -- Old ingest rows can hold recipients double-encoded as a JSON string.
        CROSS JOIN LATERAL (
          SELECT CASE WHEN jsonb_typeof(m.recipients) = 'string'
                      THEN (m.recipients #>> '{}')::jsonb ELSE m.recipients END AS recipients
        ) rc
        WHERE m.user_id = ${userId}
          AND m.screening_status = 'allowed'
          AND m.sent_at >= (${from}::date)::timestamp AT TIME ZONE ${timeZone}
          AND m.sent_at < (${to}::date)::timestamp AT TIME ZONE ${timeZone}
          AND NOT m.is_deleted
          AND COALESCE(ai.spam_verdict, 'inbox') <> 'spam'
          AND NOT (m.is_sent AND m.scheduled_for IS NOT NULL AND m.scheduled_for > now())
          AND (${kinds.has('mail_sent')}::boolean OR NOT m.is_sent)
          AND (${kinds.has('mail_received')}::boolean OR m.is_sent)
          AND (${person}::text IS NULL
            OR lower(btrim(m.from_address)) = ${person}
            OR EXISTS (
              SELECT 1 FROM jsonb_array_elements(
                CASE WHEN jsonb_typeof(rc.recipients->'to') = 'array' THEN rc.recipients->'to' ELSE '[]'::jsonb END
                || CASE WHEN jsonb_typeof(rc.recipients->'cc') = 'array' THEN rc.recipients->'cc' ELSE '[]'::jsonb END
                || CASE WHEN jsonb_typeof(rc.recipients->'bcc') = 'array' THEN rc.recipients->'bcc' ELSE '[]'::jsonb END
              ) AS r(entry)
              WHERE lower(btrim(CASE WHEN jsonb_typeof(r.entry) = 'string'
                THEN r.entry #>> '{}' ELSE r.entry->>'address' END)) = ${person}))
        ORDER BY m.sent_at DESC, m.id DESC
        LIMIT ${MAX_ITEMS + 1}`
      : [],
    actions.length
      ? sql`
        SELECT a.id, a.task_id, a.task_title, a.action, a.occurred_at,
               t.id IS NOT NULL AS live, p.id AS project_id, p.name AS project_name
        FROM task_activity a
        LEFT JOIN task_items t ON t.id = a.task_id AND t.user_id = a.user_id
        LEFT JOIN task_projects p ON p.id = t.project_id
        WHERE a.user_id = ${userId}
          AND a.action = ANY(${actions}::text[])
          AND a.occurred_at >= (${from}::date)::timestamp AT TIME ZONE ${timeZone}
          AND a.occurred_at < (${to}::date)::timestamp AT TIME ZONE ${timeZone}
          AND (${project}::uuid IS NULL OR t.project_id = ${project}::uuid)
        ORDER BY a.occurred_at DESC, a.id DESC
        LIMIT ${MAX_ITEMS + 1}`
      : [],
    // A version snapshots the content it replaces, stamped with when that
    // content was written; the latest content is on the document itself.
    // Saves to one document in the same local hour make one edit.
    kinds.has('document_edited')
      ? sql`
        WITH edits AS (
          SELECT v.document_id, v.edited_at AS at, v.source
          FROM document_versions v
          WHERE v.user_id = ${userId}
            AND v.edited_at >= (${from}::date)::timestamp AT TIME ZONE ${timeZone}
            AND v.edited_at < (${to}::date)::timestamp AT TIME ZONE ${timeZone}
          UNION ALL
          -- content_updated_at alone: on documents last written before it
          -- existed, updated_at also moves for a star, tag or folder move.
          -- Every content write sets updated_at too, so the range on it is
          -- implied and lets the (user_id, updated_at) index narrow the scan.
          SELECT d.id, d.content_updated_at, d.content_source
          FROM documents d
          WHERE d.user_id = ${userId}
            AND d.updated_at >= (${from}::date)::timestamp AT TIME ZONE ${timeZone}
            AND d.content_updated_at >= (${from}::date)::timestamp AT TIME ZONE ${timeZone}
            AND d.content_updated_at < (${to}::date)::timestamp AT TIME ZONE ${timeZone}
        )
        SELECT d.id, d.title, max(e.at) AS at, bool_or(e.source = 'ai') AS ai
        FROM edits e
        JOIN documents d ON d.id = e.document_id AND d.user_id = ${userId}
        WHERE e.at > d.created_at
        GROUP BY d.id, d.title, date_trunc('hour', e.at AT TIME ZONE ${timeZone})
        ORDER BY at DESC, d.id DESC
        LIMIT ${MAX_ITEMS + 1}`
      : [],
    kinds.has('document_created')
      ? sql`
        SELECT d.id, d.title, d.created_at
        FROM documents d
        WHERE d.user_id = ${userId}
          AND d.created_at >= (${from}::date)::timestamp AT TIME ZONE ${timeZone}
          AND d.created_at < (${to}::date)::timestamp AT TIME ZONE ${timeZone}
        ORDER BY d.created_at DESC, d.id DESC
        LIMIT ${MAX_ITEMS + 1}`
      : [],
  ]);

  /** @type {TimelineItem[]} */
  const items = [
    ...mail.map((/** @type {any} */ row) => ({
      id: `mail:${row.id}`,
      kind: row.is_sent ? 'mail_sent' : 'mail_received',
      at: iso(row.sent_at),
      title: row.subject?.trim() || '(no subject)',
      person: row.is_sent
        ? recipient(Array.isArray(row.recipients?.to) ? row.recipients.to[0] : null)
        : { name: row.from_name || null, address: row.from_address },
      project: null,
      ai: false,
      ref: row.id,
    })),
    ...tasks.map((/** @type {any} */ row) => ({
      id: `task:${row.id}`,
      kind: TASK_ACTIONS[row.action],
      at: iso(row.occurred_at),
      title: row.task_title?.trim() || 'Untitled task',
      person: null,
      project: row.project_id ? { id: row.project_id, name: row.project_name } : null,
      ai: false,
      ref: row.live ? row.task_id : null,
    })),
    ...edits.map((/** @type {any} */ row) => ({
      id: `document:${row.id}:${iso(row.at)}`,
      kind: 'document_edited',
      at: iso(row.at),
      title: row.title?.trim() || 'Untitled',
      person: null,
      project: null,
      ai: Boolean(row.ai),
      ref: row.id,
    })),
    ...created.map((/** @type {any} */ row) => ({
      id: `document-created:${row.id}`,
      kind: 'document_created',
      at: iso(row.created_at),
      title: row.title?.trim() || 'Untitled',
      person: null,
      project: null,
      ai: false,
      ref: row.id,
    })),
  ].sort((a, b) => (a.at === b.at ? (a.id < b.id ? 1 : -1) : a.at < b.at ? 1 : -1));
  return { items: items.slice(0, MAX_ITEMS), truncated: items.length > MAX_ITEMS };
}

/**
 * @param {import('postgres').Sql} sql @param {string} userId @param {URL} url
 * @returns {Promise<Response>}
 */
export async function handleTimeline(sql, userId, url) {
  // One person's activity: never cached, refusals included.
  const headers = { 'Cache-Control': 'private, no-store' };
  const query = parseTimelineQuery(url);
  if ('error' in query) return Response.json({ error: query.error }, { status: 400, headers });
  return Response.json(await loadTimeline(sql, userId, query), { headers });
}

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const ASKS_FOR_WORK =
  // Within one short clause, so a pasted log or a long message that merely
  // contains "what did I" and a date doesn't pull in a day of activity.
  /\bwhat (did|have) i\b[^?.!\n]{0,40}?\b(work(ed)? on|do|done|get done|been doing|been working on)\b/i;

/** @param {string} date */
const weekday = (date) => new Date(`${date}T00:00:00Z`).getUTCDay();

/**
 * The day or days a "what did I work on …" question asks about, as a
 * timeline window, or null for any other question.
 * @param {string} question @param {string} now the caller's 'YYYY-MM-DDTHH:MM'
 * @returns {{from: string, to: string} | null}
 */
export function timelineQuestion(question, now) {
  if (!ASKS_FOR_WORK.test(question)) return null;
  const today = now.slice(0, 10);
  const text = question.toLowerCase();
  const oneDay = (/** @type {string} */ from) => ({ from, to: addDays(from, 1) });
  const monday = addDays(today, -((weekday(today) + 6) % 7));

  // The first day the question names wins: "yesterday, not today" is yesterday.
  /** @type {Array<[RegExp, (match: RegExpMatchArray) => {from: string, to: string} | null]>} */
  const cues = [
    [/\b(\d{4}-\d{2}-\d{2})\b/, (m) => (dayNumber(m[1]) === null ? null : oneDay(m[1]))],
    [/\btoday\b/, () => oneDay(today)],
    [/\byesterday\b/, () => oneDay(addDays(today, -1))],
    [/\bthis week\b/, () => ({ from: monday, to: addDays(today, 1) })],
    [/\blast week\b/, () => ({ from: addDays(monday, -7), to: monday })],
    [
      /\b(last )?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/,
      (m) => {
        // "last Tuesday" is the most recent Tuesday before today; a bare
        // weekday may be today.
        const back = (weekday(today) - WEEKDAYS.indexOf(m[2]) + 7) % 7;
        return oneDay(addDays(today, -(back === 0 && m[1] ? 7 : back)));
      },
    ],
  ];
  /** @type {{index: number, toWindow: (match: RegExpMatchArray) => {from: string, to: string} | null, match: RegExpMatchArray} | null} */
  let first = null;
  for (const [pattern, toWindow] of cues) {
    const match = text.match(pattern);
    if (match && (first === null || /** @type {number} */ (match.index) < first.index))
      first = { index: /** @type {number} */ (match.index), toWindow, match };
  }
  return first ? first.toWindow(first.match) : null;
}
