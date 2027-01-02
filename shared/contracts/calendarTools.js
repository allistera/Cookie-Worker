import { z } from 'zod';
import { id, date, timestamp, object, clock, ok } from './common.js';
import { calendarEventsList } from './calendar.js';

const calendar = object({
  id,
  name: z.string(),
  color: z.string(),
  subscriptionUrl: z.string().nullish(),
  subscriptionSyncedAt: timestamp.nullish(),
  subscriptionError: z.string().nullish(),
});
const hours = object({ days: z.array(z.number().int()), start: clock, end: clock });
const interval = object({ start: z.number(), end: z.number() });
const google = object({ id: z.string(), color: z.string(), googleColor: z.string() });
const selection = object({ calendars: z.array(google.extend({ selected: z.boolean() })) });
const event = calendarEventsList.shape.events.element.omit({ seriesId: true });
const eventInput = object({
  title: z.string(),
  date,
  start: clock,
  duration: z.number(),
  calendar: z.string(),
  description: z.string().nullish(),
  location: z.string().nullish(),
  timeZone: z.string().optional(),
  allDay: z.boolean().optional(),
  repeat: z.string().optional(),
  repeatDays: z.array(z.number()).nullish(),
  repeatInterval: z.number().nullish(),
  repeatUntil: z.string().nullish(),
  prepMinutes: z.number().nullish(),
  travelBeforeMinutes: z.number().nullish(),
  travelAfterMinutes: z.number().nullish(),
});

export const calendarAvailabilityRequest = object({
  from: date,
  to: date,
  timeZone: z.string(),
  calendarIds: z.array(z.string()),
  confirmFloatingTimes: z.literal(true),
  interpretationTimeZone: z.string(),
});
export const calendarAvailability = object({
  complete: z.boolean(),
  busy: z.array(interval),
  window: interval,
  checkedAt: timestamp,
  sources: z.array(object({ id: z.string(), kind: z.string(), complete: z.boolean() })),
});

export const calendarEventsCreateRequest = eventInput;
export const calendarEventsCreate = object({ event });

export const calendarEventsInterpretRequest = object({
  action: z.literal('interpret'),
  text: z.string(),
  timeZone: z.string(),
});
export const calendarEventsInterpret = object({
  draft: eventInput.omit({ calendar: true }).extend({ repeat: z.string() }),
  model: z.string(),
});

export const calendarEventsUpdateRequest = eventInput.extend({ id: z.string() });

export const calendarEventsDeleteRequest = object({ id: z.string() });
export const calendarsList = object({
  calendars: z.array(calendar),
  defaultCalendarId: z.string().nullable(),
  workingHours: hours,
});

export const calendarsCreateRequest = object({
  name: z.string(),
  color: z.string(),
  subscriptionUrl: z.string().nullish(),
});
export const calendarsCreate = object({ calendar });

export const calendarsSyncRequest = object({ action: z.literal('sync'), id });
export const calendarsSync = ok.extend({
  subscriptionSyncedAt: timestamp,
  subscriptionError: z.string().nullable(),
});

export const calendarsUpdateRequest = z.union([
  object({ id, name: z.string().optional(), color: z.string().optional() }),
  object({ defaultCalendarId: z.string().nullable() }),
  object({ workingHours: hours.nullable() }),
]);
export const calendarsUpdate = z.union([
  object({ calendar }),
  object({ defaultCalendarId: z.string().nullable() }),
  object({ workingHours: hours }),
]);

export const calendarsDeleteRequest = object({ id });
export const calendarFeedsList = object({ feeds: z.array(object({ calendarId: id })) });

export const calendarFeedsCreateRequest = object({ calendarId: id });
export const calendarFeedsCreate = object({ calendarId: id, token: z.string() });
export const googleCalendarStatus = z.union([
  object({ configured: z.boolean(), connected: z.literal(false) }),
  selection.extend({
    configured: z.literal(true),
    connected: z.literal(true),
    email: z.string().nullable(),
    needsReauth: z.boolean(),
  }),
]);
export const googleCalendarConnectRequest = z.union([
  object({ action: z.literal('authorize'), returnTo: z.string() }),
  object({ action: z.literal('complete'), completion: z.string(), verifier: z.string() }),
]);
export const googleCalendarConnect = z.union([
  object({ url: z.string(), verifier: z.string() }),
  object({ connected: z.literal(true), selectedAll: z.boolean() }),
]);
export const googleCalendarUpdateRequest = z.union([
  object({ calendarIds: z.array(z.string()) }),
  object({ calendarId: z.string(), color: z.string().nullable() }),
]);
export const googleCalendarUpdate = z.union([selection, object({ calendar: google })]);
