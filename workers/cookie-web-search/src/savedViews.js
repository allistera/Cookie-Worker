import { compileMailQuery, parseMailQuery } from './mailQuery.js';
import { validId } from '../../../shared/pagination.js';

const NO_STORE = { 'Cache-Control': 'private, no-store' };
const SCOPES = new Set(['all', 'mail', 'documents', 'tasks', 'events', 'files']);
const FOLDERS = new Set(['all', 'inbox', 'sent', 'spam', 'snoozed', 'done']);
const MAX_VIEWS = 30;
const MAX_QUERY_LENGTH = 470;

/** @param {any} node @returns {boolean} */
function usesFolder(node) {
  if (node.type === 'filter') return node.key === 'in';
  if (node.type === 'not') return usesFolder(node.child);
  return Boolean(node.children?.some(usesFolder));
}

/**
 * Mail saved views accept the mail search language (mailQuery.js) with two
 * exceptions that keep a view honest. Search keeps an unknown key:value
 * token as words, which would make a persisted view appear to filter when
 * it does not, so a mail view refuses it. And the folder comes from the folder
 * selector: Cookie-Web runs a mail view as `(query) in:folder`.
 * Scoped pinned searches (`all`, `documents`, `tasks`, `events`, `files`)
 * accept any query that `GET /search` accepts, keeping unknown key:value
 * tokens (such as URLs or `re:`) as plain words.
 * @param {string} query
 * @param {string} [scope]
 * @returns {string | null} User-facing validation error.
 */
export function savedQueryError(query, scope = 'mail') {
  if (!query || query.length > MAX_QUERY_LENGTH)
    return `Enter a search query of 1–${MAX_QUERY_LENGTH} characters.`;
  const parsed = parseMailQuery(query);
  if (!parsed.ok) return parsed.error;
  if (!parsed.ast) return 'Enter search words or a supported filter.';
  if (scope === 'mail') {
    if (parsed.unknownOperators.length)
      return `${parsed.unknownOperators[0]} is not a supported saved-view operator.`;
    if (usesFolder(parsed.ast)) return 'Choose the folder with the folder selector, not in:.';
  }
  const compiled = compileMailQuery(parsed.ast);
  return compiled.ok ? null : compiled.error;
}

/** @param {unknown} stored */
function parseSavedViews(stored) {
  const value = /** @type {Record<string, any>} */ (
    stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {}
  );
  return {
    revision: Number.isSafeInteger(value.revision) && value.revision >= 0 ? value.revision : 0,
    views: Array.isArray(value.views) ? value.views : [],
  };
}

/** @param {unknown} body @returns {string | null} */
export function savedViewsError(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    return 'Invalid saved-view document.';
  const value = /** @type {Record<string, any>} */ (body);
  if (
    !Number.isSafeInteger(value.revision) ||
    value.revision < 0 ||
    value.revision >= Number.MAX_SAFE_INTEGER
  )
    return 'Invalid saved-view revision.';
  if (!Array.isArray(value.views) || value.views.length > MAX_VIEWS)
    return `Save at most ${MAX_VIEWS} views.`;
  const ids = new Set();
  const names = new Set();
  for (const view of value.views) {
    if (!view || typeof view !== 'object' || Array.isArray(view)) return 'Invalid saved view.';
    if (typeof view.id !== 'string' || !validId(view.id) || ids.has(view.id))
      return 'Each saved view needs a unique ID.';
    if (
      typeof view.name !== 'string' ||
      view.name !== view.name.trim() ||
      !view.name ||
      view.name.length > 60 ||
      [...view.name].some((char) => char.codePointAt(0) < 32 || char.codePointAt(0) === 127)
    )
      return 'View names must be 1–60 characters without control characters.';
    const normalizedName = view.name.toLocaleLowerCase();
    if (names.has(normalizedName)) return 'Saved-view names must be unique.';
    const scope = view.scope === undefined ? 'mail' : view.scope;
    if (typeof scope !== 'string' || !SCOPES.has(scope))
      return 'Choose a supported scope: All, Mail, Docs, Tasks, Events, or Files.';
    if (scope === 'mail' && (typeof view.folder !== 'string' || !FOLDERS.has(view.folder)))
      return 'Choose a supported folder: All mail, Inbox, Sent, Spam, Snoozed, or Done.';
    if (typeof view.query !== 'string' || view.query !== view.query.trim())
      return 'Enter a trimmed saved-view query.';
    const queryError = savedQueryError(view.query, scope);
    if (queryError) return queryError;
    ids.add(view.id);
    names.add(normalizedName);
  }
  return null;
}

/** @param {import('postgres').Sql} sql @param {string} userId */
export async function getSavedViews(sql, userId) {
  const [row] =
    await sql`SELECT prefs -> 'savedSearchViews' AS views FROM users WHERE id = ${userId}`;
  if (!row) return Response.json({ error: 'User not found' }, { status: 404, headers: NO_STORE });
  return Response.json(parseSavedViews(row.views), { headers: NO_STORE });
}

/** @param {import('postgres').Sql} sql @param {string} userId @param {unknown} body */
export async function putSavedViews(sql, userId, body) {
  const error = savedViewsError(body);
  if (error) return Response.json({ error }, { status: 400, headers: NO_STORE });
  const value =
    /** @type {{revision: number, views: {id: string, name: string, query: string, folder?: string, scope?: string}[]}} */ (
      body
    );
  const next = {
    revision: value.revision + 1,
    views: value.views.map(({ id, name, query, folder, scope }) =>
      !scope || scope === 'mail' ? { id, name, query, folder } : { id, name, query, scope },
    ),
  };
  const [saved] = await sql`
    UPDATE users
    SET prefs = jsonb_set(coalesce(prefs, '{}'::jsonb), '{savedSearchViews}', ${sql.json(next)}, true)
    WHERE id = ${userId}
      AND coalesce(prefs -> 'savedSearchViews' ->> 'revision', '0') = ${String(value.revision)}
    RETURNING prefs -> 'savedSearchViews' AS views
  `;
  if (saved) return Response.json(parseSavedViews(saved.views), { headers: NO_STORE });
  const [current] =
    await sql`SELECT prefs -> 'savedSearchViews' AS views FROM users WHERE id = ${userId}`;
  if (!current)
    return Response.json({ error: 'User not found' }, { status: 404, headers: NO_STORE });
  return Response.json(
    { error: 'Saved views changed in another session', current: parseSavedViews(current.views) },
    { status: 409, headers: NO_STORE },
  );
}
