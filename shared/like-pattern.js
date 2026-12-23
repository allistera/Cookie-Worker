// A search typed by a person, as the pattern for a case-insensitive
// "contains" match (`column ILIKE ${pattern}`).

export const MAX_SEARCH_LENGTH = 100;

/** @param {unknown} value */
export function searchText(value) {
  return (
    String(value ?? '')
      .trim()
      .slice(0, MAX_SEARCH_LENGTH) || null
  );
}

/**
 * The words are matched as typed: `%` and `_` are not wildcards, and the
 * backslash is LIKE's default escape. Null when there is nothing to search
 * for, so a query can treat an absent search as "everything".
 *
 * @param {unknown} value
 * @returns {string | null}
 */
export function containsPattern(value) {
  const text = searchText(value);
  return text ? `%${text.replace(/[\\%_]/g, '\\$&')}%` : null;
}
