// SQL query builders for reindex-meili.js and repair-search-drift.js.
//
// Each *Page function selects exactly the columns its target's descriptor
// (shared/meili/documents.js or shared/meili/messages.js) reads in
// toDocument. The messages queries carry the same LEFT JOIN on message_ai
// and label aggregation as shared/meiliSync.js, so is_spam and labels come
// out right.

/**
 * One keyset-paginated page of documents rows, ordered by id so the last
 * row's id becomes the next page's cursor. Pass afterId: null for the first
 * page.
 *
 * @param {import('postgres').Sql} sql
 * @param {{afterId: string | null, limit: number}} page
 */
export function documentsPage(sql, { afterId, limit }) {
  const cursor = afterId ? sql`AND id > ${afterId}` : sql``;
  return sql`
    SELECT id, xmin::text AS row_version, user_id, title, content_text, tags, starred, updated_at
    FROM documents
    WHERE true
      ${cursor}
    ORDER BY id
    LIMIT ${limit}
  `;
}

/**
 * One keyset-paginated page of messages rows, ordered by id.
 *
 * @param {import('postgres').Sql} sql
 * @param {{afterId: string | null, limit: number}} page
 */
export function messagesPage(sql, { afterId, limit }) {
  const cursor = afterId ? sql`AND m.id > ${afterId}` : sql``;
  return sql`
    SELECT
      m.id, m.xmin::text AS row_version, m.user_id, m.from_name, m.from_address, m.recipients, m.subject, m.body_text,
      m.sent_at, m.scheduled_for, m.is_unread, m.is_starred, m.is_archived, m.is_sent, m.is_deleted,
      m.screening_status, ai.spam_verdict,
      COALESCE(att.has_attachments, false) AS has_attachments,
      m.raw_size,
      att.attachment_bytes,
      COALESCE(att.attachment_names, '{}'::text[]) AS attachment_names,
      COALESCE(
        json_agg(json_build_object('name', l.name) ORDER BY l.name)
          FILTER (WHERE l.id IS NOT NULL),
        '[]'
      ) AS labels
    FROM messages m
    LEFT JOIN LATERAL (
      SELECT
        true AS has_attachments,
        sum(a.size_bytes) AS attachment_bytes,
        array_agg(a.filename) FILTER (WHERE a.filename IS NOT NULL) AS attachment_names
      FROM attachments a
      WHERE a.message_id = m.id
      HAVING count(*) > 0
    ) att ON true
    LEFT JOIN message_labels ml ON ml.message_id = m.id
    LEFT JOIN labels l ON l.id = ml.label_id
    LEFT JOIN message_ai ai ON ai.message_id = m.id
    WHERE true
      ${cursor}
    GROUP BY m.id, ai.spam_verdict, att.has_attachments, att.attachment_bytes, att.attachment_names
    ORDER BY m.id
    LIMIT ${limit}
  `;
}

/**
 * One page of documents rows Meilisearch never received or that have since
 * changed — search_indexed_at is NULL or behind updated_at. Ordered by
 * updated_at (oldest drift first); the caller loops until this comes back
 * empty, which it does naturally as stamping shrinks the WHERE clause.
 *
 * @param {import('postgres').Sql} sql
 * @param {{limit: number}} page
 */
export function documentsDriftPage(sql, { limit }) {
  return sql`
    SELECT id, xmin::text AS row_version, user_id, title, content_text, tags, starred, updated_at
    FROM documents
    WHERE search_indexed_at IS NULL OR search_indexed_at < updated_at
    ORDER BY updated_at
    LIMIT ${limit}
  `;
}

/**
 * Drift page for messages. Unlike documentsDriftPage, this can only ask for
 * "never indexed" — messages has no updated_at column (migration
 * 0001 gives messages only created_at; see migration
 * 0055_search_indexed_at.sql for the full explanation and
 * messages_search_drift_idx, the partial index this predicate must match
 * exactly to be used). Ordered by created_at, matching that index.
 *
 * The absence of updated_at is no longer a staleness source. Every handler
 * that changes an indexed field now sets search_indexed_at back to NULL in
 * the same statement (or transaction) as the change itself, so an edited
 * row re-enters this predicate without needing a modification timestamp to
 * compare against. The writer then syncs immediately and stamps it again;
 * this query is what catches the ones whose sync never landed.
 *
 * @param {import('postgres').Sql} sql
 * @param {{limit: number}} page
 */
