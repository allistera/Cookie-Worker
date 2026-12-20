// Labels and the Category on a message: POST /messages actions add_label,
// remove_label (one message or a batch), update_labels and set_category.
// postMessage (messages.js) validates the message id and dispatches here.

import { validId } from '../../../shared/pagination.js';

/**
 * Every column a message's Meilisearch document is built from lives on
 * `messages` or in its label set, so both handlers below that change one have
 * to invalidate the index. They do it two ways: `search_indexed_at = NULL`
 * marks the row as drifted for the background sweep (the safety net that
 * repairs the row even if nothing else runs), and `onMessageChanged` lets the
 * Worker fire a best-effort sync straight away. The callback is injected
 * rather than called directly so the handlers stay pure — the ExecutionContext
 * and the sync's own database client belong to worker.js.
 *
 * @typedef {{ onMessageChanged?: (messageId: string) => void, onMessagesChanged?: (messageIds: string[]) => void }} ReindexDeps
 */

/**
 * Apply or remove one of the caller's user labels on a message they own.
 * Both the message and the label are ownership-checked before the join row
 * changes, and the message's full label set is returned so the reader can
 * resync its pills. add_label is idempotent (ON CONFLICT DO NOTHING).
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {string} messageId
 * @param {'add_label' | 'remove_label'} action
 * @param {any} rawLabelId
 * @param {ReindexDeps} deps
 */
export async function mutateMessageLabel(sql, userId, messageId, action, rawLabelId, deps) {
  const labelId = validId(rawLabelId) ? String(rawLabelId) : null;
  if (!labelId) {
    return Response.json({ error: 'A valid label_id is required' }, { status: 400 });
  }

  // Run the ownership-scoped mutation first; use RETURNING so we know whether
  // it actually changed a row. If it didn't, we fall back to an explicit
  // ownership check to return the right 404. This closes the race where an
  // ownership change between a parallel check and the mutation could make the
  // response claim success when nothing happened.
  //
  // The drift mark shares the mutation's transaction (the same idiom labels.js
  // uses for renames/deletes). The mark touches `messages`, not
  // `message_labels`, so it cannot ride along on the mutation the way
  // patchMessage's does — and running it afterwards on its own would let a
  // failed mark turn an already-committed label change into a 500, or leave the
  // row drifted with neither a mark nor a sync if the isolate went away between
  // the two. In one transaction they both land or neither does.
  const changed = await sql.begin(async (tx) => {
    const mutationResult =
      action === 'add_label'
        ? await tx`
            INSERT INTO message_labels (message_id, label_id)
            SELECT ${messageId}, ${labelId}
            WHERE EXISTS (
              SELECT 1 FROM messages m WHERE m.id = ${messageId} AND m.user_id = ${userId}
            ) AND EXISTS (
              SELECT 1 FROM labels l WHERE l.id = ${labelId} AND l.user_id = ${userId} AND l.kind = 'user'
            )
            ON CONFLICT DO NOTHING
            RETURNING label_id
          `
        : await tx`
            DELETE FROM message_labels
            WHERE message_id = ${messageId} AND label_id = ${labelId}
              AND EXISTS (
                SELECT 1 FROM messages m WHERE m.id = ${messageId} AND m.user_id = ${userId}
              ) AND EXISTS (
                SELECT 1 FROM labels l WHERE l.id = ${labelId} AND l.user_id = ${userId} AND l.kind = 'user'
              )
            RETURNING label_id
          `;
    if (mutationResult.length === 0) return false;
    await tx`UPDATE messages SET search_indexed_at = NULL WHERE id = ${messageId}`;
    return true;
  });
  if (!changed) {
    const [owns] = await sql`
      SELECT
        EXISTS (
          SELECT 1 FROM messages m WHERE m.id = ${messageId} AND m.user_id = ${userId}
        ) AS message,
        EXISTS (
          SELECT 1 FROM labels l WHERE l.id = ${labelId} AND l.user_id = ${userId} AND l.kind = 'user'
        ) AS label
    `;
    if (!owns?.message) {
      return Response.json({ error: 'Message not found' }, { status: 404 });
    }
    if (!owns?.label) {
      return Response.json({ error: 'Label not found' }, { status: 404 });
    }
    // Both exist but the mutation was a no-op (duplicate add or removing a
    // non-existent join) — return the current label set, which is idempotent.
    // The document is unchanged, so there is nothing to reindex.
  }

  // Return the same {name, color, kind} shape the labels list endpoint uses.
  const labels = await sql`
    SELECT l.name, l.color, l.kind
    FROM message_labels ml
    JOIN labels l ON l.id = ml.label_id
    WHERE ml.message_id = ${messageId}
    ORDER BY l.name
  `;
  if (changed) deps.onMessageChanged?.(messageId);
  return Response.json({ labels });
}

