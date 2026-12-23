// cookie-web-messages: GET /messages?id=, GET /messages/expiry,
// GET /messages/calendar-invite and PATCH /messages.
import { z } from 'zod';
import { date, id, object, smartSnooze, timestamp } from './common.js';

const expiryType = z.enum(['code', 'promotion', 'other']).nullable();

/** One message of the conversation, oldest first. */
const threadMessage = object({
  id,
  from_name: z.string().nullable(),
  from_address: z.string(),
  snippet: z.string().nullable(),
  sent_at: timestamp,
  // Microsecond precision: compared against thread_read_through.
  received_at: timestamp,
  is_sent: z.boolean(),
});

const attachment = object({
  id,
  filename: z.string(),
  content_type: z.string().nullable(),
  size_bytes: z.number().nullable(),
  downloadable: z.boolean(),
});

const unsubscribe = object({
  oneClick: z.boolean(),
  url: z.string().nullable(),
  mailto: object({ address: z.string(), subject: z.string().nullable() }).nullable(),
}).nullable();

/** The event "Add to calendar" offers, read from the message's .ics attachment. */
const calendarInvite = object({
  title: z.string(),
  description: z.string().nullable(),
  location: z.string().nullable(),
  start_at: timestamp,
  end_at: timestamp,
}).nullable();

/** Where an invitation to the owner stands (an iTIP REQUEST or CANCEL). */
const calendarInvitation = object({
  id,
  status: z.enum(['active', 'cancelled']),
  // False once a later message revised the invitation.
  current: z.boolean(),
  latest_message_id: id.nullable(),
  title: z.string(),
  location: z.string().nullable(),
  start_at: timestamp.nullable(),
  end_at: timestamp.nullable(),
  all_day: z.boolean(),
  recurring: z.boolean(),
  occurrence: z.boolean(),
  organizer: object({ name: z.string().nullable(), address: z.string() }),
  attendee: z.string().nullable(),
  sender: z.string().nullable(),
  can_reply: z.boolean(),
  reply_blocked: z.enum(['cancelled', 'not_configured', 'alias', 'not_invited']).nullable(),
  response: z.enum(['accepted', 'tentative', 'declined']).nullable(),
  responded_at: timestamp.nullable(),
  // The calendar event the invitation was added as.
  event: object({ id: z.string(), date }).nullable(),
}).nullable();

/** GET /messages?id= — the reader's full message. */
export const messageDetail = object({
  id,
  thread_id: id,
  subject: z.string().nullable(),
  body_html: z.string().nullable(),
  body_text: z.string().nullable(),
  screening_status: z.enum(['allowed', 'held', 'blocked']),
  thread_summary: z.string().nullable(),
  thread_latest_message_id: id.nullable(),
  thread_muted: z.boolean(),
  expiry_type: expiryType,
  expires_at: timestamp.nullable(),
  thread_read_through: timestamp.nullable(),
  unsubscribe,
  thread: z.array(threadMessage),
  // Null when absent, and always null with calendar=deferred.
  calendar_invite: calendarInvite,
  // Only with calendar=deferred.
  calendar_invite_pending: z.boolean().optional(),
  attachments: z.array(attachment),
});

/** GET /messages/calendar-invite?id= — the deferred half of GET /messages. */
export const messageCalendarInvite = object({
  calendar_invite: calendarInvite,
  calendar_invitation: calendarInvitation,
});

/** GET /messages/expiry?id= */
export const messageExpiry = object({ expiry_type: expiryType, expires_at: timestamp.nullable() });

const flag = z.boolean().optional();
const scheduledFor = z.string().nullable().optional();

/** PATCH /messages body: one message by id, or up to 100 by ids. */
export const messagePatchRequest = z.union([
  object({
    id,
    is_unread: flag,
    is_starred: flag,
    is_archived: flag,
    is_deleted: flag,
    is_spam: flag,
    is_kept: flag,
    smart_snooze: smartSnooze.optional(),
    scheduled_for: scheduledFor,
  }),
  object({
    ids: z.array(id).min(1).max(100),
    is_unread: flag,
    is_starred: flag,
    is_archived: flag,
    is_deleted: flag,
    category_id: id.nullable().optional(),
    scheduled_for: scheduledFor,
  }),
]);

/** PATCH /messages response, for one message or for ids. */
export const messagePatch = z.union([
  object({
    message: object({
      id,
      is_unread: z.boolean(),
      is_starred: z.boolean(),
      is_archived: z.boolean(),
      is_deleted: z.boolean(),
      scheduled_for: timestamp.nullable(),
      smart_snooze: smartSnooze.optional(),
      // Echoed only when the request carried it.
      is_spam: z.boolean().optional(),
    }),
  }),
  object({ updated: z.number().int().nonnegative(), ids: z.array(id) }),
]);

export const snoozeTasks = object({
  tasks: z.array(object({ id, title: z.string(), dueDate: date.nullable(), related: z.boolean() })),
});
