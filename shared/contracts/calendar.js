// cookie-web-calendar: GET /calendar-events.
import { z } from 'zod';
import { clock, date, object } from './common.js';

/**
 * One event or occurrence. Cookie rows and Google rows share these fields;
 * ids are not always uuids (`<uuid>:<date>` for an occurrence,
 * `google:<calendar>:<event>` for Google).
 */
const calendarEvent = object({
  id: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  location: z.string().nullable(),
  date,
  start: clock,
  duration: z.number().int().positive(),
  prepMinutes: z.number().int().min(0).max(720).optional(),
  travelBeforeMinutes: z.number().int().min(0).max(720).optional(),
  travelAfterMinutes: z.number().int().min(0).max(720).optional(),
  calendar: z.string(),
  tone: z.enum(['default', 'dark', 'conflict', 'accepted', 'suggested']).nullable(),
  recurrenceRule: z.string().nullable(),
  allDay: z.boolean(),
  autoScheduled: z.boolean(),
  // The event an occurrence belongs to; its own id for a single event.
  seriesId: z.string(),
  // The series' first date, on occurrences of a recurring event.
  seriesDate: date.optional(),
  // Google rows only.
  source: z.literal('google').optional(),
  readOnly: z.boolean().optional(),
  recurring: z.boolean().optional(),
  htmlLink: z.string().nullable().optional(),
});

/** GET /calendar-events?from=&to= */
export const calendarEventsList = object({
  events: z.array(calendarEvent),
  truncated: z.boolean(),
  // Google failed; the stored events still came back.
  googleError: z.string().optional(),
});
