import { blockedByColumn, isBlockedSql } from './taskDependencies.js';
import { getTaskPage, getTaskDetail } from './taskPages.js';
import { cleanText, isCalendarDate as isIsoCalendarDate } from '../../../../shared/text.js';
// Cookie-owned tasks. Distinct from `tasks`, which holds the overnight
// enricher's gathered email action items and is not a place a person writes
// to. The two never share a row.

import { normalizeTaskMetadata, normalizeTaskDuration } from './taskMetadata.js';
import { parseTaskRecurrence, taskOccurrence } from './taskRecurrence.js';
import { pushTaskCompletion } from '../todoist/todoistPush.js';
import { isAncestorOf } from './ancestry.js';
import { archiveTasks } from './taskArchive.js';
import { attachmentKeysOf, deleteVanishedAttachments } from './taskComments.js';
import { removeTaskItemFromMeili, syncTaskItemToMeili } from './taskItemMeiliSync.js';
import { validId } from '../../../../shared/pagination.js';

const MAX_CONTENT_LENGTH = 500;
const MAX_DESCRIPTION_LENGTH = 10000;
// A divider's text is a heading on the rule, not a task title.
const MAX_DIVIDER_TEXT_LENGTH = 120;
// Todoist-style: 1 is the most urgent, 4 is the default and shows as "no
// priority". Mirrors the CHECK on task_items.priority (migration 0058).
const MIN_PRIORITY = 1;
const MAX_PRIORITY = 4;
const DEFAULT_PRIORITY = MAX_PRIORITY;
// The estimate a new task gets when the request does not mention one. An
// explicit null still creates the task with no estimate.
const DEFAULT_DURATION_MINUTES = 30;
// A row is a task, or a divider: a rule dropped between tasks to group them
// (migration 0064). A divider carries at most a short heading; it has no
// date, parent or sub-tasks, and beyond its text it only takes its place in
// the list's order and moves between projects.
const KINDS = ['task', 'divider'];

/**
 * A real calendar date in YYYY-MM-DD. The pattern alone admits 2026-02-31, which
 * Postgres refuses at the ::date cast — a 500 where the caller deserves a 400.
 *
 * @param {any} value
 */
export function isCalendarDate(value) {
  // Coerced, unlike the shared check: a value whose string form is a date
  // passes, as it always has here.
  return isIsoCalendarDate(String(value ?? ''));
}

/**
 * An integer in 1..4. Strings are refused even when numeric: the wire is
 * JSON and a client that sends "2" has a bug worth hearing about, not one
 * worth papering over.
 *
 * @param {any} value
 */
function isPriority(value) {
  return Number.isInteger(value) && value >= MIN_PRIORITY && value <= MAX_PRIORITY;
}

/** @param {import('postgres').Sql} sql @param {string} userId @param {string} id */
function fetchOwnedProject(sql, userId, id) {
  return sql`SELECT id FROM task_projects WHERE id = ${id} AND user_id = ${userId}`;
}

/**
 * Give every label name on a task write a task_labels row (migration 0079)
 * so a label typed as @name in the add dialog shows up in the sidebar
 * with the default colour. Runs inside the task write's transaction, after
 * validation, so a refused write registers nothing.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {string[]} names
 */
export async function registerTaskLabels(sql, userId, names) {
  if (!names.length) return;
  await sql`
    INSERT INTO task_labels (user_id, name)
    SELECT ${userId}, unnest(${names}::text[])
    ON CONFLICT (user_id, name) DO NOTHING
  `;
}

/**
 * GET /task-items?project=<uuid|inbox|today>[&date=YYYY-MM-DD][&completed=1]
 *
 * `today` spans every project, so it is a third branch of the same flat query
 * rather than a project filter. Its date comes from the caller: the Worker
 * cannot know what "today" is where the person is standing, and defaulting to
 * UTC would show the wrong day for most of the world for part of every day.
 *
 * It matches on or before that date, so anything overdue is carried forward
 * rather than disappearing the moment its day passes — an unfinished task
 * would otherwise be visible only inside its own project.
 *
 * The WHERE clause is one flat parameterised query rather than composed from
 * nested sql`` fragments: fragment composition is valid postgres.js, but the
 * test mock (createMockSql) evaluates a nested fragment as a plain call
 * before the outer template runs, which records an extra call and shifts the
 * FIFO result queue out from under every later query. A single query with
 * plain boolean/value parameters keeps one call per request.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {URL} url
 */
export async function getTaskItems(sql, userId, url) {
  if (url.searchParams.get('view') === 'count') {
    const ids = [...new Set((url.searchParams.get('projects') ?? '').split(',').filter(Boolean))];
    if (!ids.length || !ids.every(validId))
      return Response.json({ error: 'projects must contain valid project ids' }, { status: 400 });
    const [result] = await sql`SELECT count(*)::int AS count FROM task_items
      WHERE user_id = ${userId} AND project_id = ANY(${ids}::uuid[]) AND kind = 'task'`;
    return Response.json({ count: result.count });
  }
  if (url.searchParams.get('view') === 'page') return getTaskPage(sql, userId, url);
  if (url.searchParams.get('view') === 'detail') return getTaskDetail(sql, userId, url);
  if (url.searchParams.get('view') === 'calendar') return getCalendarTaskItems(sql, userId, url);
  if (url.searchParams.get('view') === 'tree') return getTreeTaskItems(sql, userId);
  const project = url.searchParams.get('project') ?? 'inbox';
  const inbox = project === 'inbox';
  const today = project === 'today';
  if (!inbox && !today && !validId(project)) {
    return Response.json(
      { error: 'project must be a project id, "inbox" or "today"' },
      { status: 400 },
    );
  }

  const date = url.searchParams.get('date');
  if (today && !isCalendarDate(date)) {
    return Response.json({ error: 'today requires a date=YYYY-MM-DD' }, { status: 400 });
  }

  const projectId = inbox || today ? null : project;
  const includeCompleted = url.searchParams.get('completed') === '1';

  const items = await sql`
    SELECT t.id, t.kind, t.project_id AS "projectId", t.parent_id AS "parentId", t.content,
           t.description, t.recurrence, to_char(t.due_time, 'HH24:MI') AS "dueTime",
           t.duration_minutes AS "durationMinutes", t.time_zone AS "timeZone", t.labels, to_char(t.due_date, 'YYYY-MM-DD') AS "dueDate", t.priority,
           t.position, t.today_position AS "todayPosition",
           t.completed_at AS "completedAt", t.created_at AS "createdAt",
           ${blockedByColumn(sql)}
    FROM task_items t
    WHERE t.user_id = ${userId}
      -- Today also carries the sub-tasks of every task it lists: the panel
      -- resolves sub-tasks out of the loaded list, and a sub-task rarely has
      -- a due date of its own to qualify on.
      AND CASE WHEN ${today}::boolean THEN (t.due_date <= ${today ? date : null}::date
                 OR EXISTS (SELECT 1 FROM task_items p
                            WHERE p.id = t.parent_id AND p.user_id = ${userId}
                              AND p.due_date <= ${today ? date : null}::date))
               WHEN ${inbox}::boolean THEN t.project_id IS NULL
               ELSE t.project_id = ${projectId}::uuid END
      -- Completed sub-tasks stay listed: the panel shows them checked and
      -- counts them into its "done/total" progress. Only completed top-level
      -- tasks leave the list.
      AND (${includeCompleted}::boolean OR t.completed_at IS NULL OR t.parent_id IS NOT NULL)
    -- Only Today sorts by date: it is the one list where the rows carry
    -- different due dates, and the oldest thing owed belongs at the top.
    -- Within a day it follows today_position (migration 0063), an order
    -- Today alone reads and writes, so re-arranging a day there never
    -- disturbs the projects the tasks live in; rows never arranged there
    -- fall in after the ones that were. Project and Inbox lists are in the
    -- order the person arranged them (position, migration 0062, seeded
    -- from created_at).
    ORDER BY CASE WHEN ${today}::boolean THEN t.due_date END ASC NULLS LAST,
             CASE WHEN ${today}::boolean THEN t.today_position END ASC NULLS LAST,
             t.position ASC, t.created_at ASC
  `;
  return Response.json({ items });
}

