// A document tag's look: an icon and a colour, set once per tag and shown
// wherever the tag is. Tags themselves stay plain names on each document
// (documents.tags); this is only what to draw beside the name.

import { normalizeDocumentColor } from './documentProperties.js';
import { normalizeDocumentTag } from './documentTags.js';
import { cleanEmoji } from './documents.js';

/**
 * PATCH /documents with kind: 'tag' — { name, icon?, color? }. A key that is
 * absent is left as it is; null clears it. A style that ends with neither an
 * icon nor a colour is removed, since it would say nothing.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 */
export async function updateTagStyle(sql, userId, body) {
  const name = normalizeDocumentTag(body?.name);
  if (!name) return Response.json({ error: 'name must be a valid document tag' }, { status: 400 });

  const hasIcon = Object.hasOwn(body, 'icon');
  const hasColor = Object.hasOwn(body, 'color');
  /** @type {string | null} */
  let icon = null;
  if (hasIcon && body.icon !== null) {
    icon = cleanEmoji(body.icon) || null;
    if (!icon) {
      return Response.json(
        { error: 'icon must be an emoji, an ms:<icon_name> icon or null' },
        { status: 400 },
      );
    }
  }
  const color = hasColor ? normalizeDocumentColor(body.color) : null;
  if (color === undefined) {
    return Response.json(
      { error: 'color must be a hex colour such as #1a73e8 or null' },
      { status: 400 },
    );
  }
  if (!hasIcon && !hasColor) return Response.json({ error: 'Nothing to update' }, { status: 400 });

  // The stored row is read before it is written, because the two halves of a
  // style are set separately: sending only a colour must keep the icon, and
  // the table refuses a row holding neither. An icon and a colour chosen one
  // after the other can arrive together, and a row lock would not hold the
  // second back while the tag has no row yet, so the saves of one user's tag
  // are serialised on a lock of their own.
  const tag = await sql.begin(async (/** @type {import('postgres').TransactionSql<any>} */ sql) => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`document-tag-style:${userId}:${name}`}, 0))`;
    const [stored] = await sql`
      SELECT icon, color FROM document_tag_styles
      WHERE user_id = ${userId} AND tag = ${name}
    `;
    const nextIcon = hasIcon ? icon : (stored?.icon ?? null);
    const nextColor = hasColor ? color : (stored?.color ?? null);
    if (nextIcon === null && nextColor === null) {
      await sql`DELETE FROM document_tag_styles WHERE user_id = ${userId} AND tag = ${name}`;
      return { name, icon: null, color: null };
    }
    const [saved] = await sql`
      INSERT INTO document_tag_styles AS s (user_id, tag, icon, color)
      VALUES (${userId}, ${name}, ${nextIcon}, ${nextColor})
      ON CONFLICT (user_id, tag) DO UPDATE
        SET icon = EXCLUDED.icon, color = EXCLUDED.color, updated_at = now()
      RETURNING s.tag AS name, s.icon, s.color
    `;
    return saved;
  });
  return Response.json({ tag });
}