export function messagesDriftPage(sql, { limit }) {
  return sql`
    SELECT
      m.id, m.xmin::text AS row_version, m.user_id, m.from_name, m.from_address, m.recipients, m.subject, m.body_text,
      m.sent_at, m.scheduled_for, m.is_unread, m.is_starred, m.is_archived, m.is_sent, m.is_deleted,
      m.screening_status, ai.spam_verdict,
      COALESCE(att.has_attachments, false) AS has_attachments,
      m.raw_size,
      att.attachment_bytes,
      COALESCE(att.attachment_names, '{}'::text[]) AS attachment_names,
      COALESCE(
        json_agg(json_build_object('name', l.name) ORDER BY l.name)
          FILTER (WHERE l.id IS NOT NULL),
        '[]'
      ) AS labels
    FROM messages m
    LEFT JOIN LATERAL (
      SELECT
        true AS has_attachments,
        sum(a.size_bytes) AS attachment_bytes,
        array_agg(a.filename) FILTER (WHERE a.filename IS NOT NULL) AS attachment_names
      FROM attachments a
      WHERE a.message_id = m.id
      HAVING count(*) > 0
    ) att ON true
    LEFT JOIN message_labels ml ON ml.message_id = m.id
    LEFT JOIN labels l ON l.id = ml.label_id
    LEFT JOIN message_ai ai ON ai.message_id = m.id
    WHERE m.search_indexed_at IS NULL
    GROUP BY m.id, ai.spam_verdict, att.has_attachments, att.attachment_bytes, att.attachment_names
    ORDER BY m.created_at
    LIMIT ${limit}
  `;
}

/**
 * One keyset-paginated page of top-level task rows. Sub-tasks are not their
 * own Meilisearch documents — each page row aggregates its direct children's
 * titles into the `subtasks` array TASKS_INDEX.toDocument reads (the same
 * shape cookie-web-tasks' taskItemMeiliSync.js pushes at write time).
 * Dividers (kind = 'divider') have nothing to find and are left out, as the
 * write-time sync leaves them out.
 *
 * @param {import('postgres').Sql} sql
 * @param {{afterId: string | null, limit: number}} page
 */
export function taskItemsPage(sql, { afterId, limit }) {
  const cursor = afterId ? sql`AND t.id > ${afterId}` : sql``;
  return sql`
    SELECT t.id, t.xmin::text AS row_version,
           COALESCE(string_agg(c.id::text || ':' || c.xmin::text, ',' ORDER BY c.id), '') AS child_versions, t.user_id, t.content, t.description, t.completed_at, t.updated_at,
           COALESCE(array_agg(c.content ORDER BY c.created_at) FILTER (WHERE c.id IS NOT NULL),
                    ARRAY[]::text[]) AS subtasks
    FROM task_items t
    LEFT JOIN task_items c ON c.parent_id = t.id
    WHERE t.parent_id IS NULL AND t.kind = 'task'
      ${cursor}
    GROUP BY t.id
    ORDER BY t.id
    LIMIT ${limit}
  `;
}

/**
 * Drift page for task items. Only the top-level row carries the stamp, but a
 * sub-task write that never reached Meilisearch must still drift its parent
 * — hence the EXISTS leg comparing children's updated_at against the
 * parent's stamp. No partial index backs this (unlike documents/messages):
 * the correlated EXISTS can't live in an index predicate, and task_items is
 * a small personal table.
 *
 * @param {import('postgres').Sql} sql
 * @param {{limit: number}} page
 */
export function taskItemsDriftPage(sql, { limit }) {
  return sql`
    SELECT t.id, t.xmin::text AS row_version,
           COALESCE(string_agg(c.id::text || ':' || c.xmin::text, ',' ORDER BY c.id), '') AS child_versions, t.user_id, t.content, t.description, t.completed_at, t.updated_at,
           COALESCE(array_agg(c.content ORDER BY c.created_at) FILTER (WHERE c.id IS NOT NULL),
                    ARRAY[]::text[]) AS subtasks
    FROM task_items t
    LEFT JOIN task_items c ON c.parent_id = t.id
    WHERE t.parent_id IS NULL AND t.kind = 'task'
      AND (t.search_indexed_at IS NULL
           OR t.search_indexed_at < t.updated_at
           OR EXISTS (SELECT 1 FROM task_items s
                      WHERE s.parent_id = t.id AND s.updated_at > t.search_indexed_at))
    GROUP BY t.id
    ORDER BY t.updated_at
    LIMIT ${limit}
  `;
}

