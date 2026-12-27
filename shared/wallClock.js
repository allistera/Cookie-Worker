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

/**
 * @param {Date | number} instant
 * @param {string} timeZone
 */
export function wallClock(instant, timeZone) {
  const parts = wallClockParts(new Date(instant), timeZone);
  // Intl can print "24" for midnight in some runtimes despite h23.
  const hour = parts.hour === '24' ? '00' : parts.hour;
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${hour}:${parts.minute}`,
    seconds: Number(parts.second ?? 0),
  };
}

/**
 * The zone's UTC offset (ms) at an instant: the wall clock read as UTC minus
 * the instant itself.
 *
 * @param {number} instant
 * @param {string} timeZone
 */
function offsetAt(instant, timeZone) {
  const { date, time, seconds } = wallClock(instant, timeZone);
  const [year, month, day] = date.split('-').map(Number);
  const [hour, minute] = time.split(':').map(Number);
  return Date.UTC(year, month - 1, day, hour, minute, seconds) - instant;
}

/**
 * The instant at which the zone's clock reads `date` `time`. Resolves the
 * zone's offset twice so a wall-clock time just after a DST change still lands
 * on the right side of it.
 *
 * @param {string} date YYYY-MM-DD
 * @param {string} time HH:MM
 * @param {string} timeZone
 */
export function instantOf(date, time, timeZone) {
  const [year, month, day] = date.split('-').map(Number);
  const [hour, minute] = time.split(':').map(Number);
  const asUtc = Date.UTC(year, month - 1, day, hour, minute);
  let instant = asUtc - offsetAt(asUtc, timeZone);
  const offset = offsetAt(instant, timeZone);
  if (asUtc - offset !== instant) instant = asUtc - offset;
  return new Date(instant);
}
