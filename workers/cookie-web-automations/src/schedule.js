// When an automation runs. A trigger is stored in one of two shapes, both on
// chosen days of the week in a named time zone, so a wall-clock time stays
// where it is across a clock change:
//
//   {type: 'schedule', time: 'HH:MM', days, timeZone}
//     once a day, at that time.
//   {type: 'interval', intervalHours, startHour, endHour, days, timeZone}
//     on the hour, every intervalHours from startHour up to and including
//     endHour: 09:00, 11:00 ... for every 2 hours from 9 to 19.

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
const INTERVALS = [1, 2, 3, 4, 6, 12];

/**
 * @typedef {{type: 'schedule', time: string, days: string[], timeZone: string}} ScheduleTrigger
 * @typedef {{
 *   type: 'interval', intervalHours: number, startHour: number, endHour: number,
 *   days: string[], timeZone: string,
 * }} IntervalTrigger
 * @typedef {ScheduleTrigger | IntervalTrigger} Trigger
 */

/** A trigger the API cannot accept; the message is shown to the person. */
export class TriggerError extends Error {}

/** @type {Map<string, Intl.DateTimeFormat>} */
const formats = new Map();

/** @param {string} timeZone */
function zoneFormat(timeZone) {
  let format = formats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    formats.set(timeZone, format);
  }
  return format;
}

/**
 * The wall clock in a zone at an instant.
 *
 * @param {string} timeZone
 * @param {Date | number} instant
 */
function wallClock(timeZone, instant) {
  /** @type {Record<string, number>} */
  const parts = {};
  for (const part of zoneFormat(timeZone).formatToParts(instant)) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  }
  return parts;
}

/**
 * The calendar date in a zone at an instant, as YYYY-MM-DD.
 *
 * @param {string} timeZone
 * @param {Date} instant
 */
export function localDate(timeZone, instant) {
  const { year, month, day } = wallClock(timeZone, instant);
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/**
 * How far a zone's wall clock is ahead of UTC at an instant, in milliseconds.
 *
 * @param {string} timeZone
 * @param {number} instant A whole minute.
 */
function offsetAt(timeZone, instant) {
  const shown = wallClock(timeZone, instant);
  return Date.UTC(shown.year, shown.month - 1, shown.day, shown.hour, shown.minute) - instant;
}

/**
 * The instant a wall-clock time falls on in a zone.
 *
 * - A time that happens twice (the hour repeated in autumn) is its first
 *   occurrence.
 * - A time that never happens (inside the hour skipped in spring) is the
 *   instant the clocks jump: 02:30 on a day that goes from 02:00 straight to
 *   03:00 runs at 03:00.
 *
 * @param {string} timeZone
 * @param {number} year @param {number} month @param {number} day
 * @param {number} hour @param {number} minute
 */
function instantOf(timeZone, year, month, day, hour, minute) {
  const wanted = Date.UTC(year, month - 1, day, hour, minute);
  // The zone's offset a day either side of the time: the two that can apply
  // to it, however the zone sits against UTC, since clock changes are never
  // a day apart. Each gives a reading of the wall time; a reading is right
  // when the zone really has that offset at the instant it names.
  const offsets = [offsetAt(timeZone, wanted - DAY), offsetAt(timeZone, wanted + DAY)];
  const readings = offsets.map((offset) => wanted - offset);
  const real = readings.filter((instant, index) => offsetAt(timeZone, instant) === offsets[index]);
  // One for an ordinary time, two for a time that happens twice.
  if (real.length) return Math.min(...real);
  // Neither reading shows the wanted time, so the clocks skip it. The jump
  // lies between the two readings: find the first minute on its far side.
  let low = Math.min(...readings);
  let high = Math.max(...readings);
  const settled = offsetAt(timeZone, high);
  while (high - low > MINUTE) {
    const middle = low + Math.floor((high - low) / (2 * MINUTE)) * MINUTE;
    if (offsetAt(timeZone, middle) === settled) high = middle;
    else low = middle;
  }
  return high;
}

/** @param {unknown} value */
function isHour(value) {
  return Number.isInteger(value) && Number(value) >= 0 && Number(value) <= 23;
}

/**
 * Reads a trigger from a request body or a stored row, refusing anything
 * that is not a complete schedule of one of the two shapes.
 *
 * @param {any} input
 * @returns {Trigger}
 */
export function normalizeTrigger(input) {
  const type = input && typeof input === 'object' ? input.type : null;
  if (type !== 'schedule' && type !== 'interval') {
    throw new TriggerError('trigger must be a schedule');
  }
  if (type === 'schedule' && (typeof input.time !== 'string' || !TIME.test(input.time))) {
    throw new TriggerError('trigger.time must be a 24-hour HH:MM time');
  }
  if (type === 'interval') {
    if (!INTERVALS.includes(input.intervalHours)) {
      throw new TriggerError('trigger.intervalHours must be 1, 2, 3, 4, 6 or 12');
    }
    if (!isHour(input.startHour) || !isHour(input.endHour) || input.startHour > input.endHour) {
      throw new TriggerError(
        'trigger.startHour and trigger.endHour must be hours from 0 to 23, start first',
      );
    }
  }
  const days = Array.isArray(input.days) ? DAYS.filter((day) => input.days.includes(day)) : [];
  if (!days.length || days.length !== new Set(input.days).size) {
    throw new TriggerError(
      'trigger.days must list at least one of sun, mon, tue, wed, thu, fri, sat',
    );
  }
  const timeZone = typeof input.timeZone === 'string' ? input.timeZone.trim() : '';
  try {
    if (!timeZone || timeZone.length > 100) throw new RangeError('timeZone');
    zoneFormat(timeZone);
  } catch {
    throw new TriggerError('trigger.timeZone must be an IANA time zone such as Europe/London');
  }
  if (type === 'schedule') return { type, time: input.time, days, timeZone };
  return {
    type,
    intervalHours: input.intervalHours,
    startHour: input.startHour,
    endHour: input.endHour,
    days,
    timeZone,
  };
}

/**
 * The wall-clock times a trigger falls on within one day, earliest first.
 *
 * @param {Trigger} trigger
 * @returns {{hour: number, minute: number}[]}
 */
function timesOfDay(trigger) {
  if (trigger.type === 'schedule') {
    const [hour, minute] = trigger.time.split(':').map(Number);
    return [{ hour, minute }];
  }
  const times = [];
  for (let hour = trigger.startHour; hour <= trigger.endHour; hour += trigger.intervalHours) {
    times.push({ hour, minute: 0 });
  }
  return times;
}

/**
 * The first instant after `after` that the trigger falls on.
 *
 * @param {Trigger} trigger A normalised trigger.
 * @param {Date} after
 * @returns {Date}
 */
export function nextRunAt(trigger, after) {
  const times = timesOfDay(trigger);
  const start = wallClock(trigger.timeZone, after);
  // Today and the seven days after it: a schedule with one day whose times
  // have all passed today next falls a week on.
  for (let offset = 0; offset <= 7; offset += 1) {
    const date = new Date(Date.UTC(start.year, start.month - 1, start.day + offset));
    if (!trigger.days.includes(DAYS[date.getUTCDay()])) continue;
    for (const { hour, minute } of times) {
      const instant = instantOf(
        trigger.timeZone,
        date.getUTCFullYear(),
        date.getUTCMonth() + 1,
        date.getUTCDate(),
        hour,
        minute,
      );
      // Strictly after: an hour the clocks skip lands on the same instant as
      // the hour that follows it, and runs once.
      if (instant > after.getTime()) return new Date(instant);
    }
  }
  throw new RangeError('The trigger has no day to run on');
}
