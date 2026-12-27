/**
 * Creates or reuses a system label for a message's owner. Leaves any existing
 * non-system label with the same name untouched and returns null in that case
 * (or when the message no longer exists).
 *
 * @param {import('postgres').TransactionSql} tx
 * @param {string} messageId
 * @param {{name: string, color: string, description: string}} spec
 * @returns {Promise<string | null>}
 */
export async function ensureSystemLabel(tx, messageId, { name, color, description }) {
  const [label] = await tx`
    INSERT INTO labels (user_id, name, color, kind, description, auto_apply)
    SELECT m.user_id, ${name}, ${color}, 'system', ${description}, false
    FROM messages m WHERE m.id = ${messageId}
    ON CONFLICT (user_id, name) DO UPDATE
    SET auto_apply = false
    WHERE labels.kind = 'system'
    RETURNING id
  `;
  return label ? String(label.id) : null;
}