/**
 * What the sweeps leave behind: how many rows still drift after a repair pass,
 * and the oldest change among them. Each predicate is the matching drift
 * page's, so the documents and messages counts use the same partial indexes.
 *
 * Messages carry no change time (see messagesDriftPage), so only their count
 * is meaningful: a row's created_at says when it arrived, not when a label or
 * flag change marked it for reindexing.
 *
 * @param {import('postgres').Sql} sql
 * @returns {Promise<{backlog: number}[]>}
 */
export function messagesDriftBacklog(sql) {
  return sql`
    SELECT count(*)::int AS backlog
    FROM messages
    WHERE search_indexed_at IS NULL
  `;
}

/**
 * @param {import('postgres').Sql} sql
 * @returns {Promise<{backlog: number, oldest: Date | null}[]>}
 */
export function documentsDriftBacklog(sql) {
  return sql`
    SELECT count(*)::int AS backlog, min(updated_at) AS oldest
    FROM documents
    WHERE search_indexed_at IS NULL OR search_indexed_at < updated_at
  `;
}

/**
 * The oldest change is the newer of the task's own edit and its latest
 * sub-task edit: a sub-task write drifts its parent (see taskItemsDriftPage),
 * and the parent's own updated_at could be months older than that write.
 *
 * @param {import('postgres').Sql} sql
 * @returns {Promise<{backlog: number, oldest: Date | null}[]>}
 */
export function taskItemsDriftBacklog(sql) {
  return sql`
    SELECT count(*)::int AS backlog,
           min(GREATEST(t.updated_at,
                        (SELECT max(s.updated_at) FROM task_items s WHERE s.parent_id = t.id))) AS oldest
    FROM task_items t
    WHERE t.parent_id IS NULL AND t.kind = 'task'
      AND (t.search_indexed_at IS NULL
           OR t.search_indexed_at < t.updated_at
           OR EXISTS (SELECT 1 FROM task_items s
                      WHERE s.parent_id = t.id AND s.updated_at > t.search_indexed_at))
  `;
}

/**
 * Ids from `ids` that still have a row. Compared as text so a leftover
 * search document whose id is not a UUID cannot fail the lookup and skip
 * the rest of the page. A row that still exists — including a soft-deleted
 * message, a sub-task, or a divider — is kept.
 *
 * @param {import('postgres').Sql} sql
 * @param {'documents' | 'messages' | 'task_items'} target
 * @param {string[]} ids
 */
export function existingSearchIds(sql, target, ids) {
  if (!ids.length) return Promise.resolve([]);
  if (target === 'documents') {
    return sql`SELECT id::text AS id FROM documents WHERE id::text = ANY(${ids})`;
  }
  if (target === 'task_items') {
    return sql`SELECT id::text AS id FROM task_items WHERE id::text = ANY(${ids})`;
  }
  return sql`SELECT id::text AS id FROM messages WHERE id::text = ANY(${ids})`;
}

export const PAGE_QUERIES = {
  documents: documentsPage,
  messages: messagesPage,
  task_items: taskItemsPage,
};
export const DRIFT_QUERIES = {
  documents: documentsDriftPage,
  messages: messagesDriftPage,
  task_items: taskItemsDriftPage,
};

/**
 * Stamps search_indexed_at = now() on every pushed id, so the drift sweep
 * (and a re-run of reindex-meili.js) sees these rows as already indexed.
 *
 * @param {import('postgres').Sql} sql
 * @param {'documents' | 'messages' | 'task_items'} target
 * @param {string[]} ids
 * @param {string[]} versions
 * @param {string[]} [childVersions]
 */
export function stampIndexed(sql, target, ids, versions, childVersions = []) {
  if (target === 'documents') {
    return sql`UPDATE documents t SET search_indexed_at = CASE WHEN t.xmin::text = v.row_version THEN now() ELSE NULL END FROM unnest(${ids}::uuid[], ${versions}::text[]) AS v(id, row_version) WHERE t.id = v.id`;
  }
  if (target === 'task_items') {
    return sql`UPDATE task_items t SET search_indexed_at = CASE WHEN t.xmin::text = v.row_version
        AND (SELECT COALESCE(string_agg(c.id::text || ':' || c.xmin::text, ',' ORDER BY c.id), '')
             FROM task_items c WHERE c.parent_id = t.id) = v.child_versions
      THEN now() ELSE NULL END
      FROM unnest(${ids}::uuid[], ${versions}::text[], ${childVersions}::text[]) AS v(id, row_version, child_versions)
      WHERE t.id = v.id`;
  }
  return sql`UPDATE messages t SET search_indexed_at = CASE WHEN t.xmin::text = v.row_version THEN now() ELSE NULL END FROM unnest(${ids}::uuid[], ${versions}::text[]) AS v(id, row_version) WHERE t.id = v.id`;
}
