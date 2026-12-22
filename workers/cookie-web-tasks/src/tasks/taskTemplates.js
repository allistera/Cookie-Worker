import { validId } from '../../../../shared/pagination.js';
import { isCalendarDate } from '../../../../shared/text.js';
import { registerTaskLabels } from './taskItems.js';
import { syncTaskItemToMeili } from './taskItemMeiliSync.js';
import { normalizeTaskDuration, normalizeTaskLabels } from './taskMetadata.js';

const MAX_STEPS = 50;
const MAX_DEPTH = 4;
const missing = () => json({ error: 'Template not found.' }, 404);
const changed = () => json({ error: 'This template changed. Reopen it before trying again.' }, 409);
const invalid = (error) => json({ error }, 400);
const validRevision = (value) => Number.isInteger(value) && value > 0 && value <= 2147483647;

function json(data, status = 200) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'private, no-store' } });
}

// Steps are stored in reading order. A nonzero depth names the closest
// preceding row one level up. No project, task or parent IDs are persisted.
function outline(steps) {
  if (!Array.isArray(steps) || !steps.length || steps.length > MAX_STEPS)
    throw new Error('Include between 1 and 50 tasks, counting subtasks.');
  let previous = -1;
  return steps.map((step) => {
    const depth = step?.depth ?? 0;
    if (!Number.isInteger(depth) || depth < 0 || depth > MAX_DEPTH || depth > previous + 1)
      throw new Error('Each subtask needs a parent. Use at most five levels.');
    previous = depth;
    const content = typeof step?.content === 'string' ? step.content.trim() : '';
    if (!content || content.length > 500)
      throw new Error('Each task needs a title of up to 500 characters.');
    const description = step.description ?? '';
    if (typeof description !== 'string' || description.length > 10000)
      throw new Error('Task descriptions can have up to 10,000 characters.');
    const priority = step.priority ?? 4;
    if (!Number.isInteger(priority) || priority < 1 || priority > 4)
      throw new Error('Choose a priority from 1 to 4.');
    const dayOffset = step.dayOffset ?? null;
    if (dayOffset !== null && (!Number.isInteger(dayOffset) || dayOffset < 0 || dayOffset > 3650))
      throw new Error('Days after start must be a whole number from 0 to 3,650.');
    return {
      depth,
      content,
      description: description.trim() || null,
      priority,
      dayOffset,
      labels: normalizeTaskLabels(step.labels ?? []),
      durationMinutes: normalizeTaskDuration(
        step.durationMinutes === undefined ? 30 : step.durationMinutes,
      ),
    };
  });
}

/** @param {import('postgres').Sql} sql @param {string} userId */
export async function listTaskTemplates(sql, userId) {
  const templates = await sql`
    SELECT id, name, revision, jsonb_array_length(steps) AS count FROM task_templates
    WHERE user_id = ${userId} ORDER BY updated_at DESC, id`;
  return json({ templates });
}

/** @param {import('postgres').Sql} sql @param {string} userId @param {string} id */
export async function getTaskTemplate(sql, userId, id) {
  const [template] = await sql`
    SELECT id, name, revision, steps FROM task_templates WHERE user_id = ${userId} AND id = ${id}`;
  return template ? json({ template }) : missing();
}

/** @param {import('postgres').Sql} sql @param {string} userId @param {any} body @param {string} [id] */
export async function saveTaskTemplate(sql, userId, body, id) {
  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 100)
    return invalid('Give the template a name of up to 100 characters.');
  let steps;
  try {
    steps = outline(body.steps);
  } catch (error) {
    return invalid(/** @type {Error} */ (error).message);
  }
  if (!id) {
    const [template] = await sql`
      INSERT INTO task_templates (user_id, name, steps) VALUES (${userId}, ${name}, ${sql.json(steps)})
      RETURNING id, name, revision, steps`;
    return json({ template }, 201);
  }
  if (!validRevision(body.revision)) return invalid('A template revision is required.');
  const [template] = await sql`
    UPDATE task_templates SET name = ${name}, steps = ${sql.json(steps)}, revision = revision + 1, updated_at = now()
    WHERE user_id = ${userId} AND id = ${id} AND revision = ${body.revision}
    RETURNING id, name, revision, steps`;
  return template ? json({ template }) : changed();
}

/** @param {import('postgres').Sql} sql @param {string} userId @param {string} id @param {any} body */
export async function deleteTaskTemplate(sql, userId, id, body) {
  if (!validRevision(body?.revision)) return invalid('A template revision is required.');
  const deleted = await sql`
    DELETE FROM task_templates WHERE user_id = ${userId} AND id = ${id} AND revision = ${body.revision}
    RETURNING id`;
  return deleted.length ? json({ ok: true }) : changed();
}

