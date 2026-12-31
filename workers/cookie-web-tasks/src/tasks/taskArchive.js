// Tasks going to the Recycle Bin and back. A task's comments and dependencies
// cascade with its row, so a delete saves them in the bin entry first
// (archiveTasks) and a restore puts them back (restoreTaskRows). Both callers,
// a task with its sub-tasks and a project with everything in it, hold the
// owner's task lock (taskItems.js).

import { validId } from '../../../../shared/pagination.js';

/**
 * Adds one Recycle Bin entry. `payload` holds the rows only the caller knows
 * about; the comments and dependencies of `taskIds` are added here, and the
 * files on those comments are kept alive while the entry exists (migration
 * 0168). Call it before the delete.
 *
 * @param {import('postgres').TransactionSql} tx
 * @param {string} userId
 * @param {string[]} taskIds
 * @param {{type: 'task' | 'project', originalId: string, title: string, subtitle: string, payload: any}} entry
 */
export async function archiveTasks(tx, userId, taskIds, entry) {
  const [saved] = await tx`
    INSERT INTO recycle_bin (user_id, item_type, original_id, title, subtitle, payload)
    VALUES (
      ${userId}, ${entry.type}, ${entry.originalId}, ${entry.title}, ${entry.subtitle},
      ${tx.json(entry.payload)}::jsonb || jsonb_build_object(
        'comments', COALESCE((
          SELECT jsonb_agg(to_jsonb(c) ORDER BY c.created_at, c.id)
          FROM task_comments c WHERE c.task_id = ANY(${taskIds}::uuid[])), '[]'::jsonb),
        'dependencies', COALESCE((
          SELECT jsonb_agg(to_jsonb(d) ORDER BY d.created_at)
          FROM task_dependencies d
          WHERE d.task_id = ANY(${taskIds}::uuid[]) OR d.blocker_id = ANY(${taskIds}::uuid[])
        ), '[]'::jsonb))
    )
    RETURNING id
  `;
  await tx`
    INSERT INTO recycle_bin_attachments (recycle_bin_id, object_key)
    SELECT ${saved.id}, c.object_key FROM task_comments c
    WHERE c.task_id = ANY(${taskIds}::uuid[]) AND c.object_key IS NOT NULL
  `;
}

/** @param {any[]} rows @param {string} column */
function idsIn(rows, column) {
  return [
    ...new Set(
      rows
        .map((row) => row[column])
        .filter(validId)
        .map(String),
    ),
  ];
}

/**
 * What to do with the Todoist ids in a bin entry. `live` holds the mirrors
 * Cookie has now: the sync recreates a task deleted only in Cookie, so a
 * restore goes to that copy instead of adding a second. Without a copy the id
 * is kept only if no sync has run since the delete. After one, a missing copy
 * means Todoist no longer has the task, and the next sync would delete a row
 * still linked to it.
 *
 * @param {import('postgres').TransactionSql} tx
 * @param {string} userId
 * @param {'task_items' | 'task_projects'} table
 * @param {any[]} rows
 * @param {string | Date} deletedAt
 * @returns {Promise<{live: Map<string, any>, keepsLink: boolean}>}
 */
async function todoistLinks(tx, userId, table, rows, deletedAt) {
  const ids = [
    ...new Set(
      rows
        .map((row) => row.todoist_id)
        .filter(Boolean)
        .map(String),
    ),
  ];
  if (!ids.length) return { live: new Map(), keepsLink: false };
  const isTasks = table === 'task_items';
  const mirrors = isTasks
    ? await tx`
        SELECT id, todoist_id, project_id FROM task_items
        WHERE user_id = ${userId} AND todoist_id = ANY(${ids}::text[])
      `
    : await tx`
        SELECT id, todoist_id FROM task_projects
        WHERE user_id = ${userId} AND todoist_id = ANY(${ids}::text[])
      `;
  // A connection moved to another Todoist account has these times cleared.
  const [connection] = await tx`
    SELECT CASE WHEN ${isTasks}::boolean THEN tasks_synced_at ELSE last_synced_at END
             < ${deletedAt}::timestamptz AS "keepsLink"
    FROM todoist_connections WHERE user_id = ${userId}
  `;
  return {
    live: new Map(mirrors.map((row) => [String(row.todoist_id), row])),
    keepsLink: connection?.keepsLink === true,
  };
}

