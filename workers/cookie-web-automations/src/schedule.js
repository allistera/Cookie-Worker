// When an automation runs. A trigger is a cron expression read in a named
// time zone, so a wall-clock time stays where it is across a clock change:
//
//   {type: 'cron', expression: 'minute hour day-of-month month day-of-week',
//    timeZone}
//
// The five fields are standard cron: a number, a range (9-17), a list
// (1,15), a step (*/2, 9-17/2) or *. Days of the week are 0 to 7 (0 and 7
// are Sunday) or sun to sat. When both day fields are restricted a day
// matching either one runs, as cron has it. The minute is a single number:
// every run asks a model to do the work, so an automation runs at most once
// an hour.
//
// The two shapes this Worker stored before cron are still read, as the cron
// expression they amount to:
//
//   {type: 'schedule', time: 'HH:MM', days, timeZone}
//   {type: 'interval', intervalHours, startHour, endHour, days, timeZone}

import { zoneFormatter } from '../../../shared/wallClock.js';

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_EXPRESSION_LENGTH = 100;
export const MAX_CHAIN_DEPTH = 5;

/**
 * @typedef {{type: 'cron', expression: string, timeZone: string}} CronTrigger
 * @typedef {{type: 'event', event: 'email_received', timeZone: string, from?: string, subject?: string, label?: string}} EmailEventTrigger
 * @typedef {{type: 'event', event: 'automation_succeeded', sourceAutomationId: string, timeZone: string}} ChainEventTrigger
 * @typedef {EmailEventTrigger | ChainEventTrigger} EventTrigger
 * @typedef {CronTrigger | EventTrigger} Trigger
 * @typedef {{
 *   minute: number, hours: number[], daysOfMonth: Set<number>, months: Set<number>,
 *   daysOfWeek: Set<number>, anyDayOfMonth: boolean, anyDayOfWeek: boolean,
 * }} Cron
 */

const EVENT_TYPES = new Set(['email_received', 'automation_succeeded']);
const MAX_FILTER_LENGTH = 200;
const MAX_LABEL_FILTER_LENGTH = 100;

/** @param {unknown} trigger @returns {trigger is EventTrigger} */
export function isEventTrigger(trigger) {
  return Boolean(
    trigger && typeof trigger === 'object' && /** @type {any} */ (trigger).type === 'event',
  );
}

/** @param {unknown} trigger @returns {trigger is ChainEventTrigger} */
export function isChainTrigger(trigger) {
  return isEventTrigger(trigger) && trigger.event === 'automation_succeeded';
}

/** @param {unknown} value @param {number} max */
function cleanFilter(value, max) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.replaceAll('\0', '').trim();
  if (!trimmed) return undefined;
  if (trimmed.length > max)
    throw new TriggerError(`Event filter must be at most ${max} characters`);
  return trimmed;
}

/** A trigger the API cannot accept; the message is shown to the person. */
export class TriggerError extends Error {}

/**
 * The wall clock in a zone at an instant.
 *
 * @param {string} timeZone
 * @param {Date | number} instant
 */
