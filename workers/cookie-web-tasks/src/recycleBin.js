// Unified Recycle Bin API on cookie-web-tasks: lists, restores, permanently
// deletes, empties, and auto-purges (after 30 days) deleted emails, documents,
// uploaded files, tasks (with sub-tasks), projects (with their tasks), and
// calendar events.

import { validId } from '../../../shared/pagination.js';
import { deleteDocuments, meiliAvailable } from '../../../shared/meili.js';
import { MESSAGES_INDEX } from '../../../shared/meili/messages.js';
import { replaceDocumentLinks } from './documents/documentLinkIndex.js';
import { syncDocumentToMeili } from './documents/documentMeiliSync.js';
import { tabsOrDefault } from '../../../shared/documentTabs.js';
import { computeSearchFields } from './documents/documents.js';
import { restoreProjectRows, restoreTaskRows } from './tasks/taskArchive.js';
import { syncTaskItemToMeili } from './tasks/taskItemMeiliSync.js';

const NO_STORE = { 'Cache-Control': 'private, no-store' };
const SNAPSHOT_TYPES = new Set(['document', 'file', 'task', 'event', 'project']);
const ITEM_TYPES = new Set(['email', ...SNAPSHOT_TYPES]);
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const PURGE_BATCH_LIMIT = 200;
export const RECYCLE_BIN_RETENTION_DAYS = 30;

const R2_DELETE_BATCH_SIZE = 1000;

/**
 * Deletes R2 objects using batch deletes (up to 1,000 keys per call) to avoid
 * N+1 subrequests when emptying or purging the recycle bin.
 *
 * @param {R2Bucket | undefined} bucket
 * @param {string[]} keys
 */
async function deleteR2Objects(bucket, keys) {
  if (!bucket || !keys.length) return;
  if (keys.length === 1) {
    await Promise.allSettled([bucket.delete(keys[0])]);
    return;
  }
  const chunks = [];
  for (let i = 0; i < keys.length; i += R2_DELETE_BATCH_SIZE) {
    chunks.push(keys.slice(i, i + R2_DELETE_BATCH_SIZE));
  }
  await Promise.allSettled(chunks.map((chunk) => bucket.delete(chunk)));
}

/** @param {string} message @param {number} [status] */
function fail(message, status = 400) {
  return Response.json({ error: message }, { status, headers: NO_STORE });
}

/** @param {URL} url */
function parseLimit(url) {
  const raw = Number(url.searchParams.get('limit'));
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_LIMIT;
  return Math.min(Math.floor(raw), MAX_LIMIT);
}