export const MAX_TREE_TASKS = 5000;

/**
 * GET /task-items?view=tree — open and completed tasks owned by the caller
 * across every project and Inbox (bounded so very large archives stay fast),
 * for the Plan / Projects tree view. `truncated` is true when the cap cut
 * the tree, so a client does not treat the list as complete.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 */
async function getTreeTaskItems(sql, userId) {
  const rows = await sql`
    SELECT t.id, t.kind, t.project_id AS "projectId", t.parent_id AS "parentId", t.content,
           t.description, t.recurrence, to_char(t.due_time, 'HH24:MI') AS "dueTime",
           t.duration_minutes AS "durationMinutes", t.time_zone AS "timeZone", t.labels,
           to_char(t.due_date, 'YYYY-MM-DD') AS "dueDate", t.priority,
           t.position, t.today_position AS "todayPosition",
           t.completed_at AS "completedAt", t.created_at AS "createdAt",
           ${blockedByColumn(sql)}
    FROM task_items t
    WHERE t.user_id = ${userId} AND t.kind = 'task'
    ORDER BY (t.completed_at IS NOT NULL) ASC, t.position ASC, t.created_at ASC, t.id ASC
    LIMIT ${MAX_TREE_TASKS + 1}
  `;
  const truncated = rows.length > MAX_TREE_TASKS;
  return Response.json({
    items: truncated ? rows.slice(0, MAX_TREE_TASKS) : rows,
    truncated,
  });
}

// The calendar asks for a little more than it shows (padding around the
// visible weeks), so a hundred days covers a month view comfortably while
// keeping the read bounded.
const MAX_CALENDAR_WINDOW_DAYS = 100;

/**
 * GET /task-items?view=calendar&from=YYYY-MM-DD&to=YYYY-MM-DD — every open
 * task, across every project, due inside the window. Cookie Calendar lays
 * these out on their due date next to the day's events. Dividers have no
 * date, so they never belong on a calendar. With completed=1 the window
 * also returns the tasks completed on their day, which the calendar shows
 * struck through; without it only open tasks come back, as the Someday row
 * wants.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {URL} url
 */
async function getCalendarTaskItems(sql, userId, url) {
  const from = url.searchParams.get('from');
  const to = url.searchParams.get('to');
  if (!isCalendarDate(from) || !isCalendarDate(to)) {
    return Response.json(
      { error: 'calendar requires from=YYYY-MM-DD and to=YYYY-MM-DD' },
      { status: 400 },
    );
  }
  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;
  if (days < 0 || days > MAX_CALENDAR_WINDOW_DAYS) {
    return Response.json(
      { error: 'calendar window must run forwards and span at most 100 days' },
      { status: 400 },
    );
  }

  const includeCompleted = url.searchParams.get('completed') === '1';

  const items = await sql`
    SELECT t.id, t.project_id AS "projectId", t.parent_id AS "parentId", t.content,
           to_char(t.due_date, 'YYYY-MM-DD') AS "dueDate",
           to_char(t.due_time, 'HH24:MI') AS "dueTime", t.duration_minutes AS "durationMinutes", t.time_zone AS "timeZone",
           t.priority, t.recurrence, t.completed_at AS "completedAt",
           ${blockedByColumn(sql)}
    FROM task_items t
    WHERE t.user_id = ${userId}
      AND t.kind = 'task'
      AND (${includeCompleted}::boolean OR t.completed_at IS NULL)
      AND t.due_date BETWEEN ${from}::date AND ${to}::date
    ORDER BY t.due_date ASC, t.due_time ASC NULLS LAST, t.position ASC, t.created_at ASC
  `;
  return Response.json({ items });
}

/**
 * POST /task-items — { content, description?, projectId?, dueDate?, dueTime?,
 * timeZone?, durationMinutes?, labels?, priority?, parentId?, kind?, recurrence?, today? }. durationMinutes
 * defaults to 30 when absent; null creates the task with no estimate. A sub-task lives in its parent's project: with parentId set,
 * the project is read from the parent row and any projectId in the body is
 * ignored, so the two can never disagree.
 *
 * kind: 'divider' creates a divider in the given project (or the Inbox): no
 * content, and never a sub-task. It lands at the bottom like any new row;
 * the client then re-arranges the list to put it where it was asked for.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 * @param {any} [env] Meilisearch config for the best-effort search sync.
 */