function wallClock(timeZone, instant) {
  /** @type {Record<string, number>} */
  const parts = {};
  for (const part of zoneFormatter(timeZone).formatToParts(instant)) {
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

/**
 * The numbers one cron field names, in order.
 *
 * @param {string} field
 * @param {string} name What the field is called in a refusal.
 * @param {number} min @param {number} max
 * @param {readonly string[]} [words] Names for the values from `min` up.
 * @returns {number[]}
 */
function fieldValues(field, name, min, max, words = []) {
  const refuse = () => new TriggerError(`The ${name} "${field}" is not a cron value`);
  /** @param {string} text */
  const number = (text) => {
    const word = words.indexOf(text);
    if (word !== -1) return min + word;
    if (!/^\d{1,2}$/.test(text)) throw refuse();
    return Number(text);
  };
  /** @type {Set<number>} */
  const values = new Set();
  for (const part of field.split(',')) {
    const [range, stepText, ...rest] = part.split('/');
    if (rest.length || stepText === '') throw refuse();
    const step = stepText === undefined ? 1 : number(stepText);
    let low = min;
    let high = max;
    if (range !== '*') {
      const ends = range.split('-');
      if (ends.length > 2) throw refuse();
      low = number(ends[0]);
      // A lone number with a step runs from it to the end: 9/2 is 9-23/2.
      high = ends.length === 2 ? number(ends[1]) : stepText === undefined ? low : max;
    }
    if (step < 1 || low < min || high > max || low > high) throw refuse();
    for (let value = low; value <= high; value += step) values.add(value);
  }
  return [...values].sort((a, b) => a - b);
}

/**
 * Reads a five-field cron expression.
 *
 * @param {string} expression
 * @returns {Cron}
 */
function parseCron(expression) {
  const fields = expression.split(' ');
  if (fields.length !== 5) {
    throw new TriggerError(
      'A schedule is five cron fields: minute, hour, day of month, month and day of week',
    );
  }
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields;
  if (!/^\d{1,2}$/.test(minute) || Number(minute) > 59) {
    throw new TriggerError(
      'The minute must be one number from 0 to 59: an automation runs at most once an hour',
    );
  }
  return {
    minute: Number(minute),
    hours: fieldValues(hour, 'hour', 0, 23),
    daysOfMonth: new Set(fieldValues(dayOfMonth, 'day of the month', 1, 31)),
    months: new Set(fieldValues(month, 'month', 1, 12)),
    // 7 is Sunday too.
    daysOfWeek: new Set(
      fieldValues(dayOfWeek, 'day of the week', 0, 7, DAYS).map((day) => day % 7),
    ),
    anyDayOfMonth: dayOfMonth.startsWith('*'),
    anyDayOfWeek: dayOfWeek.startsWith('*'),
  };
}

/**
 * The cron expression one of the two earlier trigger shapes amounts to, or
 * null when it is not a complete one.
 *
 * @param {any} input
 * @returns {string | null}
 */
function earlierShape(input) {
  const days = Array.isArray(input.days) ? DAYS.filter((day) => input.days.includes(day)) : [];
  if (!days.length) return null;
  const on = days.length === DAYS.length ? '*' : days.map((day) => DAYS.indexOf(day)).join(',');
  if (input.type === 'schedule') {
    const time = typeof input.time === 'string' ? TIME.exec(input.time) : null;
    return time ? `${Number(time[2])} ${Number(time[1])} * * ${on}` : null;
  }
  const { intervalHours, startHour, endHour } = input;
  if (![intervalHours, startHour, endHour].every(Number.isInteger)) return null;
  const hours = `${startHour}-${endHour}${intervalHours > 1 ? `/${intervalHours}` : ''}`;
  return `0 ${hours} * * ${on}`;
}

// Any instant: whether an expression ever runs does not depend on when it is
// asked.
const EPOCH = new Date(0);

/**
 * Reads a trigger from a request body or a stored row, refusing anything
 * that is not a cron expression that runs at some time.
 *
 * @param {any} input
 * @returns {Trigger}
 */
export function normalizeTrigger(input) {
  const type = input && typeof input === 'object' ? input.type : null;
  if (type === 'event') {
    const timeZone = typeof input.timeZone === 'string' ? input.timeZone.trim() : '';
    try {
      if (!timeZone || timeZone.length > 100) throw new RangeError('timeZone');
      zoneFormatter(timeZone);
    } catch {
      throw new TriggerError('trigger.timeZone must be an IANA time zone such as Europe/London');
    }
    const event = typeof input.event === 'string' ? input.event.trim() : '';
    if (!EVENT_TYPES.has(event)) {
      throw new TriggerError('trigger.event must be email_received or automation_succeeded');
    }
    if (event === 'automation_succeeded') {
      const sourceAutomationId =
        typeof input.sourceAutomationId === 'string' ? input.sourceAutomationId.trim() : '';
      if (!UUID.test(sourceAutomationId)) {
        throw new TriggerError('Choose the automation that triggers this one');
      }
      /** @type {ChainEventTrigger} */
      const trigger = {
        type: 'event',
        event: 'automation_succeeded',
        sourceAutomationId,
        timeZone,
      };
      return trigger;
    }
    const from = cleanFilter(input.from, MAX_FILTER_LENGTH);
    const subject = cleanFilter(input.subject, MAX_FILTER_LENGTH);
    const label = cleanFilter(input.label, MAX_LABEL_FILTER_LENGTH);
    /** @type {EmailEventTrigger} */
    const trigger = {
      type: 'event',
      event: 'email_received',
      timeZone,
      ...(from ? { from } : {}),
      ...(subject ? { subject } : {}),
      ...(label ? { label } : {}),
    };
    return trigger;
  }

  /** @type {string | null} */
  let expression = null;
  if (type === 'cron' && typeof input.expression === 'string') {
    expression = input.expression.trim().toLowerCase().split(/\s+/).join(' ');
  } else if (type === 'schedule' || type === 'interval') {
    expression = earlierShape(input);
  }
  if (!expression || expression.length > MAX_EXPRESSION_LENGTH) {
    throw new TriggerError('trigger must be a cron schedule');
  }
  const timeZone = typeof input.timeZone === 'string' ? input.timeZone.trim() : '';
  try {
    if (!timeZone || timeZone.length > 100) throw new RangeError('timeZone');
    zoneFormatter(timeZone);
  } catch {
    throw new TriggerError('trigger.timeZone must be an IANA time zone such as Europe/London');
  }
  /** @type {CronTrigger} */
  const trigger = { type: 'cron', expression, timeZone };
  // Parsed here, and run forward once, so a schedule that never falls on a
  // real date (30 February) is refused when it is saved.
  nextRunAt(trigger, EPOCH);
  return trigger;
}

// Far enough to reach 29 February from any day.
const DAYS_AHEAD = 8 * 366;

/**
 * The first instant after `after` that the trigger falls on.
 *
 * @param {Trigger} trigger A normalised trigger.
 * @param {Date} after
 * @returns {Date}
 */
export function nextRunAt(trigger, after) {
  if (isEventTrigger(trigger)) {
    throw new TriggerError('Event triggers do not have a scheduled next run time');
  }
  const cron = parseCron(trigger.expression);
  const start = wallClock(trigger.timeZone, after);
  for (let offset = 0; offset <= DAYS_AHEAD; offset += 1) {
    const date = new Date(Date.UTC(start.year, start.month - 1, start.day + offset));
    if (!cron.months.has(date.getUTCMonth() + 1)) continue;
    const dayOfMonth = cron.daysOfMonth.has(date.getUTCDate());
    const dayOfWeek = cron.daysOfWeek.has(date.getUTCDay());
    // Cron's rule: with both day fields restricted, either one is enough.
    const runs =
      cron.anyDayOfMonth || cron.anyDayOfWeek ? dayOfMonth && dayOfWeek : dayOfMonth || dayOfWeek;
    if (!runs) continue;
    for (const hour of cron.hours) {
      const instant = instantOf(
        trigger.timeZone,
        date.getUTCFullYear(),
        date.getUTCMonth() + 1,
        date.getUTCDate(),
        hour,
        cron.minute,
      );
      // Strictly after: an hour the clocks skip lands on the same instant as
      // the hour that follows it, and runs once.
      if (instant > after.getTime()) return new Date(instant);
    }
  }
  throw new TriggerError('That schedule never falls on a real date');
}