/** @param {unknown} value */
function isoTimestamp(value) {
  if (!value) return new Date().toISOString();
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

/** @param {any} row */
function emailSubtitle(row) {
  const sender = row.isSent
    ? 'Sent'
    : String(row.fromName || row.fromAddress || 'Unknown sender').trim();
  const origin = row.expiredAt
    ? 'Expired'
    : row.isSent
      ? 'Sent'
      : row.isArchived
        ? 'Done'
        : row.scheduledFor
          ? 'Snoozed'
          : 'Inbox';
  return row.isSent ? origin : `${sender} · ${origin}`;
}

/**
 * GET /recycle-bin?type=all|email|document|file|task|event|project&limit=50
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {URL} url
 */
export async function listRecycleBin(sql, userId, url) {
  const rawType = url.searchParams.get('type') || 'all';
  if (rawType !== 'all' && !ITEM_TYPES.has(rawType)) {
    return fail('type must be one of: all, email, document, file, task, event, project');
  }
  const limit = parseLimit(url);
  const wantsEmail = rawType === 'all' || rawType === 'email';
  const wantsSnapshot = rawType === 'all' || SNAPSHOT_TYPES.has(rawType);

  const [emailCountRows, snapshotCountRows, emailRows, snapshotRows] = await Promise.all([
    sql`
      SELECT count(*)::int AS count
      FROM messages
      WHERE user_id = ${userId} AND is_deleted
    `,
    sql`
      SELECT item_type AS type, count(*)::int AS count
      FROM recycle_bin
      WHERE user_id = ${userId}
      GROUP BY item_type
    `,
    wantsEmail
      ? sql`
          SELECT
            id,
            subject,
            from_name AS "fromName",
            from_address AS "fromAddress",
            is_sent AS "isSent",
            is_archived AS "isArchived",
            scheduled_for AS "scheduledFor",
            expired_at AS "expiredAt",
            COALESCE(deleted_at, expired_at, sent_at, now()) AS "deletedAt",
            COALESCE(deleted_at, expired_at, sent_at, now()) + interval '30 days' AS "expiresAt"
          FROM messages
          WHERE user_id = ${userId} AND is_deleted
          ORDER BY COALESCE(deleted_at, expired_at, sent_at) DESC
          LIMIT ${limit}
        `
      : Promise.resolve([]),
    wantsSnapshot
      ? rawType === 'all'
        ? sql`
            SELECT
              id,
              item_type AS type,
              original_id AS "originalId",
              title,
              subtitle,
              deleted_at AS "deletedAt",
              expires_at AS "expiresAt"
            FROM recycle_bin
            WHERE user_id = ${userId}
            ORDER BY deleted_at DESC
            LIMIT ${limit}
          `
        : sql`
            SELECT
              id,
              item_type AS type,
              original_id AS "originalId",
              title,
              subtitle,
              deleted_at AS "deletedAt",
              expires_at AS "expiresAt"
            FROM recycle_bin
            WHERE user_id = ${userId} AND item_type = ${rawType}
            ORDER BY deleted_at DESC
            LIMIT ${limit}
          `
      : Promise.resolve([]),
  ]);

  const counts = { all: 0, email: 0, document: 0, file: 0, task: 0, event: 0, project: 0 };
  counts.email = Number(emailCountRows[0]?.count ?? 0);
  for (const row of snapshotCountRows) {
    if (SNAPSHOT_TYPES.has(row.type)) {
      counts[/** @type {'document' | 'file' | 'task' | 'event' | 'project'} */ (row.type)] = Number(
        row.count ?? 0,
      );
    }
  }
  counts.all = Object.values(counts).reduce((sum, count) => sum + count, 0);

  const emails = emailRows.map((row) => ({
    id: String(row.id),
    type: 'email',
    title: String(row.subject || '').trim() || '(No subject)',
    subtitle: emailSubtitle(row),
    deletedAt: isoTimestamp(row.deletedAt),
    expiresAt: isoTimestamp(row.expiresAt),
  }));
  const snapshots = snapshotRows.map((row) => ({
    id: String(row.id),
    type: String(row.type),
    title: String(row.title || '').trim() || 'Untitled',
    subtitle: String(row.subtitle || ''),
    deletedAt: isoTimestamp(row.deletedAt),
    expiresAt: isoTimestamp(row.expiresAt),
  }));

  const items = [...emails, ...snapshots]
    .sort((a, b) => Date.parse(b.deletedAt) - Date.parse(a.deletedAt))
    .slice(0, limit);

  return Response.json(
    { items, counts, retentionDays: RECYCLE_BIN_RETENTION_DAYS },
    { headers: NO_STORE },
  );
}

/**
 * @param {import('postgres').TransactionSql} tx
 * @param {string} userId
 * @param {string} candidateId
 * @param {'documents' | 'document_files' | 'calendar_events'} table
 */
async function availableId(tx, userId, candidateId, table) {
  if (!validId(candidateId)) return crypto.randomUUID();
  const [exists] =
    table === 'documents'
      ? await tx`SELECT 1 FROM documents WHERE id = ${candidateId}`
      : table === 'document_files'
        ? await tx`SELECT 1 FROM document_files WHERE id = ${candidateId}`
        : await tx`SELECT 1 FROM calendar_events WHERE id = ${candidateId}`;
  return exists ? crypto.randomUUID() : candidateId;
}

/**
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {string} id
 */
async function restoreEmail(sql, userId, id) {
  const [row] = await sql`
    UPDATE messages
    SET is_deleted = false, search_indexed_at = NULL,
        -- Its expiry date has passed, so without Keep the next sweep takes it
        -- again. A trigger clears expired_at (migration 0132).
        is_kept = is_kept OR expired_at IS NOT NULL
    WHERE id = ${id} AND user_id = ${userId} AND is_deleted
    RETURNING id, subject, is_archived AS "isArchived", is_sent AS "isSent"
  `;
  if (!row) return fail('Email not found in recycle bin', 404);
  const destination = row.isSent
    ? `/inbox?filter=sent&open=${encodeURIComponent(row.id)}`
    : row.isArchived
      ? `/inbox?filter=done&open=${encodeURIComponent(row.id)}`
      : `/inbox?open=${encodeURIComponent(row.id)}`;
  return Response.json(
    {
      restored: {
        id: String(row.id),
        type: 'email',
        title: String(row.subject || '').trim() || '(No subject)',
        destination,
        fallback: null,
      },
    },
    { headers: NO_STORE },
  );
}

/**
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {string} id
 * @param {any} env
 */
async function restoreDocument(sql, userId, id, env) {
  const result = await sql.begin(async (tx) => {
    const [entry] = await tx`
      SELECT id, original_id AS "originalId", title, payload
      FROM recycle_bin
      WHERE id = ${id} AND user_id = ${userId} AND item_type = 'document'
      FOR UPDATE
    `;
    if (!entry) return null;
    const doc = entry.payload ?? {};
    let folderId = validId(doc.folder_id) ? String(doc.folder_id) : null;
    /** @type {string | null} */
    let fallback = null;
    if (folderId) {
      const [folder] = await tx`
        SELECT id FROM document_folders WHERE id = ${folderId} AND user_id = ${userId}
      `;
      if (!folder) {
        folderId = null;
        fallback = 'Restored to Documents root because its original folder was deleted.';
      }
    }
    const restoredId = await availableId(tx, userId, String(entry.originalId), 'documents');
    const blocks = Array.isArray(doc.blocks) ? doc.blocks : [];
    // One deleted before every document had a tab comes back with one.
    const tabs = tabsOrDefault(blocks, doc.tabs);
    const linkBlocks = tabs.flatMap((tab) => (Array.isArray(tab?.blocks) ? tab.blocks : []));
    await tx`
      INSERT INTO documents (
        id, user_id, folder_id, title, emoji, starred, blocks, tabs, tags, color, properties,
        content_text, content_source, created_at, updated_at, content_updated_at,
        search_indexed_at
      ) VALUES (
        ${restoredId},
        ${userId},
        ${folderId},
        ${String(doc.title ?? '')},
        ${String(doc.emoji || '🔹')},
        ${Boolean(doc.starred)},
        ${tx.json(blocks)},
        ${tx.json(tabs)},
        ${Array.isArray(doc.tags) ? doc.tags : []},
        ${doc.color ?? null},
        ${tx.json(Array.isArray(doc.properties) ? doc.properties : [])},
        ${computeSearchFields(String(doc.title ?? ''), blocks, tabs).content_text},
        ${doc.content_source ?? 'you'},
        ${isoTimestamp(doc.created_at)},
        now(),
        -- Who wrote it last, and when, is not changed by a restore. Null on a
        -- document last written before migration 0139.
        ${doc.content_updated_at ?? null},
        NULL
      )
    `;
    await replaceDocumentLinks(tx, userId, restoredId, linkBlocks, { isNew: true });
    // Absent on a document deleted before they were noted.
    if (doc.linked_tasks?.length) {
      await tx`
        UPDATE task_items SET source_document_id = ${restoredId}
        WHERE id = ANY(${doc.linked_tasks}::uuid[]) AND user_id = ${userId}
          AND source_document_id IS NULL
      `;
    }
    if (doc.linked_events?.length) {
      await tx`
        UPDATE calendar_events e
        SET source_document_id = ${restoredId}, source_block_id = l.source_block_id
        FROM jsonb_to_recordset(${tx.json(doc.linked_events)}) AS l(id uuid, source_block_id text)
        WHERE e.id = l.id AND e.user_id = ${userId} AND e.source_document_id IS NULL
      `;
    }
    await tx`
      UPDATE document_versions SET document_id = ${restoredId}, recycle_bin_id = NULL
      WHERE recycle_bin_id = ${entry.id} AND user_id = ${userId}
    `;
    await tx`DELETE FROM recycle_bin WHERE id = ${entry.id} AND user_id = ${userId}`;
    return {
      id: restoredId,
      type: 'document',
      title: String(entry.title),
      destination: `/documents/${restoredId}`,
      fallback,
    };
  });
  if (!result) return fail('Document not found in recycle bin', 404);
  await syncDocumentToMeili(sql, env, result.id);
  return Response.json({ restored: result }, { headers: NO_STORE });
}

/**
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {string} id
 */
async function restoreFile(sql, userId, id) {
  const result = await sql.begin(async (tx) => {
    const [entry] = await tx`
      SELECT id, original_id AS "originalId", title, object_key AS "objectKey", payload
      FROM recycle_bin
      WHERE id = ${id} AND user_id = ${userId} AND item_type = 'file'
      FOR UPDATE
    `;
    if (!entry) return null;
    const file = entry.payload ?? {};
    const objectKey = String(entry.objectKey || file.object_key || '');
    if (!objectKey) return { error: 'File contents are no longer available.', status: 409 };

    let folderId = validId(file.folder_id) ? String(file.folder_id) : null;
    /** @type {string | null} */
    let fallback = null;
    if (folderId) {
      const [folder] = await tx`
        SELECT id FROM document_folders WHERE id = ${folderId} AND user_id = ${userId}
      `;
      if (!folder) {
        folderId = null;
        fallback = 'Restored to Documents root because its original folder was deleted.';
      }
    }
    let sourceMessageId = validId(file.source_message_id) ? String(file.source_message_id) : null;
    if (sourceMessageId) {
      const [msg] = await tx`
        SELECT id FROM messages WHERE id = ${sourceMessageId} AND user_id = ${userId}
      `;
      if (!msg) sourceMessageId = null;
    }
    const restoredId = await availableId(tx, userId, String(entry.originalId), 'document_files');
    await tx`
      INSERT INTO document_files (
        id, user_id, folder_id, name, mime_type, size_bytes, object_key,
        source_attachment_id, source_message_id, created_at, updated_at
      ) VALUES (
        ${restoredId},
        ${userId},
        ${folderId},
        ${String(file.name || entry.title || 'Restored file')},
        ${String(file.mime_type || 'application/octet-stream')},
        ${Math.max(0, Number(file.size_bytes) || 0)},
        ${objectKey},
        ${validId(file.source_attachment_id) ? String(file.source_attachment_id) : null},
        ${sourceMessageId},
        ${isoTimestamp(file.created_at)},
        now()
      )
    `;
    await tx`DELETE FROM recycle_bin WHERE id = ${entry.id} AND user_id = ${userId}`;
    return {
      restored: {
        id: restoredId,
        type: 'file',
        title: String(entry.title),
        destination: folderId ? `/documents?folder=${encodeURIComponent(folderId)}` : '/documents',
        fallback,
      },
    };
  });
  if (!result) return fail('File not found in recycle bin', 404);
  if ('error' in result) return fail(String(result.error), result.status);
  return Response.json({ restored: result.restored }, { headers: NO_STORE });
}

/**
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {string} id
 * @param {any} env
 */
async function restoreTask(sql, userId, id, env) {
  const result = await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${userId}, 1))`;
    const [entry] = await tx`
      SELECT id, original_id AS "originalId", title, payload, deleted_at AS "deletedAt"
      FROM recycle_bin
      WHERE id = ${id} AND user_id = ${userId} AND item_type = 'task'
      FOR UPDATE
    `;
    if (!entry) return null;
    const payload = entry.payload ?? {};
    const root = payload.task ?? payload;
    const subtasks = Array.isArray(payload.subtasks) ? payload.subtasks : [];

    let projectId = validId(root.project_id) ? String(root.project_id) : null;
    /** @type {string | null} */
    let fallback = null;
    if (projectId) {
      const [project] = await tx`
        SELECT id FROM task_projects WHERE id = ${projectId} AND user_id = ${userId}
      `;
      if (!project) {
        projectId = null;
        fallback = 'Restored to Tasks Inbox because its original project was deleted.';
      }
    }
    let parentId = validId(root.parent_id) ? String(root.parent_id) : null;
    if (parentId) {
      const [parent] = await tx`
        SELECT id, project_id AS "projectId" FROM task_items
        WHERE id = ${parentId} AND user_id = ${userId}
      `;
      if (!parent) {
        parentId = null;
      } else {
        projectId = parent.projectId ? String(parent.projectId) : null;
      }
    }

    const restored = await restoreTaskRows(
      tx,
      userId,
      {
        rows: [root, ...subtasks],
        comments: payload.comments,
        dependencies: payload.dependencies,
      },
      { rootParentId: parentId, projectFor: () => projectId, deletedAt: entry.deletedAt },
    );
    const place = /** @type {{id: string, projectId: string | null}} */ (
      restored.get(String(root.id))
    );

    await tx`DELETE FROM recycle_bin WHERE id = ${entry.id} AND user_id = ${userId}`;
    return {
      restored: {
        id: place.id,
        type: 'task',
        title: String(entry.title),
        destination: `/tasks?project=${encodeURIComponent(place.projectId ?? 'inbox')}&task=${encodeURIComponent(place.id)}`,
        fallback,
      },
      syncId: parentId ?? place.id,
    };
  });
  if (!result) return fail('Task not found in recycle bin', 404);
  await syncTaskItemToMeili(sql, env, result.syncId);
  return Response.json({ restored: result.restored }, { headers: NO_STORE });
}

/**
 * A project comes back with its sub-projects and their tasks. The tasks are
 * left unstamped, so the search drift sweep indexes them.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {string} id
 */
async function restoreProject(sql, userId, id) {
  const restored = await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${userId}, 1))`;
    const [entry] = await tx`
      SELECT id, original_id AS "originalId", title, payload, deleted_at AS "deletedAt"
      FROM recycle_bin
      WHERE id = ${id} AND user_id = ${userId} AND item_type = 'project'
      FOR UPDATE
    `;
    if (!entry) return null;
    const { projects, tasks, comments, dependencies } = entry.payload;
    const parentId = projects.find((row) => row.id === entry.originalId)?.parent_id ?? null;
    const [parent] = parentId
      ? await tx`SELECT id FROM task_projects WHERE id = ${parentId} AND user_id = ${userId}`
      : [];
    const projectIds = await restoreProjectRows(
      tx,
      userId,
      projects,
      parent ? String(parent.id) : null,
      entry.deletedAt,
    );
    await restoreTaskRows(
      tx,
      userId,
      { rows: tasks, comments, dependencies },
      {
        projectFor: (row) => projectIds.get(String(row.project_id)) ?? null,
        deletedAt: entry.deletedAt,
      },
    );
    await tx`DELETE FROM recycle_bin WHERE id = ${entry.id} AND user_id = ${userId}`;
    const restoredId = String(projectIds.get(String(entry.originalId)));
    return {
      id: restoredId,
      type: 'project',
      title: String(entry.title),
      destination: `/tasks?project=${encodeURIComponent(restoredId)}`,
      fallback:
        parentId && !parent
          ? 'Restored to the top level because its parent project was deleted.'
          : null,
    };
  });
  if (!restored) return fail('Project not found in recycle bin', 404);
  return Response.json({ restored }, { headers: NO_STORE });
}