async function createTaskItemUnlocked(sql, userId, body, env) {
  const kind = body?.kind ?? 'task';
  if (!KINDS.includes(kind)) {
    return Response.json({ error: 'kind must be "task" or "divider"' }, { status: 400 });
  }
  if (kind === 'divider') {
    if (Object.hasOwn(body, 'durationMinutes')) {
      return Response.json(
        { error: 'A divider cannot have an estimated duration' },
        { status: 400 },
      );
    }
    return createDivider(sql, userId, body);
  }

  const content = cleanText(body?.content, MAX_CONTENT_LENGTH);
  if (!content) return Response.json({ error: 'Task content is required' }, { status: 400 });

  const description = Object.hasOwn(body ?? {}, 'description')
    ? cleanText(body.description, MAX_DESCRIPTION_LENGTH)
    : null;

  const parentId = body?.parentId ?? null;
  let projectId = body?.projectId ?? null;
  if (parentId !== null) {
    if (!validId(parentId)) {
      return Response.json({ error: 'Task not found' }, { status: 404 });
    }
    const [parent] = await sql`
      SELECT id, kind, project_id AS "projectId" FROM task_items
      WHERE id = ${parentId} AND user_id = ${userId}
    `;
    if (!parent) return Response.json({ error: 'Task not found' }, { status: 404 });
    if (parent.kind === 'divider') {
      return Response.json({ error: 'A divider cannot have sub-tasks' }, { status: 400 });
    }
    projectId = parent.projectId;
  } else if (projectId !== null) {
    if (!validId(projectId) || !(await fetchOwnedProject(sql, userId, projectId)).length) {
      return Response.json({ error: 'Project not found' }, { status: 404 });
    }
  }

  const hasDueDate = body?.dueDate !== undefined && body?.dueDate !== null && body?.dueDate !== '';
  if (hasDueDate && !isCalendarDate(body.dueDate)) {
    return Response.json({ error: 'dueDate must be a YYYY-MM-DD date' }, { status: 400 });
  }
  let dueDate = hasDueDate ? String(body.dueDate) : null;
  const hasRecurrence =
    body?.recurrence !== undefined && body.recurrence !== null && body.recurrence !== '';
  const rule = !hasRecurrence ? null : parseTaskRecurrence(body.recurrence);
  if (hasRecurrence && !rule) {
    return Response.json(
      { error: 'Use a repeat schedule such as every Monday, every 2nd Tuesday, or every 3 days' },
      { status: 400 },
    );
  }
  if (rule) {
    const start = dueDate ?? body?.today;
    if (!isCalendarDate(start))
      return Response.json(
        { error: 'A repeat schedule requires today or dueDate as YYYY-MM-DD' },
        { status: 400 },
      );
    try {
      dueDate = taskOccurrence(rule.text, start);
    } catch {
      return Response.json({ error: 'Schedule exceeds supported dates' }, { status: 400 });
    }
  }
  const recurrence = rule?.text ?? null;
  let metadata;
  let durationMinutes;
  try {
    durationMinutes = Object.hasOwn(body ?? {}, 'durationMinutes')
      ? normalizeTaskDuration(body.durationMinutes)
      : DEFAULT_DURATION_MINUTES;
    metadata = normalizeTaskMetadata({ ...body, dueDate });
  } catch (error) {
    return Response.json({ error: /** @type {Error} */ (error).message }, { status: 400 });
  }

  // Absent or null means the default; anything else must be a real priority.
  const hasPriority = body?.priority !== undefined && body?.priority !== null;
  if (hasPriority && !isPriority(body.priority)) {
    return Response.json({ error: 'priority must be an integer from 1 to 4' }, { status: 400 });
  }
  const priority = hasPriority ? body.priority : DEFAULT_PRIORITY;

  // The notes this task was suggested from (Meeting Follow-through). Only a
  // document the caller owns can be named.
  const sourceDocumentId = body?.sourceDocumentId ?? null;
  /** @type {any} */
  let sourceDocument = null;
  if (sourceDocumentId !== null) {
    [sourceDocument] = validId(sourceDocumentId)
      ? await sql`SELECT id, title FROM documents WHERE id = ${sourceDocumentId} AND user_id = ${userId}`
      : [];
    if (!sourceDocument) return Response.json({ error: 'Document not found' }, { status: 404 });
  }

  // The commitment this task was made from (Commitments in Tasks). Only the
  // caller's own, and only one task per commitment: the unique index refuses
  // a second made at the same moment.
  const sourceCommitmentId = body?.sourceCommitmentId ?? null;
  /** @type {any} */
  let sourceCommitment = null;
  if (sourceCommitmentId !== null) {
    [sourceCommitment] = validId(sourceCommitmentId)
      ? await sql`
          SELECT c.id, c.status, m.id AS "messageId", m.subject,
                 EXISTS (SELECT FROM task_items t WHERE t.source_commitment_id = c.id) AS taken
          FROM commitments c JOIN messages m ON m.id = c.message_id
          WHERE c.id = ${sourceCommitmentId} AND c.user_id = ${userId}`
      : [];
    if (!sourceCommitment) return Response.json({ error: 'Commitment not found' }, { status: 404 });
    if (sourceCommitment.taken) return commitmentTaken();
    // One finished or dismissed since the list was read would come back as
    // open work.
    if (sourceCommitment.status !== 'open') {
      return Response.json({ error: 'This commitment is no longer open' }, { status: 409 });
    }
  }

  await registerTaskLabels(sql, userId, metadata.labels);
  /** @type {any} */
  let item;
  try {
    [item] = await sql`
    INSERT INTO task_items (user_id, project_id, parent_id, content, description, due_date, priority, recurrence, due_time, time_zone, labels, duration_minutes, source_document_id, source_commitment_id)
    VALUES (${userId}, ${projectId}, ${parentId}, ${content}, ${description}, ${dueDate}, ${priority}, ${recurrence}, ${metadata.dueTime}::time, ${metadata.timeZone}, ${metadata.labels}::text[], ${durationMinutes}, ${sourceDocumentId}, ${sourceCommitmentId})
    RETURNING id, kind, project_id AS "projectId", parent_id AS "parentId", content, description, recurrence,
              to_char(due_time, 'HH24:MI') AS "dueTime", time_zone AS "timeZone", duration_minutes AS "durationMinutes", labels,
              to_char(due_date, 'YYYY-MM-DD') AS "dueDate", priority, position,
              today_position AS "todayPosition", completed_at AS "completedAt",
              created_at AS "createdAt"
  `;
  } catch (error) {
    if (/** @type {any} */ (error)?.constraint_name === 'task_items_source_commitment_idx') {
      return commitmentTaken();
    }
    throw error;
  }
  // Best-effort: a sub-task lands on its parent's search document (the sync
  // walks up to the root), a top-level task gets its own.
  await syncTaskItemToMeili(sql, env, item.id);
  // Named as the detail read names it, so the panel can link to the notes
  // without reading the task again.
  if (sourceDocument) item.sourceDocument = { id: sourceDocument.id, title: sourceDocument.title };
  if (sourceCommitment) {
    const { id, messageId, subject } = sourceCommitment;
    item.sourceCommitment = { id, messageId, subject };
  }
  return Response.json({ item }, { status: 201 });
}

function commitmentTaken() {
  return Response.json({ error: 'This commitment already has a task' }, { status: 409 });
}

/**
 * A divider has nothing to validate but its project. It is not indexed for
 * search: there is nothing in it to find.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 */