/**
 * Orders rows parents first and gives each the id it is restored under: the
 * live Todoist copy, its own id, or a new one if its own is taken. A row whose
 * parent is not among them hangs from `rootParentId`.
 *
 * @param {any[]} rows
 * @param {{live: Map<string, any>, keepsLink: boolean}} links
 * @param {Set<string>} taken
 * @param {string | null} rootParentId
 */
function placeRows(rows, links, taken, rootParentId) {
  /** @type {Map<string, {id: string, row: any, parentId: string | null, parentKey: string | null, live: any}>} */
  const placed = new Map();
  const known = new Set(rows.map((row) => String(row.id)));
  let waiting = rows;
  while (waiting.length) {
    const next = waiting.filter((row) => {
      const parentKey = known.has(String(row.parent_id)) ? String(row.parent_id) : null;
      if (parentKey && !placed.has(parentKey)) return true;
      const live = row.todoist_id ? links.live.get(String(row.todoist_id)) : undefined;
      const own = validId(row.id) && !taken.has(String(row.id));
      placed.set(String(row.id), {
        id: live ? String(live.id) : own ? String(row.id) : crypto.randomUUID(),
        row,
        parentId: parentKey ? (placed.get(parentKey)?.id ?? null) : rootParentId,
        parentKey,
        live,
      });
      return false;
    });
    // A loop of parents cannot come from the database; never spin on one.
    if (next.length === waiting.length) break;
    waiting = next;
  }
  return placed;
}

/**
 * Restores the projects of a bin entry. Returns the ids they have now, by the
 * id they had.
 *
 * @param {import('postgres').TransactionSql} tx
 * @param {string} userId
 * @param {any[]} rows
 * @param {string | null} rootParentId
 * @param {string | Date} deletedAt
 * @returns {Promise<Map<string, string>>}
 */
export async function restoreProjectRows(tx, userId, rows, rootParentId, deletedAt) {
  const links = await todoistLinks(tx, userId, 'task_projects', rows, deletedAt);
  const taken = await tx`SELECT id FROM task_projects WHERE id = ANY(${idsIn(rows, 'id')}::uuid[])`;
  const placed = placeRows(rows, links, new Set(taken.map((row) => String(row.id))), rootParentId);
  const inserts = [...placed.values()]
    .filter((place) => !place.live)
    .map(({ id, row, parentId }) => ({
      ...row,
      id,
      parent_id: parentId,
      todoist_id: links.keepsLink ? row.todoist_id : null,
    }));
  await tx`
    INSERT INTO task_projects (
      id, user_id, parent_id, name, description, is_favorite, position, todoist_id, created_at
    )
    SELECT r.id, ${userId}, r.parent_id, r.name, r.description, COALESCE(r.is_favorite, false),
           COALESCE(r.position, extract(epoch from clock_timestamp())), r.todoist_id,
           COALESCE(r.created_at, now())
    FROM jsonb_to_recordset(${tx.json(inserts)}) AS r(
      id uuid, parent_id uuid, name text, description text, is_favorite boolean,
      position float8, todoist_id text, created_at timestamptz)
  `;
  return new Map([...placed].map(([key, place]) => [key, place.id]));
}

/**
 * Restores tasks with their comments and dependencies. `projectFor` names the
 * project of a row that has no parent here; every other row is in its
 * parent's project (migration 0065).
 *
 * @param {import('postgres').TransactionSql} tx
 * @param {string} userId
 * @param {{rows: any[], comments?: any[], dependencies?: any[]}} saved
 * @param {{rootParentId?: string | null, projectFor: (row: any) => string | null, deletedAt: string | Date}} place
 * @returns {Promise<Map<string, {id: string, projectId: string | null}>>} By the id each task had.
 */
