import {
  decodeCursor,
  encodeCursor,
  validId,
  validTimestamp,
} from '../../../../shared/pagination.js';
import {
  filterNamesProjects,
  isQueryFilter,
  loadTaskFilter,
  taskFilterSql,
} from './taskFilters.js';
import { blockedByColumn } from './taskDependencies.js';
import { cleanLabelName } from './taskLabels.js';

// The notes a task was suggested from (Meeting Follow-through), as
// {id, title}, or null. Only the task panel shows it, so only a detail read
// pays for the lookup.
function sourceDocumentColumn(sql) {
  return sql`(SELECT jsonb_build_object('id', d.id, 'title', d.title) FROM documents d
      WHERE d.id = t.source_document_id AND d.user_id = t.user_id) AS "sourceDocument",`;
}

// The commitment a task was made from (Commitments in Tasks), with the email
// it was found in, as {id, messageId, subject}, or null.
function sourceCommitmentColumn(sql) {
  return sql`(SELECT jsonb_build_object('id', c.id, 'messageId', m.id, 'subject', m.subject)
      FROM commitments c JOIN messages m ON m.id = c.message_id
      WHERE c.id = t.source_commitment_id AND c.user_id = t.user_id) AS "sourceCommitment",`;
}

function columns(sql, full = false) {
  return sql`t.id, t.kind, t.project_id AS "projectId", t.parent_id AS "parentId", t.content,
    ${full ? sql`t.description` : sql`left(t.description, 240)`} AS description,
    t.recurrence, to_char(t.due_time, 'HH24:MI') AS "dueTime", t.time_zone AS "timeZone",
    t.duration_minutes AS "durationMinutes", t.labels, to_char(t.due_date, 'YYYY-MM-DD') AS "dueDate", t.priority, t.position,
    t.today_position AS "todayPosition", t.completed_at AS "completedAt", t.created_at AS "createdAt",
    ${blockedByColumn(sql)},
    ${full ? sourceDocumentColumn(sql) : sql``}
    ${full ? sourceCommitmentColumn(sql) : sql``}
    to_char(t.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time`;
}

/** @param {import('postgres').Sql} sql @param {string} userId @param {URL} url */
export async function getTaskPage(sql, userId, url) {
  const project = url.searchParams.get('project') ?? 'inbox';
  const today = project === 'today';
  // A label view: `label:<name>` filters across every project, ordered the
  // way a project list is.
  const isLabel = project.startsWith('label:');
  const label = isLabel ? cleanLabelName(project.slice('label:'.length)) : null;
  if (isLabel && !label) return Response.json({ error: 'Invalid label' }, { status: 400 });
  // A saved filter: `filter:<id>` lists the tasks its rules fit across every
  // project. Its date rules are relative to the caller's own day, so like
  // Today it needs the date; the rows come back by due date, undated last.
  const isFilter = project.startsWith('filter:');
  const filterId = isFilter ? project.slice('filter:'.length) : null;
  if (isFilter && !validId(filterId)) {
    return Response.json({ error: 'Invalid filter' }, { status: 400 });
  }
  const date = url.searchParams.get('date');
  if (!['today', 'inbox'].includes(project) && !isLabel && !isFilter && !validId(project))
    return Response.json({ error: 'Invalid project' }, { status: 400 });
  if (
    (today || isFilter) &&
    (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? '') ||
      !validTimestamp(date) ||
      new Date(date ?? '').toISOString().slice(0, 10) !== date)
  )
    return Response.json({ error: 'Invalid date' }, { status: 400 });
  const filter = isFilter ? await loadTaskFilter(sql, userId, String(filterId)) : null;
  if (isFilter && !filter) return Response.json({ error: 'Filter not found' }, { status: 404 });
  // A query filter lists sub-tasks beside top-level tasks (its `subtask`
  // term asks for exactly those), though never one whose parent is done;
  // and its # terms name projects, read here so they can become ids.
  const listsSubtasks = Boolean(filter) && isQueryFilter(filter);
  const projects =
    filter && filterNamesProjects(filter)
      ? await sql`SELECT id, name, parent_id AS "parentId" FROM task_projects WHERE user_id = ${userId}`
      : [];
  let cursor;
  try {
    cursor = decodeCursor(
      url.searchParams.get('after'),
      (value) =>
        Array.isArray(value) &&
        value.length === 5 &&
        // A filter page cursors past undated rows with the date 'infinity'.
        (validTimestamp(value[0]) || value[0] === 'infinity') &&
        (value[1] === null || Number.isFinite(value[1])) &&
        Number.isFinite(value[2]) &&
        validTimestamp(value[3]) &&
        validId(value[4]),
    );
  } catch {
    return Response.json({ error: 'Invalid task cursor' }, { status: 400 });
  }
  // Today's rows are all dated; a filter's may not be, and those go last —
  // after any real date, which 'infinity' is past and 9999-12-31 is not.
  const undated = 'infinity';
  const orderDate = today
    ? sql`t.due_date`
    : filter
      ? sql`COALESCE(t.due_date, DATE 'infinity')`
      : sql`DATE '0001-01-01'`;
  const orderPosition = today
    ? sql`COALESCE(t.today_position, 'Infinity'::float8)`
    : sql`0::float8`;
  const rows = await sql`SELECT ${columns(sql)} FROM task_items t
    WHERE t.user_id = ${userId}
      ${
        listsSubtasks
          ? sql`AND (t.parent_id IS NULL OR EXISTS (
              SELECT 1 FROM task_items p
              WHERE p.id = t.parent_id AND p.user_id = ${userId} AND p.completed_at IS NULL))`
          : sql`AND t.parent_id IS NULL`
      }
      ${url.searchParams.get('completed') === '1' ? sql`` : sql`AND t.completed_at IS NULL`}
      ${
        today
          ? sql`AND t.due_date <= ${date}::date`
          : filter
            ? sql`AND t.kind = 'task' AND ${taskFilterSql(sql, filter, String(date), /** @type {any} */ (projects))}`
            : label
              ? sql`AND t.labels @> ARRAY[${label}]::text[]`
              : project === 'inbox'
                ? sql`AND t.project_id IS NULL`
                : sql`AND t.project_id = ${project}::uuid`
      }
      ${
        cursor
          ? sql`AND (${orderDate}, ${orderPosition}, t.position, t.created_at, t.id) >
        (${cursor[0]}::date, ${cursor[1] ?? 'Infinity'}::float8, ${cursor[2]}::float8, ${cursor[3]}::text::timestamptz, ${cursor[4]}::uuid)`
          : sql``
      }
    ORDER BY ${orderDate}, ${orderPosition}, t.position, t.created_at, t.id LIMIT 101`;
  const last = rows.slice(0, 100).at(-1);
  const items = rows
    .slice(0, 100)
    .map(({ cursor_time: _cursorTime, ...row }) => ({ ...row, summary: true }));
  return Response.json({
    items,
    nextCursor:
      rows.length > 100 && last
        ? encodeCursor([
            today ? last.dueDate : filter ? (last.dueDate ?? undated) : '0001-01-01',
            today ? last.todayPosition : 0,
            Number(last.position),
            last.cursor_time,
            last.id,
          ])
        : null,
  });
}