const MAX_LABELS_PER_UPDATE = 20;
const MAX_MESSAGES_PER_UPDATE = 100;

export async function updateMessageLabelBatch(sql, userId, messageIds, action, rawLabelId, deps) {
  const ids = [...new Set(Array.isArray(messageIds) ? messageIds.map(String) : [])];
  const labelId = validId(rawLabelId) ? String(rawLabelId) : null;
  if (
    !ids.length ||
    ids.length > MAX_MESSAGES_PER_UPDATE ||
    ids.some((id) => !validId(id)) ||
    !labelId
  ) {
    return Response.json(
      { error: 'ids (max 100) and a valid label_id are required' },
      { status: 400 },
    );
  }
  const changed = await sql.begin(async (tx) => {
    const [label] =
      await tx`SELECT id FROM labels WHERE id = ${labelId} AND user_id = ${userId} AND kind = 'user'`;
    if (!label) return null;
    const rows =
      action === 'add_label'
        ? await tx`
          INSERT INTO message_labels (message_id, label_id)
          SELECT m.id, ${labelId} FROM messages m
          WHERE m.id = ANY(${ids}::uuid[]) AND m.user_id = ${userId} AND NOT m.is_deleted
          ON CONFLICT DO NOTHING RETURNING message_id
        `
        : await tx`
          DELETE FROM message_labels ml USING messages m
          WHERE ml.message_id = m.id AND ml.label_id = ${labelId}
            AND m.id = ANY(${ids}::uuid[]) AND m.user_id = ${userId}
          RETURNING ml.message_id
        `;
    const changedIds = rows.map((row) => String(row.message_id));
    if (changedIds.length)
      await tx`UPDATE messages SET search_indexed_at = NULL WHERE id = ANY(${changedIds}::uuid[])`;
    return changedIds;
  });
  if (changed === null) return Response.json({ error: 'Label not found' }, { status: 404 });
  if (changed.length) deps.onMessagesChanged?.(changed);
  return Response.json({ updated: changed.length, ids: changed });
}

/** @param {any} value */
function validIdList(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_LABELS_PER_UPDATE) return null;
  if (!value.every((entry) => validId(entry))) return null;
  return [...new Set(value.map(String))];
}

/**
 * Add and remove several user labels on one owned message in a single
 * transaction, with one search-drift mark and one reindex for the lot.
 * cookie-mcp's cookie_update_message uses it so a multi-label change is one
 * request rather than one per label. Like add_label/remove_label it is
 * idempotent: labels already attached, or already absent, are left alone.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {string} messageId
 * @param {any} rawAdd
 * @param {any} rawRemove
 * @param {ReindexDeps} deps
 */