export async function restoreTaskRows(tx, userId, saved, place) {
  const { rows, comments = [], dependencies = [] } = saved;
  const links = await todoistLinks(tx, userId, 'task_items', rows, place.deletedAt);
  const taken = await tx`SELECT id FROM task_items WHERE id = ANY(${idsIn(rows, 'id')}::uuid[])`;
  const documents = await tx`
    SELECT id FROM documents
    WHERE user_id = ${userId} AND id = ANY(${idsIn(rows, 'source_document_id')}::uuid[])
  `;
  // A commitment has one task at most, and may have been given another since.
  const commitments = await tx`
    SELECT c.id FROM commitments c
    WHERE c.user_id = ${userId} AND c.id = ANY(${idsIn(rows, 'source_commitment_id')}::uuid[])
      AND NOT EXISTS (SELECT 1 FROM task_items t WHERE t.source_commitment_id = c.id)
  `;
  const sources = new Set([...documents, ...commitments].map((row) => String(row.id)));
  const placed = placeRows(
    rows,
    links,
    new Set(taken.map((row) => String(row.id))),
    place.rootParentId ?? null,
  );

  /** @type {Map<string, {id: string, projectId: string | null}>} */
  const restored = new Map();
  /** @type {any[]} */
  const inserts = [];
  /** @type {any[]} */
  const merged = [];
  for (const [key, { id, row, parentId, parentKey, live }] of placed) {
    const projectId = live
      ? live.project_id
      : parentKey
        ? (restored.get(parentKey)?.projectId ?? null)
        : place.projectFor(row);
    restored.set(key, { id, projectId });
    if (live) {
      merged.push({ id, duration_minutes: row.duration_minutes });
      continue;
    }
    inserts.push({
      ...row,
      id,
      parent_id: parentId,
      project_id: projectId,
      kind: row.kind === 'divider' ? 'divider' : 'task',
      source_document_id: sources.has(String(row.source_document_id))
        ? row.source_document_id
        : null,
      source_commitment_id: sources.has(String(row.source_commitment_id))
        ? row.source_commitment_id
        : null,
      todoist_id: links.keepsLink ? row.todoist_id : null,
      todoist_pending: links.keepsLink ? row.todoist_pending : null,
    });
  }
  await tx`
    INSERT INTO task_items (
      id, user_id, project_id, parent_id, kind, content, description,
      due_date, due_time, time_zone, duration_minutes, priority, labels, recurrence,
      position, today_position, completed_at, last_occurrence_completed_at,
      source_document_id, source_commitment_id, todoist_id, todoist_pending,
      created_at, updated_at, search_indexed_at
    )
    SELECT r.id, ${userId}, r.project_id, r.parent_id, r.kind, COALESCE(r.content, ''),
           r.description, r.due_date, r.due_time, r.time_zone, r.duration_minutes,
           COALESCE(r.priority, 4), COALESCE(r.labels, '{}'), r.recurrence,
           r.position, r.today_position, r.completed_at, r.last_occurrence_completed_at,
           r.source_document_id, r.source_commitment_id, r.todoist_id, r.todoist_pending,
           COALESCE(r.created_at, now()), now(), NULL
    FROM jsonb_to_recordset(${tx.json(inserts)}) AS r(
      id uuid, project_id uuid, parent_id uuid, kind text, content text, description text,
      due_date date, due_time time, time_zone text, duration_minutes int, priority smallint,
      labels text[], recurrence text, position float8, today_position float8,
      completed_at timestamptz, last_occurrence_completed_at timestamptz,
      source_document_id uuid, source_commitment_id uuid, todoist_id text,
      todoist_pending text, created_at timestamptz)
  `;
  if (merged.length) {
    // Todoist decides what the copy says. The duration is Cookie's own.
    await tx`
      UPDATE task_items t
      SET duration_minutes = COALESCE(t.duration_minutes, r.duration_minutes),
          search_indexed_at = NULL, updated_at = now()
      FROM jsonb_to_recordset(${tx.json(merged)}) AS r(id uuid, duration_minutes int)
      WHERE t.id = r.id AND t.user_id = ${userId}
    `;
  }
  await restoreComments(tx, userId, comments, restored);
  await restoreDependencies(tx, userId, dependencies, restored);
  return restored;
}