/**
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {string} id
 */
async function restoreEvent(sql, userId, id) {
  const result = await sql.begin(async (tx) => {
    const [entry] = await tx`
      SELECT id, original_id AS "originalId", title, payload
      FROM recycle_bin
      WHERE id = ${id} AND user_id = ${userId} AND item_type = 'event'
      FOR UPDATE
    `;
    if (!entry) return null;
    const ev = entry.payload ?? {};

    let calendarId = ev.calendar ? String(ev.calendar) : null;
    /** @type {string | null} */
    let fallback = null;
    if (calendarId) {
      const [cal] = await tx`
        SELECT id FROM calendars
        WHERE id = ${calendarId} AND user_id = ${userId} AND subscription_url IS NULL
      `;
      if (!cal) calendarId = null;
    }
    if (!calendarId) {
      const [primary] = await tx`
        SELECT id FROM calendars
        WHERE user_id = ${userId} AND subscription_url IS NULL
        ORDER BY created_at ASC
        LIMIT 1
      `;
      if (!primary) {
        return { error: 'Create a calendar before restoring this event.', status: 409 };
      }
      calendarId = String(primary.id);
      fallback = 'Restored to your primary calendar because its original calendar was deleted.';
    }

    let sourceDocId = validId(ev.source_document_id) ? String(ev.source_document_id) : null;
    if (sourceDocId) {
      // Editing the line in the document may have made a new event for it since,
      // and a line has only one.
      const [doc] = await tx`
        SELECT d.id FROM documents d
        WHERE d.id = ${sourceDocId} AND d.user_id = ${userId}
          AND NOT EXISTS (
            SELECT 1 FROM calendar_events ce
            WHERE ce.source_document_id = d.id
              AND ce.source_block_id = ${ev.source_block_id ?? null}::text
          )
      `;
      if (!doc) sourceDocId = null;
    }

    const restoredId = await availableId(tx, userId, String(entry.originalId), 'calendar_events');
    const eventDate = String(ev.event_date || new Date().toISOString().slice(0, 10));
    let invitationId = validId(ev.invitation_id) ? String(ev.invitation_id) : null;
    if (invitationId) {
      // Locked first, as every change to an invitation's entries does
      // (shared/calendarInvitation.js). It has one entry a day, so an event
      // comes back without the link if the invitation was added again since.
      const [invitation] = await tx`
        SELECT id FROM calendar_invitations
        WHERE id = ${invitationId} AND user_id = ${userId}
        FOR UPDATE
      `;
      const [taken] = invitation
        ? await tx`
            SELECT 1 FROM calendar_events
            WHERE invitation_id = ${invitationId} AND event_date = ${eventDate}
          `
        : [];
      if (!invitation || taken) invitationId = null;
    }
    await tx`
      INSERT INTO calendar_events (
        id, user_id, title, description, location, event_date, start_time,
        duration_minutes, calendar, tone, all_day,
        recurrence_rule, excluded_dates, is_auto_scheduled,
        source_document_id, source_block_id, invitation_id,
        prep_minutes, travel_before_minutes, travel_after_minutes,
        created_at, updated_at
      ) VALUES (
        ${restoredId},
        ${userId},
        ${String(ev.title || entry.title || 'Untitled event')},
        ${ev.description ?? null},
        ${ev.location ?? null},
        ${eventDate},
        ${String(ev.start_time || '09:00')},
        ${Math.max(1, Number(ev.duration_minutes) || 30)},
        ${calendarId},
        ${ev.tone ?? null},
        ${Boolean(ev.all_day)},
        ${ev.recurrence_rule ?? null},
        ${Array.isArray(ev.excluded_dates) ? ev.excluded_dates : []},
        ${Boolean(ev.is_auto_scheduled)},
        ${sourceDocId},
        ${sourceDocId ? (ev.source_block_id ?? null) : null},
        ${invitationId},
        ${Math.max(0, Number(ev.prep_minutes) || 0)},
        ${Math.max(0, Number(ev.travel_before_minutes) || 0)},
        ${Math.max(0, Number(ev.travel_after_minutes) || 0)},
        ${isoTimestamp(ev.created_at)},
        now()
      )
    `;
    await tx`DELETE FROM recycle_bin WHERE id = ${entry.id} AND user_id = ${userId}`;
    return {
      restored: {
        id: restoredId,
        type: 'event',
        title: String(entry.title),
        destination: `/calendar?date=${encodeURIComponent(eventDate)}&event=${encodeURIComponent(restoredId)}`,
        fallback,
      },
    };
  });
  if (!result) return fail('Event not found in recycle bin', 404);
  if ('error' in result) return fail(String(result.error), result.status);
  return Response.json({ restored: result.restored }, { headers: NO_STORE });
}

