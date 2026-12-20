// Small input-cleaning helpers the Workers' handlers share.

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Whether `value` is a YYYY-MM-DD string naming a real calendar day
 * ('2025-02-30' is not one). Anything but a string is refused.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isCalendarDate(value) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/**
 * A string trimmed and cut to `max` characters, '' when nothing is left, or
 * null when `value` is not a string.
 *
 * @param {any} value
 * @param {number} max
 * @returns {string | null}
 */
export function trimText(value, max) {
  if (!(value?.trim instanceof Function)) return null;
  return value.trim().slice(0, max);
}

/**
 * trimText, except that nothing left is null too.
 *
 * @param {any} value
 * @param {number} max
 * @returns {string | null}
 */
export function cleanText(value, max) {
  return trimText(value, max) || null;
}