export async function updateMessageLabels(sql, userId, messageId, rawAdd, rawRemove, deps) {
  const addIds = validIdList(rawAdd);
  const removeIds = validIdList(rawRemove);
  if (!addIds || !removeIds || addIds.length + removeIds.length === 0) {
    return Response.json(
      {
        error: `add_label_ids or remove_label_ids (max ${MAX_LABELS_PER_UPDATE} valid ids each) is required`,
      },
      { status: 400 },
    );
  }

  const outcome = await sql.begin(async (tx) => {
    const [owned] = await tx`
      SELECT
        EXISTS (
          SELECT 1 FROM messages m WHERE m.id = ${messageId} AND m.user_id = ${userId}
        ) AS message,
        (
          SELECT count(*)::int FROM labels l
          WHERE l.id = ANY(${addIds}::uuid[]) AND l.user_id = ${userId} AND l.kind = 'user'
        ) AS labels,
        (
          SELECT count(*)::int FROM labels l
          WHERE l.id = ANY(${removeIds}::uuid[]) AND l.user_id = ${userId} AND l.kind = 'user'
        ) AS remove_labels
    `;
    if (!owned?.message) return { error: 'Message not found' };
    // Checked before any write so a bad id changes nothing. System labels
    // carry a verdict and are neither added nor removed here.
    if (owned.labels !== addIds.length || owned.remove_labels !== removeIds.length) {
      return { error: 'Label not found' };
    }

    const added = addIds.length
      ? await tx`
          INSERT INTO message_labels (message_id, label_id)
          SELECT ${messageId}, label_id FROM unnest(${addIds}::uuid[]) AS label_id
          ON CONFLICT DO NOTHING
          RETURNING label_id
        `
      : [];
    const removed = removeIds.length
      ? await tx`
          DELETE FROM message_labels
          WHERE message_id = ${messageId} AND label_id = ANY(${removeIds}::uuid[])
          RETURNING label_id
        `
      : [];
    const changed = added.length + removed.length > 0;
    if (changed) {
      await tx`UPDATE messages SET search_indexed_at = NULL WHERE id = ${messageId}`;
    }
    return { changed };
  });
  if (outcome.error) return Response.json({ error: outcome.error }, { status: 404 });

  const labels = await sql`
    SELECT l.name, l.color, l.kind
    FROM message_labels ml
    JOIN labels l ON l.id = ml.label_id
    WHERE ml.message_id = ${messageId}
    ORDER BY l.name
  `;
  if (outcome.changed) deps.onMessageChanged?.(messageId);
  return Response.json({ labels });
}

/**
 * Replace or clear the one Category attached to an owned message. Categories
 * are deliberately not part of the Meilisearch document, so this updates the
 * message row (which also emits the normal Realtime inbox ping) without
 * scheduling an unnecessary search reindex.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {string} messageId
 * @param {any} rawCategoryId
 */
export async function setMessageCategory(sql, userId, messageId, rawCategoryId) {
  const clearing = rawCategoryId === null;
  const categoryId = validId(rawCategoryId) ? String(rawCategoryId) : null;
  if (!clearing && !categoryId) {
    return Response.json({ error: 'category_id must be a valid UUID or null' }, { status: 400 });
  }

  const changed = categoryId
    ? await sql`
        UPDATE messages m
        SET category_id = ${categoryId}
        WHERE m.id = ${messageId} AND m.user_id = ${userId} AND NOT m.is_deleted
          AND m.category_id IS DISTINCT FROM ${categoryId}
          AND EXISTS (
            SELECT 1 FROM email_categories c
            WHERE c.id = ${categoryId} AND c.user_id = ${userId}
          )
        RETURNING m.id
      `
    : await sql`
        UPDATE messages m
        SET category_id = NULL
        WHERE m.id = ${messageId} AND m.user_id = ${userId} AND NOT m.is_deleted
          AND m.category_id IS NOT NULL
        RETURNING m.id
      `;

  if (changed.length === 0) {
    const [owns] = categoryId
      ? await sql`
          SELECT
            EXISTS (
              SELECT 1 FROM messages m
              WHERE m.id = ${messageId} AND m.user_id = ${userId} AND NOT m.is_deleted
            ) AS message,
            EXISTS (
              SELECT 1 FROM email_categories c
              WHERE c.id = ${categoryId} AND c.user_id = ${userId}
            ) AS category
        `
      : await sql`
          SELECT
            EXISTS (
              SELECT 1 FROM messages m
              WHERE m.id = ${messageId} AND m.user_id = ${userId} AND NOT m.is_deleted
            ) AS message,
            true AS category
        `;
    if (!owns?.message) {
      return Response.json({ error: 'Message not found' }, { status: 404 });
    }
    if (!owns?.category) {
      return Response.json({ error: 'Category not found' }, { status: 404 });
    }
  }

  const [category] = await sql`
    SELECT c.id, c.name, c.color
    FROM messages m
    JOIN email_categories c ON c.id = m.category_id AND c.user_id = m.user_id
    WHERE m.id = ${messageId} AND m.user_id = ${userId} AND NOT m.is_deleted
  `;
  return Response.json({ category: category ?? null });
}
