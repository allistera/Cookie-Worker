import { z } from 'zod';
import { id, object } from './common.js';

const reminders = object({
  eventMinutes: z.number().nullable(),
  taskDue: z.boolean(),
  timeZone: z.string().nullable(),
});
const ntfy = object({
  enabled: z.boolean(),
  defaultServerUrl: z.string(),
  tokensSupported: z.boolean(),
  serverUrl: z.string().optional(),
  topic: z.string().optional(),
  subscribeUrl: z.string().optional(),
  tokenHint: z.string().optional(),
});
const claim = object({ eventId: id, claimToken: id });
const eventRequest = z.union([
  object({ action: z.literal('claim'), eventId: id }),
  claim.extend({ action: z.literal('ack') }),
]);
const notification = object({ title: z.string(), body: z.string(), path: z.string() });
const push = object({
  title: z.string().nullish(),
  path: z.string().nullish(),
  channel: z.enum(['both', 'browser', 'ntfy']).optional(),
});

export const remindersResponse = reminders;
export const remindersUpdateRequest = reminders.extend({ timeZone: z.string() });
export const ntfyResponse = ntfy;
export const ntfyUpdateRequest = object({
  serverUrl: z.string(),
  topic: z.string(),
  accessToken: z.string().nullish(),
});
export const notificationEventRequest = eventRequest;
export const notificationEvent = claim.extend({
  message: object({ id, sender: z.string(), subject: z.string().nullable() }),
});
export const reminderEvent = claim.extend({ reminder: notification });
export const pushEvent = claim.extend({ notification });
export const ntfyTest = object({ sent: z.literal(true) });
export const wsTicket = object({ ticket: z.string(), userId: id });
export const pushRequest = z.union([
  push.extend({ body: z.string() }),
  push.extend({ message: z.string() }),
]);
export const pushResponse = object({
  sent: z.boolean(),
  ntfy: object({ attempted: z.boolean(), sent: z.boolean() }),
  browser: object({ queued: z.boolean(), deliveredTabs: z.number() }),
});
