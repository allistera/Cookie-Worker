import { validTimeZone, wallClock } from '../../availabilityTime.js';
import { parseRecurrenceRule } from '../../recurrence.js';
import * as z from 'zod';
import { ToolInputError } from '../results.js';
import { provided, READ_ONLY } from './common.js';

const MAX_SPAN_DAYS = 1095;
const MAX_AVAILABILITY_SPAN_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Google Calendar ids (cookie-web-calendar/src/googleCalendar.js):
// `google:<calendarId>` and `google:<calendarId>:<eventId>`, the latter with
// an `@YYYY-MM-DD` suffix on the second and later rows of a multi-day
// all-day event.
const GOOGLE_ID = /^google:/;
const GOOGLE_ALL_DAY_ROW = /@\d{4}-\d{2}-\d{2}$/;

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const OCCURRENCE_ID = /^[^:]+:(\d{4}-\d{2}-\d{2})$/;
const REPEATS = /** @type {const} */ (['none', 'daily', 'weekly', 'monthly', 'yearly']);
const WEEKDAYS = /** @type {const} */ (['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']);
const TONES = /** @type {const} */ (['default', 'dark', 'conflict', 'accepted', 'suggested']);

const TIMES =
  'Times are local wall-clock times with no timezone. ' +
  'Edits and deletes default to the whole series. For just one date, pass scope occurrence and the original occurrence id. ' +
  'Google Calendar events (ids starting with google:) need timeZone, repeat none, and are ' +
  'edited one occurrence at a time. For a Google all-day row with an @date suffix, use seriesId and seriesDate for the event start.';

const timeZone = z
  .string()
  .min(1)
  .max(100)
  .optional()
  .describe(
    'IANA time zone the times are in (e.g. Europe/London). Required for Google Calendar ' +
      'events and calendars (ids starting with google:); stored calendars ignore it.',
  );

/** @param {string | undefined} id */
const isGoogleId = (id) => GOOGLE_ID.test(id ?? '');

/** @param {string} id */
const isAvailabilityCalendarId = (id) => {
  if (UUID.test(id)) return true;
  if (!id.startsWith('google:')) return false;
  const calendarId = id.slice('google:'.length);
  return Boolean(calendarId) && calendarId.length <= 256 && !calendarId.includes(':');
};

/**
 * Google events are read and written in the caller's zone; without one the
 * calendar worker would fall back to UTC and shift every time.
 * @param {{calendar?: string, id?: string, timeZone?: string, repeat?: string}} args
 */
function assertGoogleFields({ calendar, id, timeZone: zone, repeat }) {
  if (!isGoogleId(calendar) && !isGoogleId(id)) return;
  if (!zone) throw new ToolInputError('timeZone is required for Google Calendar events');
  if (repeat && repeat !== 'none') {
    throw new ToolInputError('Google Calendar events cannot repeat from here; use repeat "none"');
  }
}

const eventFields = z.object({
  title: z.string().min(1).max(200),
  date: date.describe('Start date, YYYY-MM-DD'),
  start: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM')
    .describe('Start time, 24-hour HH:MM, local wall-clock time'),
  durationMinutes: z.number().int().min(1).max(43_200),
  allDay: z
    .boolean()
    .optional()
    .describe(
      'Resend allDay to preserve date-only Cookie events. Use 00:00 and a whole number of days in minutes.',
    ),
  calendar: z.string().describe('Calendar id from cookie_list_calendars (or a legacy slug)'),
  timeZone,
  description: z.string().max(8000).optional(),
  location: z.string().max(200).optional(),
  repeat: z.enum(REPEATS).default('none'),
  repeatInterval: z
    .number()
    .int()
    .min(1)
    .max(12)
    .optional()
    .describe('Weeks between weekly repeats'),
  repeatMonthly: z
    .string()
    .regex(/^(-1|[1-4])(MO|TU|WE|TH|FR|SA|SU)$/)
    .optional()
    .describe('Monthly weekday e.g. -1FR for last Friday'),
  repeatUntil: date.nullable().optional().describe('Last date of the series, YYYY-MM-DD'),
  repeatDays: z
    .array(z.enum(WEEKDAYS))
    .min(1)
    .nullable()
    .optional()
    .describe('Weekdays for a weekly repeat; only valid with repeat "weekly"'),
});