async function createDivider(sql, userId, body) {
  if ((body?.parentId ?? null) !== null) {
    return Response.json({ error: 'A divider cannot be a sub-task' }, { status: 400 });
  }
  const projectId = body?.projectId ?? null;
  if (projectId !== null) {
    if (!validId(projectId) || !(await fetchOwnedProject(sql, userId, projectId)).length) {
      return Response.json({ error: 'Project not found' }, { status: 404 });
    }
  }
  if (body.afterId !== undefined) {
    if (!validId(body.afterId))
      return Response.json({ error: 'A valid anchor task is required' }, { status: 400 });
    // createTaskItem already holds the owner lock and transaction.
    const [anchor] = await sql`SELECT id FROM task_items WHERE user_id = ${userId}
        AND id = ${body.afterId} AND project_id IS NOT DISTINCT FROM ${projectId}::uuid
        AND parent_id IS NULL FOR UPDATE`;
    if (!anchor) return Response.json({ error: 'Anchor task not found' }, { status: 404 });
    const { afterId, ...fields } = body;
    const response = await createDivider(sql, userId, fields);
    const { item } = await response.json();
    const [placed] = await sql`
        WITH ordered AS (
          SELECT id, row_number() OVER (ORDER BY position, created_at, id) AS n
          FROM task_items WHERE user_id = ${userId}
            AND project_id IS NOT DISTINCT FROM ${projectId}::uuid AND parent_id IS NULL
            AND id <> ${item.id}
        ), anchor AS (SELECT n FROM ordered WHERE id = ${afterId}),
        slots AS (
          SELECT id, ordered.n + CASE WHEN ordered.n > anchor.n THEN 1 ELSE 0 END AS position
          FROM ordered CROSS JOIN anchor
          UNION ALL SELECT ${item.id}::uuid, n + 1 FROM anchor
        ), updated AS (
          UPDATE task_items t SET position = slots.position, updated_at = now()
          FROM slots WHERE t.id = slots.id AND t.user_id = ${userId}
          RETURNING t.id, t.position
        ) SELECT position FROM updated WHERE id = ${item.id}
      `;
    return Response.json({ item: { ...item, position: placed.position } }, { status: 201 });
  }
  // Optional heading; absent or blank is a plain rule.
  const content = cleanText(body?.content, MAX_DIVIDER_TEXT_LENGTH) ?? '';
  const [item] = await sql`
    INSERT INTO task_items (user_id, project_id, kind, content)
    VALUES (${userId}, ${projectId}, 'divider', ${content})
    RETURNING id, kind, project_id AS "projectId", parent_id AS "parentId", content, description, recurrence,
              to_char(due_time, 'HH24:MI') AS "dueTime", time_zone AS "timeZone", duration_minutes AS "durationMinutes", labels,
              to_char(due_date, 'YYYY-MM-DD') AS "dueDate", priority, position,
              today_position AS "todayPosition", completed_at AS "completedAt",
              created_at AS "createdAt"
  `;
  return Response.json({ item }, { status: 201 });
}

/** @param {import('postgres').Sql} sql @param {string} userId @param {string} id */
function fetchOwnedTaskItem(sql, userId, id) {
  // Keep Postgres microseconds for the concurrency comparison; a JS Date
  // truncates them and would make reopening completed tasks fail spuriously.
  return sql`SELECT id, kind, project_id AS "projectId", parent_id AS "parentId", recurrence,
    to_char(due_date, 'YYYY-MM-DD') AS "dueDate", completed_at::text AS "completedAt",
    to_char(due_time, 'HH24:MI') AS "dueTime", time_zone AS "timeZone", labels,
    todoist_id AS "todoistId"
    FROM task_items WHERE id = ${id} AND user_id = ${userId}`;
}

/**
 * PATCH /task-items — { id, content?, description?, projectId?, parentId?,
 * dueDate?, dueTime?, timeZone?, durationMinutes?, labels?, priority?, completed?, recurrence?, today?, expectedDueDate?,
 * ifDueDate?, ifOpen? }. ifDueDate and ifOpen are preconditions: the change is refused with 409 when the
 * task's due date is no longer ifDueDate, or ifOpen is true and the task is completed. projectId: null moves the task to the
 * Inbox; priority: null resets it to the default (4). List order is not a
 * per-row field: see reorderTaskItems. A divider only ever moves between
 * projects; every other change is refused.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 * @param {any} [env] Meilisearch config for the best-effort search sync.
 */