// The list can be paginated or filtered. Read descendants from authoritative
// rows, including completed children, and collapse overlapping selections.
/** @param {import('postgres').Sql} sql @param {string} userId @param {any} body */
export async function captureTaskTemplate(sql, userId, body) {
  const ids = body?.ids;
  if (!Array.isArray(ids) || !ids.length || ids.length > MAX_STEPS || !ids.every(validId))
    return invalid('Select between 1 and 50 tasks.');
  const rows = await sql`
    WITH RECURSIVE tree(id) AS (
      SELECT id FROM task_items WHERE user_id = ${userId} AND kind = 'task' AND id = ANY(${ids}::uuid[])
      UNION
      SELECT t.id FROM task_items t JOIN tree ON t.parent_id = tree.id
      WHERE t.user_id = ${userId} AND t.kind = 'task'
    )
    SELECT t.id, t.parent_id, t.content, t.description, t.priority, t.labels, t.duration_minutes AS "durationMinutes"
    FROM tree JOIN task_items t ON t.id = tree.id
    WHERE t.user_id = ${userId} ORDER BY t.position, t.created_at, t.id LIMIT ${MAX_STEPS + 1}`;
  if (rows.length > MAX_STEPS)
    return invalid('Select fewer tasks. Templates hold up to 50 tasks, counting subtasks.');
  const byId = new Map(rows.map((row) => [row.id, row]));
  if (ids.some((id) => !byId.has(id.toLowerCase())))
    return json({ error: 'A selected task is unavailable.' }, 404);
  const steps = [];
  function visit(row, depth) {
    steps.push({ ...row, depth });
    for (const child of rows) if (child.parent_id === row.id) visit(child, depth + 1);
  }
  for (const id of new Set(/** @type {string[]} */ (ids).map((id) => id.toLowerCase()))) {
    const root = byId.get(id);
    if (root && !byId.has(root.parent_id)) visit(root, 0);
  }
  if (steps.length !== rows.length) return invalid('The selected tasks have an invalid hierarchy.');
  try {
    return json({ steps: outline(steps) });
  } catch (error) {
    return invalid(/** @type {Error} */ (error).message);
  }
}

/** @param {import('postgres').Sql} sql @param {string} userId @param {string} id @param {any} body @param {any} env */
export async function applyTaskTemplate(sql, userId, id, body, env) {
  if (!validRevision(body?.revision)) return invalid('A template revision is required.');
  const projectId = body.projectId ?? null;
  if (projectId !== null && !validId(projectId)) return invalid('Choose a project or Inbox.');
  const result = await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${userId}, 1))`;
    const [template] = await tx`
      SELECT steps, revision FROM task_templates WHERE id = ${id} AND user_id = ${userId} FOR SHARE`;
    if (!template) return missing();
    if (template.revision !== body.revision) return changed();
    if (projectId !== null) {
      const [project] =
        await tx`SELECT id FROM task_projects WHERE user_id = ${userId} AND id = ${projectId} FOR KEY SHARE`;
      if (!project) return json({ error: 'Project not found.' }, 404);
    }
    const steps = outline(template.steps);
    const parents = [];
    const rows = [];
    const roots = [];
    for (const step of steps) {
      /** @type {string|null} */
      let due = null;
      if (step.dayOffset !== null) {
        if (!isCalendarDate(body.startDate) || body.startDate.startsWith('0000'))
          return invalid('Choose a valid start date.');
        const date = new Date(body.startDate + 'T00:00:00Z');
        date.setUTCDate(date.getUTCDate() + step.dayOffset);
        due = date.toISOString().slice(0, 10);
        if (!isCalendarDate(due) || due === '9999-12-31')
          return invalid('Choose an earlier start date.');
      }
      const taskId = crypto.randomUUID();
      if (!step.depth) roots.push(taskId);
      parents[step.depth] = taskId;
      rows.push({
        ...step,
        ordinal: rows.length,
        id: taskId,
        parent: step.depth ? parents[step.depth - 1] : null,
        due,
      });
    }
    const labels = [...new Set(steps.flatMap((step) => step.labels))];
    await registerTaskLabels(/** @type {any} */ (tx), userId, labels);
    // One insert keeps the whole outline together even over Hyperdrive. The
    // normal position default uses the clock, which can tie on a bulk
    // insert. Give each row its own microsecond in template order.
    await tx`
      INSERT INTO task_items (user_id, project_id, id, parent_id, content, description, priority, labels, duration_minutes, due_date, position)
      SELECT ${userId}, ${projectId}, s.id, s.parent, s.content, s.description, s.priority, s.labels, s."durationMinutes", s.due,
             extract(epoch FROM statement_timestamp()) + s.ordinal * 0.000001
      FROM jsonb_to_recordset(${tx.json(rows)}::jsonb) AS s(
        ordinal integer, id uuid, parent uuid, content text, description text, priority integer,
        labels text[], "durationMinutes" integer, due date)`;
    return { roots, count: rows.length };
  });
  if (result instanceof Response) return result;
  for (const root of result.roots) await syncTaskItemToMeili(sql, env, root);
  return json(result, 201);
}
