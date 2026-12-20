// A document's properties: the custom fields shown in the panel under its
// title, stored as an ordered list of { id, name, type, value } in
// documents.properties. The list is replaced whole on every save, so one
// malformed entry refuses the save rather than being dropped: silently
// losing a field the user can see would be worse than the error.

export const MAX_DOCUMENT_PROPERTIES = 30;
const MAX_PROPERTY_NAME_LENGTH = 60;
const MAX_PROPERTY_TEXT_LENGTH = 2000;
const MAX_PROPERTY_LIST_ITEMS = 20;
const MAX_PROPERTY_LIST_ITEM_LENGTH = 100;

// The id is made by the client and only has to tell a document's rows apart.
const PROPERTY_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const COLOR_RE = /^#[0-9a-f]{6}$/;

// Returned by a value check for "not a valid value of this type". null is a
// real value (an empty number or date), so it cannot be the signal.
const INVALID = Symbol('invalid');

/** @param {any} value */
function isRealDate(value) {
  if (typeof value !== 'string') return false;
  const match = DATE_RE.exec(value);
  if (!match) return false;
  const [year, month, day] = match.slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  // Date.UTC rolls 30 February over into March; a real date comes back as
  // itself.
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

/** @param {any} value */
function cleanList(value) {
  if (!Array.isArray(value) || value.length > MAX_PROPERTY_LIST_ITEMS) return INVALID;
  const items = [];
  for (const candidate of value) {
    if (typeof candidate !== 'string') return INVALID;
    const item = candidate.trim();
    if (!item || item.length > MAX_PROPERTY_LIST_ITEM_LENGTH) return INVALID;
    items.push(item);
  }
  return items;
}

/** @type {Record<string, (value: any) => any>} */
const VALUE_CHECKS = {
  text: (value) =>
    typeof value === 'string' && value.length <= MAX_PROPERTY_TEXT_LENGTH ? value : INVALID,
  number: (value) =>
    value === null || (typeof value === 'number' && Number.isFinite(value)) ? value : INVALID,
  date: (value) => (value === null || isRealDate(value) ? value : INVALID),
  checkbox: (value) => (typeof value === 'boolean' ? value : INVALID),
  list: cleanList,
};

/**
 * The properties as they will be stored, or null when any part of the input
 * is not a valid property list.
 *
 * @param {any} value
 * @returns {{id: string, name: string, type: string, value: any}[] | null}
 */
export function normalizeDocumentProperties(value) {
  if (!Array.isArray(value) || value.length > MAX_DOCUMENT_PROPERTIES) return null;
  const properties = [];
  const ids = new Set();
  for (const candidate of value) {
    if (Object(candidate) !== candidate || Array.isArray(candidate)) return null;
    const { id, name, type } = candidate;
    if (typeof id !== 'string' || !PROPERTY_ID_RE.test(id) || ids.has(id)) return null;
    if (typeof name !== 'string') return null;
    const cleanName = name.trim();
    if (cleanName.length > MAX_PROPERTY_NAME_LENGTH) return null;
    if (typeof type !== 'string' || !Object.hasOwn(VALUE_CHECKS, type)) return null;
    const cleanValue = VALUE_CHECKS[type](candidate.value);
    if (cleanValue === INVALID) return null;
    ids.add(id);
    properties.push({ id, name: cleanName, type, value: cleanValue });
  }
  return properties;
}

/**
 * A background or tag colour: null clears it, a `#rrggbb` hex is stored in
 * lower case, and undefined means the input is neither.
 *
 * @param {any} value
 * @returns {string | null | undefined}
 */
export function normalizeDocumentColor(value) {
  if (value === null) return null;
  if (typeof value !== 'string') return undefined;
  const color = value.trim().toLowerCase();
  return COLOR_RE.test(color) ? color : undefined;
}