async function updateTaskItemUnlocked(sql, userId, body, env) {
  const id = validId(body?.id) ? String(body.id) : null;
  if (!id) return Response.json({ error: 'A valid task id is required' }, { status: 400 });
  const [existing] = await fetchOwnedTaskItem(sql, userId, id);
  if (!existing) {
    return Response.json({ error: 'Task not found' }, { status: 404 });
  }

  const hasContent = Object.hasOwn(body, 'content');
  const hasDescription = Object.hasOwn(body, 'description');
  let hasProject = Object.hasOwn(body, 'projectId');
  const hasParent = Object.hasOwn(body, 'parentId');
  const hasDueDate = Object.hasOwn(body, 'dueDate');
  const hasPriority = Object.hasOwn(body, 'priority');
  const hasCompleted = Object.hasOwn(body, 'completed');
  const hasRecurrence = Object.hasOwn(body, 'recurrence');
  const hasTime = Object.hasOwn(body, 'dueTime') || Object.hasOwn(body, 'timeZone');
  const hasLabels = Object.hasOwn(body, 'labels');
  const hasDuration = Object.hasOwn(body, 'durationMinutes');

  // A divider's content is its optional heading, so blank is allowed there
  // (it clears the text); a task always needs a title.
  const isDividerRow = existing.kind === 'divider';
  const content = hasContent
    ? cleanText(body.content, isDividerRow ? MAX_DIVIDER_TEXT_LENGTH : MAX_CONTENT_LENGTH)
    : null;
  if (hasContent && !content && !isDividerRow) {
    return Response.json({ error: 'Task content is required' }, { status: 400 });
  }
  if (
    !hasContent &&
    !hasDescription &&
    !hasProject &&
    !hasParent &&
    !hasDueDate &&
    !hasPriority &&
    !hasCompleted &&
    !hasRecurrence &&
    !hasTime &&
    !hasLabels &&
    !hasDuration
  ) {
    return Response.json({ error: 'At least one change is required' }, { status: 400 });
  }
  if (
    existing.kind === 'divider' &&
    (hasDescription ||
      hasParent ||
      hasDueDate ||
      hasPriority ||
      hasCompleted ||
      hasRecurrence ||
      hasTime ||
      hasLabels ||
      hasDuration)
  ) {
    return Response.json(
      { error: 'A divider can only be moved between projects or given a heading' },
      { status: 400 },
    );
  }

  const description = hasDescription ? cleanText(body.description, MAX_DESCRIPTION_LENGTH) : null;

  let projectId = hasProject ? (body.projectId ?? null) : null;
  if (hasProject && projectId !== null) {
    if (!validId(projectId) || !(await fetchOwnedProject(sql, userId, projectId)).length) {
      return Response.json({ error: 'Project not found' }, { status: 404 });
    }
  }

  const parentId = hasParent ? (body.parentId ?? null) : null;
  let targetParent;
  if (hasParent && parentId !== null) {
    if (parentId === id) {
      return Response.json({ error: 'A task cannot be its own parent' }, { status: 400 });
    }
    if (validId(parentId)) [targetParent] = await fetchOwnedTaskItem(sql, userId, parentId);
    if (!targetParent) return Response.json({ error: 'Task not found' }, { status: 404 });
    if (targetParent.kind === 'divider') {
      return Response.json({ error: 'A divider cannot have sub-tasks' }, { status: 400 });
    }
    if (await isAncestorOf(sql, { table: 'task_items', userId, id, candidateParentId: parentId })) {
      return Response.json({ error: 'A task cannot become its own descendant' }, { status: 400 });
    }
  }

  const effectiveParent = hasParent ? parentId : existing.parentId;
  if (effectiveParent && (hasParent || hasProject)) {
    const parent = targetParent ?? (await fetchOwnedTaskItem(sql, userId, effectiveParent))[0];
    if (!parent) return Response.json({ error: 'Task not found' }, { status: 404 });
    // A child belongs to its parent's project. Detach it explicitly before
    // moving it independently; reparenting always inherits the new project.
    if (!hasParent && projectId !== parent.projectId) {
      return Response.json(
        { error: 'Move the parent task or detach this sub-task first' },
        { status: 400 },
      );
    }
    projectId = parent.projectId;
    hasProject = true;
  }

  // A malformed date must be refused, not quietly turned into null: that wrote
  // an empty due_date over whatever the task already had. An explicit null (or
  // '') still means "clear the date", which is a real request.
  const clearsDueDate = hasDueDate && (body.dueDate === null || body.dueDate === '');
  if (hasDueDate && !clearsDueDate && !isCalendarDate(body.dueDate)) {
    return Response.json({ error: 'dueDate must be a YYYY-MM-DD date' }, { status: 400 });
  }
  let dueDate = !hasDueDate || clearsDueDate ? null : String(body.dueDate);
  let recurrence = hasRecurrence
    ? body.recurrence === ''
      ? null
      : body.recurrence
    : (existing.recurrence ?? null);
  if (recurrence !== null) {
    const rule = parseTaskRecurrence(recurrence);
    if (!rule)
      return Response.json(
        { error: 'Use a repeat schedule such as every Monday, every 2nd Tuesday, or every 3 days' },
        { status: 400 },
      );
    recurrence = rule.text;
  }
  if (hasCompleted && typeof body.completed !== 'boolean') {
    return Response.json({ error: 'completed must be a boolean' }, { status: 400 });
  }
  // Clearing the date also stops repetition. Removing only repetition keeps the date.
  if (clearsDueDate) {
    if (hasRecurrence && recurrence)
      return Response.json({ error: 'A repeat schedule requires a due date' }, { status: 400 });
    recurrence = null;
  }
  const advances = body.completed === true && recurrence !== null && !existing.completedAt;
  if (advances && (hasRecurrence || hasDueDate)) {
    return Response.json(
      { error: 'Save schedule changes before completing the task' },
      { status: 400 },
    );
  }
  if (advances && (!isCalendarDate(body.today) || !isCalendarDate(body.expectedDueDate))) {
    return Response.json(
      { error: 'Completing a recurring task requires today and expectedDueDate as YYYY-MM-DD' },
      { status: 400 },
    );
  }
  if (
    body.completed === true &&
    Object.hasOwn(body, 'expectedDueDate') &&
    (recurrence === null || body.expectedDueDate !== existing.dueDate)
  ) {
    return Response.json(
      { error: 'This occurrence has already changed. Reload the tasks.' },
      { status: 409 },
    );
  }
  // Preconditions for a caller that chose this task from a read of its own
  // (an automation moving overdue tasks): `ifDueDate` is the due date it
  // saw, `ifOpen` that the task was not completed. The person may have
  // changed the task since, and their newer edit wins. The UPDATE below
  // refuses a change made after this handler's own read.
  if (
    (Object.hasOwn(body, 'ifDueDate') && (body.ifDueDate ?? null) !== (existing.dueDate ?? null)) ||
    (body.ifOpen === true && existing.completedAt)
  ) {
    return Response.json(
      { error: 'The task changed. Reload the tasks and try again.' },
      { status: 409 },
    );
  }
  const setsSchedule = hasRecurrence && recurrence !== null;
  try {
    if (setsSchedule) {
      const start = dueDate ?? existing.dueDate ?? body.today;
      if (!isCalendarDate(start))
        return Response.json(
          { error: 'A repeat schedule requires today or dueDate as YYYY-MM-DD' },
          { status: 400 },
        );
      dueDate = taskOccurrence(recurrence, start);
    }
    if (advances) dueDate = taskOccurrence(recurrence, existing.dueDate, body.today);
  } catch {
    return Response.json({ error: 'Schedule exceeds supported dates' }, { status: 400 });
  }
  // A task mirrored from Todoist is completed or reopened there as well
  // (todoistPush.js). Recorded on the row with the change itself and sent
  // once it has committed, so a failed send is found again by the next sync.
  const completes = advances || (body.completed === true && !existing.completedAt);
  const reopens = body.completed === false && Boolean(existing.completedAt);
  const todoistAction = !existing.todoistId
    ? null
    : completes
      ? 'close'
      : reopens
        ? 'reopen'
        : null;
  const changesDate = hasDueDate || setsSchedule || advances;
  const changesRecurrence = hasRecurrence || clearsDueDate;
  const guardsSchedule = changesDate || changesRecurrence || hasCompleted || hasTime;
  let metadata;
  let durationMinutes;
  try {
    durationMinutes = normalizeTaskDuration(body.durationMinutes);
    metadata = normalizeTaskMetadata({
      dueDate: changesDate ? dueDate : existing.dueDate,
      dueTime: clearsDueDate
        ? null
        : Object.hasOwn(body, 'dueTime')
          ? body.dueTime
          : existing.dueTime,
      timeZone: Object.hasOwn(body, 'timeZone') ? body.timeZone : existing.timeZone,
      labels: hasLabels ? body.labels : (existing.labels ?? []),
    });
  } catch (error) {
    return Response.json({ error: /** @type {Error} */ (error).message }, { status: 400 });
  }
  const changesTime = hasTime || clearsDueDate;

  // Same bargain as dueDate: a bad value is refused, never coerced. null is
  // the one non-integer accepted, and it means "back to the default".
  const clearsPriority = hasPriority && body.priority === null;
  if (hasPriority && !clearsPriority && !isPriority(body.priority)) {
    return Response.json({ error: 'priority must be an integer from 1 to 4' }, { status: 400 });
  }
  const priority = !hasPriority || clearsPriority ? DEFAULT_PRIORITY : body.priority;

  if (hasLabels) await registerTaskLabels(sql, userId, metadata.labels);
  const [item] = await sql`
    UPDATE task_items t SET
      content      = CASE WHEN ${hasContent}::boolean THEN ${content ?? ''} ELSE t.content END,
      description  = CASE WHEN ${hasDescription}::boolean THEN ${description} ELSE t.description END,
      project_id   = CASE WHEN ${hasProject}::boolean THEN ${projectId}::uuid ELSE t.project_id END,
      parent_id    = CASE WHEN ${hasParent}::boolean THEN ${parentId}::uuid ELSE t.parent_id END,
      due_date     = CASE WHEN ${changesDate}::boolean THEN ${dueDate}::date ELSE t.due_date END,
      -- A Today rank belongs to the day it was arranged on: a task moved to
      -- another date joins that day unranked, after its arranged rows,
      -- rather than displacing them with a rank from elsewhere.
      today_position = CASE WHEN ${changesDate}::boolean THEN NULL ELSE t.today_position END,
      priority     = CASE WHEN ${hasPriority}::boolean THEN ${priority}::smallint ELSE t.priority END,
      due_time = CASE WHEN ${changesTime}::boolean THEN ${metadata.dueTime}::time ELSE t.due_time END,
      time_zone = CASE WHEN ${changesTime}::boolean THEN ${metadata.timeZone} ELSE t.time_zone END,
      duration_minutes = CASE WHEN ${hasDuration}::boolean THEN ${durationMinutes}::integer ELSE t.duration_minutes END,
      labels = CASE WHEN ${hasLabels}::boolean THEN ${metadata.labels}::text[] ELSE t.labels END,
      recurrence = CASE WHEN ${changesRecurrence}::boolean THEN ${recurrence} ELSE t.recurrence END,
      last_occurrence_completed_at = CASE WHEN ${advances}::boolean THEN clock_timestamp() ELSE t.last_occurrence_completed_at END,
      completed_at = CASE
        WHEN ${advances}::boolean THEN NULL
        WHEN ${hasCompleted}::boolean THEN (CASE WHEN ${Boolean(body.completed)}::boolean THEN now() ELSE NULL END)
        ELSE t.completed_at
      END,
      todoist_pending = CASE WHEN ${todoistAction !== null}::boolean THEN ${todoistAction} ELSE t.todoist_pending END,
      updated_at   = now()
    WHERE t.id = ${id} AND t.user_id = ${userId}
      -- Plan Tomorrow must never replace a time or move a changed task.
      ${
        body.ifUnscheduled === true
          ? sql`AND t.completed_at IS NULL AND t.due_time IS NULL
          AND t.recurrence IS NULL AND NOT ${isBlockedSql(sql)}`
          : sql``
      }
      AND (NOT ${guardsSchedule}::boolean OR (
        t.due_date IS NOT DISTINCT FROM ${existing.dueDate ?? null}::date
        AND t.due_time IS NOT DISTINCT FROM ${existing.dueTime ?? null}::time
        AND t.time_zone IS NOT DISTINCT FROM ${existing.timeZone ?? null}
        AND t.recurrence IS NOT DISTINCT FROM ${existing.recurrence ?? null}
        AND t.completed_at IS NOT DISTINCT FROM ${existing.completedAt ?? null}::timestamptz))
    RETURNING t.id, t.kind, t.project_id AS "projectId", t.parent_id AS "parentId", t.content,
              t.description, t.recurrence, to_char(t.due_time, 'HH24:MI') AS "dueTime",
           t.duration_minutes AS "durationMinutes", t.time_zone AS "timeZone", t.labels, to_char(t.due_date, 'YYYY-MM-DD') AS "dueDate", t.priority,
              t.position, t.today_position AS "todayPosition", t.completed_at AS "completedAt",
              t.created_at AS "createdAt"
  `;
  if (!item)
    return Response.json(
      { error: 'The task changed. Reload the tasks and try again.' },
      { status: 409 },
    );
  // A divider has no search document to keep current.
  if (existing.kind === 'divider') return Response.json({ item });
  if (hasProject) {
    await sql`
      WITH RECURSIVE descendants AS (
        SELECT id FROM task_items WHERE parent_id = ${id} AND user_id = ${userId}
        UNION
        SELECT child.id FROM task_items child JOIN descendants d ON child.parent_id = d.id
        WHERE child.user_id = ${userId}
      )
      UPDATE task_items SET project_id = ${projectId}, updated_at = now()
      WHERE id IN (SELECT id FROM descendants) AND user_id = ${userId}
    `;
  }
  let changedIds;
  /** @type {string[]} */
  const cascadedTodoistIds = [];
  /** @type {string[]} */
  const cascadedMeiliIds = [];
  if (body.cascade === true && hasCompleted && !advances) {
    changedIds = [];
    if (body.completed === true) {
      if (!existing.completedAt) changedIds.push(item.id);
      const cascaded = await sql`
        WITH RECURSIVE descendants AS (
          SELECT id, completed_at FROM task_items WHERE parent_id = ${id} AND user_id = ${userId} AND kind = 'task'
          UNION
          SELECT child.id, child.completed_at FROM task_items child JOIN descendants d ON child.parent_id = d.id
          WHERE child.user_id = ${userId} AND child.kind = 'task'
        )
        UPDATE task_items
        SET completed_at = now(),
            search_indexed_at = NULL,
            todoist_pending = CASE WHEN todoist_id IS NOT NULL THEN 'close' ELSE todoist_pending END,
            updated_at = now()
        WHERE id IN (SELECT id FROM descendants WHERE completed_at IS NULL) AND user_id = ${userId}
        RETURNING id, (todoist_id IS NOT NULL) AS "hasTodoist"
      `;
      for (const row of cascaded) {
        changedIds.push(row.id);
        if (row.hasTodoist) cascadedTodoistIds.push(row.id);
      }
    } else {
      if (existing.completedAt) changedIds.push(item.id);
      if (item.parentId) {
        const reopened = await sql`
          WITH RECURSIVE ancestors AS (
            SELECT id, parent_id, completed_at FROM task_items WHERE id = ${item.parentId} AND user_id = ${userId} AND kind = 'task'
            UNION
            SELECT parent.id, parent.parent_id, parent.completed_at FROM task_items parent JOIN ancestors a ON parent.id = a.parent_id
            WHERE parent.user_id = ${userId} AND parent.kind = 'task'
          )
          UPDATE task_items
          SET completed_at = NULL,
              search_indexed_at = NULL,
              todoist_pending = CASE WHEN todoist_id IS NOT NULL THEN 'reopen' ELSE todoist_pending END,
              updated_at = now()
          WHERE id IN (SELECT id FROM ancestors WHERE completed_at IS NOT NULL) AND user_id = ${userId}
          RETURNING id, parent_id AS "parentId", (todoist_id IS NOT NULL) AS "hasTodoist"
        `;
        for (const row of reopened) {
          changedIds.push(row.id);
          if (row.hasTodoist) cascadedTodoistIds.push(row.id);
          if (!row.parentId && row.id !== item.id) cascadedMeiliIds.push(row.id);
        }
      }
    }
  }
  // Best-effort search sync. Reparenting moves the row between search
  // documents (only top-level tasks are indexed, carrying their sub-task
  // titles): a demoted task loses its own document, and an old parent must
  // re-push without the departed sub-task. The API allows reparenting even
  // though the UI never sends it today.
  if (hasParent && item.parentId !== existing.parentId) {
    if (existing.parentId === null) await removeTaskItemFromMeili(env, item.id);
    else await syncTaskItemToMeili(sql, env, existing.parentId);
  }
  // The request's deferred queue runs after this transaction has committed,
  // on a connection of its own. Without one (a caller outside a request) the
  // change waits for the next sync.
  if (todoistAction && env?.deferSearchSync) {
    env.deferSearchSync(
      (/** @type {import('postgres').Sql} */ freshSql) =>
        pushTaskCompletion(freshSql, env, userId, item.id),
      `todoist-push:${item.id}`,
    );
  }
  if (cascadedTodoistIds.length && env?.deferSearchSync) {
    for (const cascadedId of cascadedTodoistIds) {
      env.deferSearchSync(
        (/** @type {import('postgres').Sql} */ freshSql) =>
          pushTaskCompletion(freshSql, env, userId, cascadedId),
        `todoist-push:${cascadedId}`,
      );
    }
  }
  await syncTaskItemToMeili(sql, env, item.id);
  for (const meiliId of cascadedMeiliIds) {
    await syncTaskItemToMeili(sql, env, meiliId);
  }
  return Response.json(changedIds ? { item, changedIds } : { item });
}