/** @param {import('postgres').Sql} sql @param {string} userId @param {URL} url */
export async function getTaskDetail(sql, userId, url) {
  const id = url.searchParams.get('id');
  if (!validId(id)) return Response.json({ error: 'Invalid task id' }, { status: 400 });
  let cursor;
  try {
    cursor = decodeCursor(
      url.searchParams.get('after'),
      (value) =>
        Array.isArray(value) &&
        value.length === 3 &&
        Number.isFinite(value[0]) &&
        validTimestamp(value[1]) &&
        validId(value[2]),
    );
  } catch {
    return Response.json({ error: 'Invalid subtask cursor' }, { status: 400 });
  }
  // Fetch item, bounded subtask page, and counts in a single SQL round trip
  // because postgres.js serializes calls on a single connection (max: 1).
  const [result] = await sql`
    WITH target AS (
      SELECT ${columns(sql, true)} FROM task_items t
      WHERE t.user_id = ${userId} AND t.id = ${id}
    ),
    subtask_page AS (
      SELECT ${columns(sql, true)} FROM task_items t
      WHERE t.user_id = ${userId} AND t.parent_id = ${id}
        ${cursor ? sql`AND (t.position, t.created_at, t.id) > (${cursor[0]}::float8, ${cursor[1]}::text::timestamptz, ${cursor[2]}::uuid)` : sql``}
      ORDER BY t.position, t.created_at, t.id LIMIT 101
    ),
    subtask_counts AS (
      SELECT count(*)::int AS total, count(*) FILTER (WHERE completed_at IS NOT NULL)::int AS done
      FROM task_items WHERE user_id = ${userId} AND parent_id = ${id}
    )
    SELECT
      (SELECT row_to_json(target) FROM target) AS item,
      COALESCE((SELECT json_agg(subtask_page) FROM subtask_page), '[]'::json) AS rows,
      (SELECT row_to_json(subtask_counts) FROM subtask_counts) AS counts
  `;
  const item = result?.item ?? null;
  if (!item) return Response.json({ error: 'Task not found' }, { status: 404 });
  const normalizeIso = (/** @type {any} */ value) =>
    value ? new Date(value).toISOString() : value;
  const formatRow = (/** @type {any} */ row) => {
    const rest = { ...row };
    delete rest.cursor_time;
    if (rest.createdAt !== undefined) rest.createdAt = normalizeIso(rest.createdAt);
    if (rest.completedAt !== undefined) rest.completedAt = normalizeIso(rest.completedAt);
    return rest;
  };
  const rows = result.rows ?? [];
  const counts = result.counts ?? { total: 0, done: 0 };
  const last = rows.slice(0, 100).at(-1);
  const subtasks = rows.slice(0, 100).map(formatRow);
  return Response.json({
    item: { ...formatRow(item), summary: false },
    subtasks,
    counts,
    nextCursor:
      rows.length > 100 && last
        ? encodeCursor([Number(last.position), last.cursor_time, last.id])
        : null,
  });
}
