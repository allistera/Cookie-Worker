import { validId } from '../../../../shared/pagination.js';

// Task Dependencies (migration 0133): a task can wait on other tasks. A task
// is blocked while any task it waits on is still open; the link outlives the
// blocker's completion, so reopening the blocker blocks the task again.

// A task waiting on more than this is a plan, not a task.
const MAX_BLOCKERS = 20;
const MAX_CANDIDATES = 20;
// Chains longer than this are refused, which also bounds the loop check.
const MAX_CHAIN = 50;

/**
 * Two columns for a listed row `t`: `blockedBy`, the open tasks it waits on
 * as `[{ id, content }]`, oldest link first and empty when it is free to
 * start; and `isBlocking`, whether an open task waits on it.
 *
 * @param {import('postgres').Sql} sql
 */
export function blockedByColumn(sql) {
  return sql`COALESCE((
    SELECT json_agg(json_build_object('id', b.id, 'content', b.content) ORDER BY d.created_at, b.id)
    FROM task_dependencies d JOIN task_items b ON b.id = d.blocker_id
    WHERE d.task_id = t.id AND b.completed_at IS NULL), '[]'::json) AS "blockedBy",
    ${isBlockingSql(sql)} AS "isBlocking"`;
}

/** Whether the row `t` is waiting on an open task. @param {import('postgres').Sql} sql */
export function isBlockedSql(sql) {
  return sql`EXISTS (SELECT 1 FROM task_dependencies d JOIN task_items b ON b.id = d.blocker_id
    WHERE d.task_id = t.id AND b.completed_at IS NULL)`;
}

/** Whether an open task is waiting on the row `t`. @param {import('postgres').Sql} sql */
export function isBlockingSql(sql) {
  return sql`(t.completed_at IS NULL AND EXISTS (
    SELECT 1 FROM task_dependencies d JOIN task_items w ON w.id = d.task_id
    WHERE d.blocker_id = t.id AND w.completed_at IS NULL))`;
}

const invalid = (/** @type {string} */ error, status = 400) => Response.json({ error }, { status });

/**
 * GET /task-dependencies?task=<id> — what the task waits on and what waits on
 * it, completed ones included (the panel shows those struck through).
 * GET /task-dependencies?task=<id>&search=<text> — open tasks that could be
 * added as a blocker, best matches first.
 *
 * @param {import('postgres').Sql} sql @param {string} userId @param {URL} url
 */
export async function getTaskDependencies(sql, userId, url) {
  const task = url.searchParams.get('task');
  if (!validId(task)) return invalid('Invalid task id');
  const search = url.searchParams.get('search');
  if (search !== null) return searchBlockers(sql, userId, String(task), search);
  const [[item], blockedBy, blocking] = await Promise.all([
    sql`SELECT id FROM task_items WHERE user_id = ${userId} AND id = ${task} AND kind = 'task'`,
    sql`SELECT b.id, b.content, b.project_id AS "projectId", b.completed_at AS "completedAt"
      FROM task_dependencies d JOIN task_items b ON b.id = d.blocker_id
      WHERE d.user_id = ${userId} AND d.task_id = ${task}
      ORDER BY d.created_at, b.id`,
    sql`SELECT w.id, w.content, w.project_id AS "projectId", w.completed_at AS "completedAt"
      FROM task_dependencies d JOIN task_items w ON w.id = d.task_id
      WHERE d.user_id = ${userId} AND d.blocker_id = ${task}
      ORDER BY d.created_at, w.id`,
  ]);
  if (!item) return invalid('Task not found', 404);
  return Response.json({ blockedBy, blocking });
}

/** @param {import('postgres').Sql} sql @param {string} userId @param {string} task @param {string} search */
async function searchBlockers(sql, userId, task, search) {
  const text = search.trim().slice(0, 100);
  // The words are matched as typed: % and _ are not wildcards here.
  const pattern = `%${text.replace(/[\\%_]/g, '\\$&')}%`;
  const tasks = await sql`
    WITH RECURSIVE above(id, parent_id, depth) AS (
      SELECT id, parent_id, 0 FROM task_items WHERE user_id = ${userId} AND id = ${task}
      UNION ALL
      SELECT p.id, p.parent_id, above.depth + 1 FROM task_items p JOIN above ON p.id = above.parent_id
        WHERE p.user_id = ${userId} AND above.depth < ${MAX_CHAIN}
    ), below(id, depth) AS (
      SELECT ${task}::uuid, 0
      UNION ALL
      SELECT c.id, below.depth + 1 FROM task_items c JOIN below ON c.parent_id = below.id
        WHERE c.user_id = ${userId} AND below.depth < ${MAX_CHAIN}
    )
    SELECT t.id, t.content, t.project_id AS "projectId"
    FROM task_items t
    WHERE t.user_id = ${userId} AND t.kind = 'task' AND t.completed_at IS NULL
      AND t.id <> ${task}
      -- Not a task above or below it, however far (a link to either is
      -- refused), nor a sub-task of a finished task, which no list shows.
      AND t.id NOT IN (SELECT id FROM above UNION ALL SELECT id FROM below)
      AND NOT EXISTS (SELECT 1 FROM task_items p
                      WHERE p.id = t.parent_id AND p.completed_at IS NOT NULL)
      AND t.content ILIKE ${pattern}
      AND NOT EXISTS (SELECT 1 FROM task_dependencies d
                      WHERE d.task_id = ${task} AND d.blocker_id = t.id)
    ORDER BY (lower(t.content) = lower(${text})) DESC,
             (t.content ILIKE ${`${pattern.slice(1)}`}) DESC,
             t.created_at DESC, t.id
    LIMIT ${MAX_CANDIDATES}`;
  return Response.json({ tasks });
}