/**
 * POST /recycle-bin/restore — body: { type, id }
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 * @param {any} [env]
 */
export async function restoreRecycleBinItem(sql, userId, body, env = {}) {
  const type = String(body?.type ?? '');
  const id = validId(body?.id) ? String(body.id) : null;
  if (!ITEM_TYPES.has(type) || !id) {
    return fail('A valid item type and id are required');
  }
  if (type === 'email') return restoreEmail(sql, userId, id);
  if (type === 'document') return restoreDocument(sql, userId, id, env);
  if (type === 'file') return restoreFile(sql, userId, id);
  if (type === 'task') return restoreTask(sql, userId, id, env);
  if (type === 'project') return restoreProject(sql, userId, id);
  return restoreEvent(sql, userId, id);
}

/**
 * Deleting an email for good takes its attachments with it. One that a
 * scheduled email has yet to send stays until that has gone, or the scheduled
 * email would go out without its file.
 *
 * @param {import('postgres').Sql} sql
 */
function attachedToWaitingSend(sql) {
  return sql`EXISTS (
    SELECT 1 FROM attachments a
    JOIN scheduled_send_attachments ssa ON ssa.attachment_id = a.id
    JOIN scheduled_sends s ON s.id = ssa.scheduled_send_id
    WHERE a.message_id = messages.id AND s.status IN ('pending', 'sending')
  )`;
}