/**
 * POST /task-items/batch-complete — { ids, completed }: atomically sets or
 * clears completed_at on the exact list of owned tasks (used for one-click
 * Undo of cascaded completion or ancestor reopening).
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 * @param {any} [env]
 */
export async function batchCompleteTaskItems(sql, userId, body, env) {
  const ids = Array.isArray(body?.ids) ? body.ids : null;
  if (!ids?.length || ids.length > MAX_REORDER_IDS || !ids.every(validId)) {
    return Response.json(
      { error: `ids must be a list of 1 to ${MAX_REORDER_IDS} task ids` },
      { status: 400 },
    );
  }
  if (new Set(ids).size !== ids.length) {
    return Response.json({ error: 'ids must not repeat' }, { status: 400 });
  }
  if (typeof body?.completed !== 'boolean') {
    return Response.json({ error: 'completed must be a boolean' }, { status: 400 });
  }
  const completed = body.completed;
  const todoistAction = completed ? 'close' : 'reopen';
  const rows = await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${userId}, 1))`;
    return tx`
      UPDATE task_items t
      SET completed_at = CASE WHEN ${completed}::boolean THEN now() ELSE NULL END,
          search_indexed_at = NULL,
          todoist_pending = CASE WHEN t.todoist_id IS NOT NULL THEN ${todoistAction} ELSE t.todoist_pending END,
          updated_at = now()
      WHERE t.user_id = ${userId} AND t.kind = 'task' AND t.id = ANY(${ids}::uuid[])
      RETURNING t.id, t.completed_at AS "completedAt", t.parent_id AS "parentId",
                (t.todoist_id IS NOT NULL) AS "hasTodoist"
    `;
  });
  if (env) {
    const meiliIds = new Set();
    for (const row of rows) {
      if (row.hasTodoist && env.deferSearchSync) {
        env.deferSearchSync(
          (/** @type {import('postgres').Sql} */ freshSql) =>
            pushTaskCompletion(freshSql, env, userId, row.id),
          `todoist-push:${row.id}`,
        );
      }
      meiliIds.add(row.parentId ?? row.id);
    }
    for (const meiliId of meiliIds) {
      await syncTaskItemToMeili(sql, env, meiliId);
    }
  }
  const items = rows.map(({ id, completedAt }) => ({ id, completedAt }));
  return Response.json({ items });
}

const MAX_REORDER_IDS = 500;
// How far apart two rows that shared a position are pushed. Positions are
// epoch seconds (migration 0062) or small integers from an earlier renumber,
// so a thousandth never crosses a neighbour outside the reordered set.
const POSITION_TIE_STEP = 0.001;

/**
 * The position values a set of rows will carry after being re-arranged: the
 * values they hold now, sorted, with any ties pushed apart so every row gets
 * a value of its own. Shared values arise from the earlier renumbering of
 * each list 1..n; without this, two Today rows from different projects at
 * "3" could never swap.
 *
 * @param {{position: number}[]} rows in their current order
 */
function dealtPositions(rows) {
  const slots = rows.map((row) => Number(row.position)).sort((a, b) => a - b);
  for (let i = 1; i < slots.length; i += 1) {
    if (slots[i] <= slots[i - 1]) slots[i] = slots[i - 1] + POSITION_TIE_STEP;
  }
  return slots;
}

/**
 * POST /task-items/reorder — { ids, view? }: rows in their new order, as
 * Cookie-Web's drag and drop leaves them.
 *
 * For a project or Inbox list (no view) the rows keep the set of position
 * values they already had between them (see dealtPositions), dealt back out
 * in the requested order.
 *
 * With view: 'today' the rows are one day of the Today list, which spans
 * every project. Today has an order of its own — today_position (migration
 * 0063), numbered 1..n here and read only by Today's ORDER BY — so a day
 * re-arranged there never moves a task among its siblings in its own
 * project, which any rewrite of `position` for a cross-project set would.
 *
 * Ids the caller does not own are simply absent from the read (or left out
 * by the join), so a stray id cannot move somebody else's task; the response
 * says which rows changed.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 */
export async function reorderTaskItems(sql, userId, body) {
  const ids = Array.isArray(body?.ids) ? body.ids : null;
  if (!ids?.length || ids.length > MAX_REORDER_IDS || !ids.every(validId)) {
    return Response.json(
      { error: `ids must be a list of 1 to ${MAX_REORDER_IDS} task ids` },
      { status: 400 },
    );
  }
  if (new Set(ids).size !== ids.length) {
    return Response.json({ error: 'ids must not repeat' }, { status: 400 });
  }
  const view = body?.view ?? null;
  if (view !== null && view !== 'today') {
    return Response.json({ error: 'view must be "today" or absent' }, { status: 400 });
  }

  if (view === 'today' && body.paged === true) {
    // Keep the slots of this page; numbering a subset from one would collide
    // with earlier pages. Previously unordered rows follow the owner's
    // existing Today positions, leaving other pages untouched.
    const owned = await sql`
      SELECT id, COALESCE(today_position,
        (SELECT COALESCE(max(today_position), 0) FROM task_items WHERE user_id = ${userId})
        + row_number() OVER (ORDER BY today_position NULLS LAST, position, created_at, id)) AS position
      FROM task_items WHERE user_id = ${userId} AND id = ANY(${ids}::uuid[])
    `;
    const current = new Map(owned.map((row) => [String(row.id), row]));
    const ordered = ids.filter((id) => current.has(id));
    if (!ordered.length) return Response.json({ items: [] });
    const slots = dealtPositions(ordered.map((id) => current.get(id)));
    const items = await sql`
      UPDATE task_items t SET today_position = placed.position, updated_at = now()
      FROM unnest(${ordered}::uuid[], ${slots}::float8[]) AS placed(id, position)
      WHERE t.id = placed.id AND t.user_id = ${userId}
      RETURNING t.id, t.today_position AS "todayPosition"
    `;
    return Response.json({ items });
  }

  if (view === 'today') {
    const items = await sql`
      UPDATE task_items t
      SET today_position = ord.n, updated_at = now()
      FROM unnest(${ids}::uuid[]) WITH ORDINALITY AS ord(id, n)
      WHERE t.id = ord.id AND t.user_id = ${userId}
      RETURNING t.id, t.today_position AS "todayPosition"
    `;
    return Response.json({ items });
  }

  const owned = await sql`
    SELECT id, position FROM task_items
    WHERE user_id = ${userId} AND id = ANY(${ids}::uuid[])
  `;
  const current = new Map(owned.map((row) => [String(row.id), row]));
  const ordered = ids.filter((id) => current.has(id));
  if (!ordered.length) return Response.json({ items: [] });

  const slots = dealtPositions(ordered.map((id) => current.get(id)));
  const items = await sql`
    UPDATE task_items t
    SET position = placed.position, updated_at = now()
    FROM unnest(${ordered}::uuid[], ${slots}::float8[]) AS placed(id, position)
    WHERE t.id = placed.id AND t.user_id = ${userId}
    RETURNING t.id, t.position
  `;
  return Response.json({ items });
}

/**
 * DELETE /task-items — { id }. Sub-tasks go with it via ON DELETE CASCADE.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 * @param {any} [env] Meilisearch config for the best-effort search sync.
 * @param {{report?: (operation: string, error: unknown, extra: Record<string, unknown>) => void}} [deps]
 *   Where a failed attachment-object delete is reported.
 */
export async function deleteTaskItem(sql, userId, body, env, deps = {}) {
  const id = validId(body?.id) ? String(body.id) : null;
  if (!id) return Response.json({ error: 'A valid task id is required' }, { status: 400 });

  // The task's thread (and its sub-tasks' threads) cascade with it, after a
  // copy goes to the Recycle Bin. Attachment objects are removed once nothing
  // refers to them (taskComments.js), so not while the bin does.
  // The key snapshot and the delete share the owner's task lock, so a
  // comment landing meanwhile is either in the snapshot or refused.
  const { attachmentKeys, deleted } = await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${userId}, 1))`;
    const keys = await attachmentKeysOf(/** @type {any} */ (tx), userId);
    const subtree = await tx`
      WITH RECURSIVE subtree AS (
        SELECT t.* FROM task_items t WHERE t.id = ${id} AND t.user_id = ${userId}
        UNION ALL
        SELECT c.* FROM task_items c JOIN subtree s ON c.parent_id = s.id WHERE c.user_id = ${userId}
      )
      SELECT s.id, s.kind, s.parent_id AS "parentId", to_jsonb(s) AS row,
             (SELECT p.name FROM task_projects p WHERE p.id = s.project_id) AS "projectName"
      FROM subtree s ORDER BY (s.id = ${id}) DESC, s.position NULLS LAST, s.created_at
    `;
    const [root, ...subtasks] = subtree;
    if (!root) return { attachmentKeys: keys, deleted: [] };
    if (root.kind !== 'divider') {
      await archiveTasks(
        tx,
        userId,
        subtree.map((item) => String(item.id)),
        {
          type: 'task',
          originalId: id,
          title: String(root.row.content).trim() || 'Untitled task',
          subtitle: root.projectName ?? 'Inbox',
          payload: { task: root.row, subtasks: subtasks.map((item) => item.row) },
        },
      );
    }
    const rows = await tx`
      DELETE FROM task_items WHERE id = ${id} AND user_id = ${userId}
      RETURNING id, kind, parent_id AS "parentId"
    `;
    return { attachmentKeys: keys, deleted: rows };
  });
  if (!deleted.length) return Response.json({ error: 'Task not found' }, { status: 404 });
  await deleteVanishedAttachments(sql, env ?? {}, userId, attachmentKeys, deps);
  // A divider was never indexed, so there is nothing to take out.
  if (deleted[0].kind === 'divider') return Response.json({ ok: true });
  // A top-level task takes its search document (sub-task titles and all) with
  // it; a deleted sub-task means its parent's document re-pushes without it.
  if (deleted[0].parentId === null) await removeTaskItemFromMeili(env, id);
  else await syncTaskItemToMeili(sql, env, deleted[0].parentId);
  return Response.json({ ok: true });
}