/**
 * Maps tool input to the calendar API body (`durationMinutes` is `duration` there),
 * omitting fields the caller did not provide. cookie_list_events reports an
 * absent repeatUntil/repeatDays as null, so null means "none" for those two
 * and a listed event can be resent as it was read.
 * @param {z.infer<typeof eventFields>} fields
 */
function toEventBody(fields) {
  if (fields.repeatDays && fields.repeat !== 'weekly') {
    throw new ToolInputError('repeatDays can only be used with repeat "weekly"');
  }
  const { durationMinutes, repeatUntil, repeatDays, ...rest } = fields;
  return provided({
    ...rest,
    duration: durationMinutes,
    repeatUntil: repeatUntil ?? undefined,
    repeatDays: repeatDays ?? undefined,
  });
}

/**
 * Decodes a stored recurrence rule into the repeat fields the write tools take,
 * so a caller can resend them unchanged.
 * @param {unknown} rule
 */
function decodeRecurrence(rule) {
  const match = parseRecurrenceRule(rule);
  if (!match) return { repeat: 'none', repeatUntil: null, repeatDays: null };
  return {
    repeat: match.freq.toLowerCase(),
    repeatUntil: match.until,
    repeatDays: match.byday,
    ...(match.interval > 1 ? { repeatInterval: match.interval } : {}),
    ...(match.monthly ? { repeatMonthly: match.monthly } : {}),
  };
}

/**
 * Keep whole-series writes as the default for existing tools and automations.
 * A Google event id is sent as is, minus the
 * all-day row suffix.
 * @param {string} id
 */
function writeId(id, scope = 'series') {
  if (isGoogleId(id)) return id.replace(GOOGLE_ALL_DAY_ROW, '');
  if (scope === 'occurrence') {
    if (!OCCURRENCE_ID.test(id) || !UUID.test(id.split(':')[0]))
      throw new ToolInputError('Use the original Cookie occurrence id from cookie_list_events');
    return id;
  }
  const series = id.split(':')[0];
  if (!UUID.test(series)) {
    throw new ToolInputError('id must be an event id from cookie_list_events');
  }
  return series;
}

/** @param {string} from @param {string} to */
function assertRange(from, to) {
  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS;
  if (!(days >= 0)) throw new ToolInputError('from must not be after to');
  if (days > MAX_SPAN_DAYS) {
    throw new ToolInputError(`The range from..to must be at most ${MAX_SPAN_DAYS} days`);
  }
}

// The event rows carry nulls for unset fields; the schemas must accept them.
const eventOut = z.object({ id: z.string() }).passthrough();

const availabilityInterval = z.object({
  start: z.string(),
  end: z.string(),
  startLocal: z.string(),
  endLocal: z.string(),
});

const freeInterval = availabilityInterval.extend({
  durationMinutes: z.number(),
});

/**
 * Formats an epoch-ms interval into ISO UTC and local wall-clock strings.
 *
 * @param {{start: number, end: number}} interval
 * @param {(instant: number) => string} toLocal
 */
function formatInterval(interval, toLocal) {
  return {
    start: new Date(interval.start).toISOString(),
    end: new Date(interval.end).toISOString(),
    startLocal: toLocal(interval.start),
    endLocal: toLocal(interval.end),
  };
}

/**
 * Computes free intervals as the complement of merged `busy` intervals inside
 * `window`.
 *
 * @param {{start: number, end: number}} window
 * @param {{start: number, end: number}[]} busy
 * @param {(instant: number) => string} toLocal
 */