/** Search could not be told to forget an email, so the email was not deleted. */
class SearchUnavailableError extends Error {}

/**
 * Runs a delete of messages and takes what it deleted out of the search index,
 * which holds each email's subject and body. Nothing else would remove it once
 * the row is gone, so when search refuses, the delete is rolled back.
 *
 * @param {import('postgres').Sql} sql
 * @param {any} env
 * @param {{deleteDocuments?: typeof deleteDocuments}} deps
 * @param {(tx: import('postgres').TransactionSql) => PromiseLike<readonly any[]>} remove
 * @returns {Promise<number>} How many went.
 */
function deleteMessages(sql, env, deps, remove) {
  return sql.begin(async (tx) => {
    const ids = (await remove(tx)).map((row) => String(row.id));
    if (ids.length && meiliAvailable(env)) {
      try {
        await (deps.deleteDocuments ?? deleteDocuments)(env, MESSAGES_INDEX, ids);
      } catch (error) {
        throw new SearchUnavailableError(/** @type {Error} */ (error).message, { cause: error });
      }
    }
    return ids.length;
  });
}

/** @param {unknown} error */
function searchUnavailable(error) {
  if (!(error instanceof SearchUnavailableError)) throw error;
  console.log(JSON.stringify({ event: 'recycle_bin_search_delete_failed', error: error.message }));
  return fail('Search is unavailable, so nothing was deleted. Try again shortly.', 503);
}