/**
 * @param {import('postgres').TransactionSql} tx
 * @param {string} userId
 * @param {any[]} comments
 * @param {Map<string, {id: string}>} restored
 */
async function restoreComments(tx, userId, comments, restored) {
  const rows = comments
    .map((row) => ({ ...row, task_id: restored.get(String(row.task_id))?.id }))
    .filter((row) => row.task_id);
  if (!rows.length) return;
  await tx`
    INSERT INTO task_comments (
      id, task_id, user_id, body, file_name, mime_type, size_bytes, object_key,
      edited_at, created_at, updated_at
    )
    SELECT r.id, r.task_id, ${userId}, r.body, r.file_name, r.mime_type, r.size_bytes,
           r.object_key, r.edited_at, r.created_at, r.updated_at
    FROM jsonb_to_recordset(${tx.json(rows)}) AS r(
      id uuid, task_id uuid, body text, file_name text, mime_type text, size_bytes bigint,
      object_key text, edited_at timestamptz, created_at timestamptz, updated_at timestamptz)
  `;
}

/**
 * Puts back the links whose other task still exists. One that would close a
 * loop with links made since is left out, as addTaskDependency refuses it.
 *
 * @param {import('postgres').TransactionSql} tx
 * @param {string} userId
 * @param {any[]} dependencies
 * @param {Map<string, {id: string}>} restored
 */
async function restoreDependencies(tx, userId, dependencies, restored) {
  if (!dependencies.length) return;
  const ends = [...idsIn(dependencies, 'task_id'), ...idsIn(dependencies, 'blocker_id')];
  const present = await tx`
    SELECT id FROM task_items WHERE user_id = ${userId} AND id = ANY(${ends}::uuid[])
  `;
  const outside = new Set(present.map((row) => String(row.id)));
  /** @param {unknown} id */
  const now = (id) =>
    restored.get(String(id))?.id ?? (outside.has(String(id)) ? String(id) : undefined);

  const existing = await tx`
    SELECT task_id, blocker_id FROM task_dependencies WHERE user_id = ${userId}
  `;
  /** @type {Map<string, Set<string>>} */
  const waitsOn = new Map();
  /** @param {string} taskId @param {string} blockerId */
  const link = (taskId, blockerId) =>
    waitsOn.set(taskId, (waitsOn.get(taskId) ?? new Set()).add(blockerId));
  for (const row of existing) link(String(row.task_id), String(row.blocker_id));
  /** @param {string} from @param {string} to */
  const reaches = (from, to) => {
    const seen = new Set([from]);
    for (const id of seen) {
      if (id === to) return true;
      for (const blocker of waitsOn.get(id) ?? []) seen.add(blocker);
    }
    return false;
  };

  const rows = [];
  for (const row of dependencies) {
    const [taskId, blockerId] = [now(row.task_id), now(row.blocker_id)];
    if (!taskId || !blockerId || waitsOn.get(taskId)?.has(blockerId)) continue;
    if (reaches(blockerId, taskId)) continue;
    link(taskId, blockerId);
    rows.push({ task_id: taskId, blocker_id: blockerId, created_at: row.created_at });
  }
  if (!rows.length) return;
  await tx`
    INSERT INTO task_dependencies (user_id, task_id, blocker_id, created_at)
    SELECT ${userId}, r.task_id, r.blocker_id, r.created_at
    FROM jsonb_to_recordset(${tx.json(rows)})
      AS r(task_id uuid, blocker_id uuid, created_at timestamptz)
  `;
}