function computeFreeIntervals(window, busy, toLocal) {
  /** @type {Array<{start: string, end: string, startLocal: string, endLocal: string, durationMinutes: number}>} */
  const free = [];
  let cursor = window.start;
  for (const interval of busy) {
    const start = Math.max(window.start, interval.start);
    const end = Math.min(window.end, interval.end);
    if (start > cursor) {
      free.push({
        ...formatInterval({ start: cursor, end: start }, toLocal),
        durationMinutes: Math.floor((start - cursor) / 60_000),
      });
    }
    if (end > cursor) cursor = end;
  }
  if (window.end > cursor) {
    free.push({
      ...formatInterval({ start: cursor, end: window.end }, toLocal),
      durationMinutes: Math.floor((window.end - cursor) / 60_000),
    });
  }
  return free;
}

/** @type {import('./types.js').ToolDefinition[]} */
export const tools = [
  {
    name: 'cookie_list_calendars',
    title: 'List calendars',
    description:
      'Lists the owner’s calendars with their ids; readOnly calendars (subscriptions, and Google ' +
      'calendars the account can only read) cannot take events. Google calendars have ids ' +
      'starting with google: and need timeZone on every event read or write.',
    inputSchema: z.object({}),
    outputSchema: z.object({
      calendars: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          color: z.string().nullable().optional(),
          readOnly: z.boolean(),
        }),
      ),
    }),
    annotations: READ_ONLY,
    async run(_args, api) {
      const body = await api.calendar.get('/calendars');
      return {
        calendars: (body.calendars ?? []).map((/** @type {any} */ c) => ({
          id: c.id,
          name: c.name,
          color: c.color,
          readOnly: Boolean(c.subscriptionUrl || c.readOnly),
        })),
      };
    },
  },
  {
    name: 'cookie_list_events',
    title: 'List calendar events',
    description: `Lists events between two dates (at most 1095 days apart), 50 by default, with recurring events expanded into occurrences; truncated is true when more matched, so narrow the dates or raise limit. ${TIMES}`,
    inputSchema: z.object({
      from: date.describe('First date, YYYY-MM-DD'),
      to: date.describe('Last date, YYYY-MM-DD'),
      calendar: z.string().optional().describe('Only events in this calendar id'),
      timeZone,
      // Each event can carry a 2,000-character description, which update needs
      // back in full, so the page is kept small instead of trimming the rows.
      limit: z.number().int().min(1).max(500).default(50),
    }),
    outputSchema: z.object({
      events: z.array(
        z
          .object({
            id: z.string(),
            seriesId: z.string().nullable().optional(),
            title: z.string(),
            date: z.string(),
            start: z.string(),
            durationMinutes: z.number(),
            calendar: z.string(),
            location: z.string().nullable().optional(),
            description: z.string().nullable().optional(),
            seriesDate: z.string().optional(),
            tone: z.string().nullable().optional(),
            recurrenceRule: z.string().nullable().optional(),
            repeat: z.enum(REPEATS),
            repeatInterval: z.number().optional(),
            repeatMonthly: z.string().optional(),
            repeatUntil: z.string().nullable(),
            repeatDays: z.array(z.string()).nullable(),
            allDay: z.boolean().optional(),
          })
          .passthrough(),
      ),
      truncated: z.boolean(),
    }),
    annotations: READ_ONLY,
    async run({ from, to, calendar, timeZone: zone, limit }, api) {
      assertRange(from, to);
      // The calendar worker filters in SQL before expanding recurrences, so
      // its occurrence cap (and truncated) apply to this calendar alone; the
      // local filter below only guards against a worker that predates it.
      const body = await api.calendar.get('/calendar-events', {
        from,
        to,
        calendar,
        timeZone: zone,
      });
      const all = (body.events ?? []).filter(
        (/** @type {any} */ e) => !calendar || e.calendar === calendar,
      );
      return {
        events: all.slice(0, limit).map((/** @type {any} */ e) => ({
          id: e.id,
          seriesId: e.seriesId,
          // The original start of a Cookie series or a multi-day Google event.
          ...(e.seriesDate === undefined ? {} : { seriesDate: e.seriesDate }),
          title: e.title,
          date: e.date,
          start: e.start,
          durationMinutes: e.duration,
          calendar: e.calendar,
          location: e.location,
          description: e.description,
          tone: e.tone,
          recurrenceRule: e.recurrenceRule,
          ...decodeRecurrence(e.recurrenceRule),
          allDay: e.allDay,
        })),
        truncated: Boolean(body.truncated) || all.length > limit,
      };
    },
  },
  {
    name: 'cookie_get_availability',
    title: 'Check calendar availability',
    description:
      'Checks free/busy availability across 1–10 Cookie or Google calendars over a date range (at most 31 days), ' +
      'including prep and travel buffers. Returns merged `busy` intervals and open `free` intervals in ' +
      'UTC ISO and local wall time when `complete` is true. Omit `calendarIds` to check up to 10 Cookie and selected Google calendars automatically.',
    inputSchema: z.object({
      from: date.describe('First date, YYYY-MM-DD'),
      to: date.describe('Last date, YYYY-MM-DD (at most 31 days inclusive from `from`)'),
      timeZone: z
        .string()
        .min(1)
        .max(100)
        .describe('IANA time zone for the requested window (e.g. Europe/London)'),
      interpretationTimeZone: z
        .string()
        .min(1)
        .max(100)
        .optional()
        .describe('IANA time zone for floating Cookie event times; defaults to `timeZone`'),
      calendarIds: z
        .array(
          z
            .string()
            .refine(
              isAvailabilityCalendarId,
              'Use a Cookie calendar UUID or a google:<calendarId> id',
            ),
        )
        .min(1)
        .max(10)
        .optional()
        .describe(
          '1–10 calendar ids from cookie_list_calendars: Cookie UUIDs or google:<calendarId> (omit to use Cookie and selected Google calendars automatically)',
        ),
    }),
    outputSchema: z.object({
      complete: z.boolean(),
      timeZone: z.string(),
      window: z.object({ start: z.string(), end: z.string() }),
      busy: z.array(availabilityInterval),
      free: z.array(freeInterval),
      sources: z.array(z.record(z.string(), z.unknown())),
      checkedAt: z.string(),
      error: z.string().optional(),
    }),
    annotations: READ_ONLY,
    async run({ from, to, timeZone: zone, interpretationTimeZone, calendarIds }, api) {
      const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS;
      if (!(days >= 0)) throw new ToolInputError('from must not be after to');
      if (days > MAX_AVAILABILITY_SPAN_DAYS) {
        throw new ToolInputError('The availability range must be at most 31 days');
      }
      const interpZone = interpretationTimeZone ?? zone;
      if (!validTimeZone(zone) || !validTimeZone(interpZone)) {
        throw new ToolInputError('timeZone and interpretationTimeZone must be valid IANA zones');
      }
      let ids = calendarIds ? [...new Set(calendarIds)] : [];
      if (!calendarIds) {
        const listed = await api.calendar.get('/calendars');
        ids = (listed.calendars ?? [])
          .map((/** @type {any} */ c) => String(c.id ?? ''))
          .filter(isAvailabilityCalendarId)
          .slice(0, 10);
        if (!ids.length) {
          throw new ToolInputError('No calendars are available to check');
        }
      }
      const body = await api.calendar.post('/calendar-availability', {
        calendarIds: ids,
        from,
        to,
        timeZone: zone,
        interpretationTimeZone: interpZone,
        confirmFloatingTimes: true,
      });
      const toLocal = wallClock(zone);
      const complete = Boolean(body.complete);
      const rawBusy = Array.isArray(body.busy) ? body.busy : [];
      const windowObj = body.window ?? { start: 0, end: 0 };
      return {
        complete,
        timeZone: zone,
        window: {
          start: new Date(windowObj.start).toISOString(),
          end: new Date(windowObj.end).toISOString(),
        },
        busy: complete ? rawBusy.map((/** @type {any} */ i) => formatInterval(i, toLocal)) : [],
        free: complete ? computeFreeIntervals(windowObj, rawBusy, toLocal) : [],
        sources: Array.isArray(body.sources) ? body.sources : [],
        checkedAt: String(body.checkedAt ?? new Date().toISOString()),
        ...(typeof body.error === 'string' ? { error: body.error } : {}),
      };
    },
  },
  {
    name: 'cookie_create_event',
    title: 'Create a calendar event',
    description: `Creates an event (or a repeating series) in a writable calendar. ${TIMES}`,
    inputSchema: eventFields,
    outputSchema: z.object({ event: eventOut }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async run(args, api) {
      assertGoogleFields(args);
      const body = await api.calendar.post('/calendar-events', toEventBody(args));
      return { event: body.event };
    },
  },
  {
    name: 'cookie_update_event',
    title: 'Update a calendar event',
    description:
      'Replaces every field of an event (including repeat and tone), so first read its current ' +
      'values with cookie_list_events and resend the ones you keep. Accepts an event or occurrence ' +
      'id. With scope occurrence, use repeat none and the desired date. Otherwise, for a recurring event, pass the seriesDate from cookie_list_events as date (the series ' +
      'start), not the occurrence date (for the first occurrence, pass its seriesId as id). ' +
      TIMES,
    inputSchema: eventFields.extend({
      scope: z.enum(['series', 'occurrence']).optional(),
      id: z.string().describe('Event id, or an occurrence id (<seriesId>:<YYYY-MM-DD>)'),
      // Required here: a default would silently strip recurrence from a series.
      repeat: z.enum(REPEATS).describe('Resend the event’s current repeat to keep it'),
      // Required for the same reason: the API replaces every field, so an
      // omitted tone would silently reset the event's colour.
      tone: z
        .enum(TONES)
        .nullable()
        .describe('Event colour tone from cookie_list_events; null for none'),
    }),
    outputSchema: z.object({ event: eventOut }),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async run({ id, scope, ...fields }, api) {
      assertGoogleFields({ id, ...fields });
      if (isGoogleId(id) && GOOGLE_ALL_DAY_ROW.test(id) && id.endsWith(`@${fields.date}`)) {
        throw new ToolInputError(
          'This date is part of a multi-day Google event. Use seriesId with seriesDate to keep the start, or seriesId with a new date to move it.',
        );
      }
      if (scope === 'occurrence') {
        if (fields.repeat !== 'none')
          throw new ToolInputError('Use repeat none to edit a single occurrence');
        // A copied list result may still carry its parent's repeat options.
        delete fields.repeatDays;
        delete fields.repeatInterval;
        delete fields.repeatMonthly;
        delete fields.repeatUntil;
      } else if (OCCURRENCE_ID.exec(id)?.[1] === fields.date) {
        // Resending an occurrence date would silently move the series start.
        throw new ToolInputError(
          'For a recurring event, pass its seriesDate as date; editing changes the whole series',
        );
      }
      const body = await api.calendar.patch('/calendar-events', {
        id: writeId(id, scope),
        ...toEventBody(/** @type {any} */ (fields)),
      });
      return { event: body.event };
    },
  },
  {
    name: 'cookie_delete_event',
    title: 'Delete a calendar event',
    description: `Permanently deletes an event. Use scope occurrence to remove just one date. ${TIMES}`,
    inputSchema: z.object({
      scope: z.enum(['series', 'occurrence']).optional(),
      id: z.string().describe('Event id, or an occurrence id (<seriesId>:<YYYY-MM-DD>)'),
    }),
    outputSchema: z.object({ deleted: z.literal(true), id: z.string() }),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    async run({ id, scope }, api) {
      const target = writeId(id, scope);
      await api.calendar.delete('/calendar-events', { id: target });
      return { deleted: true, id: target };
    },
  },
];