/**
 * DELETE /recycle-bin — permanently deletes one item ({ type, id }) or empties
 * the bin ({ empty: true, type?: 'all' | itemType }). Emptying skips an email
 * that a scheduled one still attaches a file from; alone, that is a 409.
 * Answers 503, with nothing deleted, when an email cannot be taken out of
 * search.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 * @param {any} [env]
 * @param {{deleteDocuments?: typeof deleteDocuments}} [deps]
 */
export async function deleteRecycleBinItems(sql, userId, body, env = {}, deps = {}) {
  if (body?.empty === true) {
    const scope = body?.type === undefined ? 'all' : String(body.type);
    if (scope !== 'all' && !ITEM_TYPES.has(scope)) {
      return fail('type must be one of: all, email, document, file, task, event, project');
    }
    let deleted = 0;
    /** @type {string[]} */
    const objectKeys = [];

    if (scope === 'all' || scope === 'email') {
      try {
        deleted += await deleteMessages(
          sql,
          env,
          deps,
          (tx) => tx`
            DELETE FROM messages
            WHERE user_id = ${userId} AND is_deleted AND NOT ${attachedToWaitingSend(/** @type {any} */ (tx))}
            RETURNING id
          `,
        );
      } catch (error) {
        return searchUnavailable(error);
      }
    }
    if (scope === 'all' || SNAPSHOT_TYPES.has(scope)) {
      const removedSnapshots =
        scope === 'all'
          ? await sql`
              DELETE FROM recycle_bin
              WHERE user_id = ${userId}
              RETURNING id, object_key AS "objectKey"
            `
          : await sql`
              DELETE FROM recycle_bin
              WHERE user_id = ${userId} AND item_type = ${scope}
              RETURNING id, object_key AS "objectKey"
            `;
      deleted += removedSnapshots.length;
      for (const row of removedSnapshots) {
        if (row.objectKey) objectKeys.push(String(row.objectKey));
      }
    }
    await deleteR2Objects(env.FILES, objectKeys);
    return Response.json({ deleted }, { headers: NO_STORE });
  }

  const type = String(body?.type ?? '');
  const id = validId(body?.id) ? String(body.id) : null;
  if (!ITEM_TYPES.has(type) || !id) {
    return fail('A valid item type and id (or empty: true) are required');
  }

  if (type === 'email') {
    let removed;
    try {
      removed = await deleteMessages(
        sql,
        env,
        deps,
        (tx) => tx`
          DELETE FROM messages
          WHERE id = ${id} AND user_id = ${userId} AND is_deleted
            AND NOT ${attachedToWaitingSend(/** @type {any} */ (tx))}
          RETURNING id
        `,
      );
    } catch (error) {
      return searchUnavailable(error);
    }
    if (!removed) {
      const [held] = await sql`
        SELECT 1 FROM messages WHERE id = ${id} AND user_id = ${userId} AND is_deleted
      `;
      return held
        ? fail('A scheduled email attaches a file from this one. Try again once it is sent.', 409)
        : fail('Email not found in recycle bin', 404);
    }
    return Response.json({ deleted: 1 }, { headers: NO_STORE });
  }

  const [removed] = await sql`
    DELETE FROM recycle_bin
    WHERE id = ${id} AND user_id = ${userId} AND item_type = ${type}
    RETURNING id, object_key AS "objectKey"
  `;
  if (!removed) return fail('Item not found in recycle bin', 404);
  if (removed.objectKey) {
    await env.FILES?.delete(String(removed.objectKey)).catch(() => {});
  }
  return Response.json({ deleted: 1 }, { headers: NO_STORE });
}

