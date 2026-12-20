// Reading the wall clock in an IANA time zone: the one Intl formatter the
// Workers use for it (en-CA, so dates come out YYYY-MM-DD; 24-hour; seconds
// included), built once per zone. Each caller shapes the parts itself —
// googleCalendar.js, availabilityTime.js, calendarInvitation.js,
// schedule.js (automations) and todoistSync.js read them differently.

// Zones are a small set in practice, but some come from outside (an
// invitation's TZID, a person's setting), so the cache is bounded.
const MAX_CACHED_ZONES = 200;

/** @type {Map<string, Intl.DateTimeFormat>} */
const formatters = new Map();

/**
 * The formatter for a zone. Throws a RangeError for a zone this runtime does
 * not know, so it doubles as a validity check.
 *
 * @param {string} timeZone
 */
export function zoneFormatter(timeZone) {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    if (formatters.size >= MAX_CACHED_ZONES) formatters.clear();
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

/**
 * The wall clock in a zone at an instant, as the formatter prints each part:
 * zero-padded strings (year, month, day, hour, minute, second).
 *
 * @param {Date | number} instant
 * @param {string} timeZone
 * @returns {Record<string, string>}
 */
export function wallClockParts(instant, timeZone) {
  /** @type {Record<string, string>} */
  const parts = {};
  for (const part of zoneFormatter(timeZone).formatToParts(instant)) {
    if (part.type !== 'literal') parts[part.type] = part.value;
  }
  return parts;
}