// Structural reads and writes share a per-owner lock, so a concurrent child
// insert cannot observe the old project halfway through moving its parent.
/** @param {import('postgres').Sql} sql @param {string} userId @param {any} body @param {any} [env] */
export async function createTaskItem(sql, userId, body, env) {
  return sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${userId}, 1))`;
    return createTaskItemUnlocked(/** @type {any} */ (tx), userId, body, env);
  });
}

/** @param {import('postgres').Sql} sql @param {string} userId @param {any} body @param {any} [env] */
export async function updateTaskItem(sql, userId, body, env) {
  return sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${userId}, 1))`;
    return updateTaskItemUnlocked(/** @type {any} */ (tx), userId, body, env);
  });
}

/** Save the generated parent and children together, then index the committed tree.
 * draft.dueDate, when set, dates the parent; the children carry no date.
 * @param {import('postgres').Sql} sql @param {string} userId @param {any} draft @param {any} env
 */
export async function createTaskTree(sql, userId, draft, env) {
  const result = await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${userId}, 1))`;
    const create = async (body) => {
      const response = await createTaskItemUnlocked(/** @type {any} */ (tx), userId, body);
      if (!response.ok) throw new Error('Could not save generated task');
      return (await response.json()).item;
    };
    const item = await create({
      content: draft.content,
      description: draft.description,
      dueDate: draft.dueDate ?? null,
    });
    const subtasks = [];
    for (const child of draft.subtasks) {
      subtasks.push(
        await create({ content: child.content, description: child.description, parentId: item.id }),
      );
    }
    return { item, subtasks };
  });
  await syncTaskItemToMeili(sql, env, result.item.id);
  return Response.json(result, { status: 201 });
}