/** @param {any} body */
function pair(body) {
  const taskId = body?.taskId;
  const blockerId = body?.blockerId;
  return validId(taskId) && validId(blockerId) ? { taskId, blockerId } : null;
}

/**
 * POST /task-dependencies — { taskId, blockerId }: taskId now waits on
 * blockerId. Refused when it would make a task wait on itself, on its own
 * parent or sub-task, on a task already done, or (through other links) on a
 * task that is waiting on it.
 *
 * @param {import('postgres').Sql} sql @param {string} userId @param {any} body
 */
export async function addTaskDependency(sql, userId, body) {
  const ids = pair(body);
  if (!ids) return invalid('taskId and blockerId must be task ids');
  const { taskId, blockerId } = ids;
  if (taskId === blockerId) return invalid('A task cannot be blocked by itself');
  return sql.begin(async (tx) => {
    // The owner's structural lock (taskItems.js): two links made at once
    // could each pass the loop check and together close a loop.
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${userId}, 1))`;
    const rows = await tx`
      SELECT id, parent_id AS "parentId", completed_at AS "completedAt"
      FROM task_items
      WHERE user_id = ${userId} AND kind = 'task' AND id IN (${taskId}, ${blockerId})`;
    const task = rows.find((row) => row.id === taskId);
    const blocker = rows.find((row) => row.id === blockerId);
    if (!task || !blocker) return invalid('Task not found', 404);
    if (blocker.completedAt) return invalid('That task is already completed');
    const [family] = await tx`
      WITH RECURSIVE up(id, parent_id, depth) AS (
        SELECT id, parent_id, 0 FROM task_items
          WHERE user_id = ${userId} AND id IN (${taskId}, ${blockerId})
        UNION ALL
        SELECT p.id, p.parent_id, up.depth + 1 FROM task_items p JOIN up ON p.id = up.parent_id
          WHERE p.user_id = ${userId} AND up.depth < ${MAX_CHAIN}
      )
      SELECT EXISTS (SELECT 1 FROM up WHERE depth > 0 AND id IN (${taskId}, ${blockerId})) AS related`;
    if (family.related) return invalid('A task cannot be blocked by its own parent or sub-task');
    const [existing] = await tx`
      SELECT 1 FROM task_dependencies WHERE task_id = ${taskId} AND blocker_id = ${blockerId}`;
    if (existing) return Response.json({ ok: true });
    // Everything the blocker waits on, however far back. If the task is
    // among it, the new link would leave each waiting on the other.
    const [chain] = await tx`
      WITH RECURSIVE waits(id, depth) AS (
        SELECT ${blockerId}::uuid, 0
        UNION
        SELECT d.blocker_id, waits.depth + 1 FROM task_dependencies d JOIN waits ON d.task_id = waits.id
          WHERE d.user_id = ${userId} AND waits.depth < ${MAX_CHAIN}
      )
      SELECT bool_or(id = ${taskId}::uuid) AS loops, max(depth)::int AS depth FROM waits`;
    if (chain.loops) {
      return invalid('That task is already waiting on this one, so neither could start', 409);
    }
    if (chain.depth >= MAX_CHAIN) return invalid('That chain of blocked tasks is too long');
    const [count] = await tx`
      SELECT count(*)::int AS total FROM task_dependencies WHERE task_id = ${taskId}`;
    if (count.total >= MAX_BLOCKERS) {
      return invalid(`A task can be blocked by at most ${MAX_BLOCKERS} tasks`);
    }
    await tx`INSERT INTO task_dependencies (user_id, task_id, blocker_id)
      VALUES (${userId}, ${taskId}, ${blockerId})`;
    return Response.json({ ok: true }, { status: 201 });
  });
}

/**
 * DELETE /task-dependencies — { taskId, blockerId }. Removing a link that is
 * not there succeeds: the caller wanted it gone.
 *
 * @param {import('postgres').Sql} sql @param {string} userId @param {any} body
 */
export async function removeTaskDependency(sql, userId, body) {
  const ids = pair(body);
  if (!ids) return invalid('taskId and blockerId must be task ids');
  await sql`DELETE FROM task_dependencies
    WHERE user_id = ${userId} AND task_id = ${ids.taskId} AND blocker_id = ${ids.blockerId}`;
  return Response.json({ ok: true });
}