/**
 * Hourly cron sweep: permanently removes recycle_bin rows past expires_at and
 * soft-deleted messages older than 30 days. Bounded per tick; any R2 objects
 * whose inline delete fails are still covered by recycle_bin_cleanup trigger
 * in objectCleanup.js. Emails wait for the next tick when search is down.
 *
 * @param {import('postgres').Sql} sql
 * @param {any} [env]
 * @param {{deleteDocuments?: typeof deleteDocuments}} [deps]
 */
export async function purgeExpiredRecycleBin(sql, env = {}, deps = {}) {
  const removedSnapshots = await sql`
    DELETE FROM recycle_bin
    WHERE id IN (
      SELECT id FROM recycle_bin
      WHERE expires_at <= now()
      ORDER BY expires_at ASC
      LIMIT ${PURGE_BATCH_LIMIT}
    )
    RETURNING id, object_key AS "objectKey"
  `;
  const objectKeys = removedSnapshots
    .map((row) => row.objectKey)
    .filter(Boolean)
    .map(String);
  await deleteR2Objects(env.FILES, objectKeys);
  const emails = await deleteMessages(
    sql,
    env,
    deps,
    (tx) => tx`
      DELETE FROM messages
      WHERE id IN (
        SELECT id FROM messages
        WHERE is_deleted
          AND COALESCE(deleted_at, expired_at, sent_at) <= now() - interval '30 days'
          AND NOT ${attachedToWaitingSend(/** @type {any} */ (tx))}
        ORDER BY COALESCE(deleted_at, expired_at, sent_at) ASC
        LIMIT ${PURGE_BATCH_LIMIT}
      )
      RETURNING id
    `,
  );
  return {
    snapshots: removedSnapshots.length,
    emails,
  };
}

/**
 * Recycle bin routes mounted on cookie-web-tasks.
 *
 * @type {import('./routeContext.js').TasksRouteTable}
 */
export const recycleBinRoutes = {
  'GET /recycle-bin': ({ sql, userId, url }) => listRecycleBin(sql, userId, url),
  'POST /recycle-bin/restore': async ({ sql, userId, body, env }) =>
    restoreRecycleBinItem(sql, userId, await body(), env),
  'DELETE /recycle-bin': async ({ sql, userId, body, env }) =>
    deleteRecycleBinItems(sql, userId, await body(), env),
};
