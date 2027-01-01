// cookie-web-emails (GET /emails, /emails/state, /emails/expiry) and
// cookie-web-search's GET /search: its mail rows (?ids=) and its scoped
// results (?scope=…&q=…), which mix mail, documents, tasks and events.
import { z } from 'zod';
import { clock, date, id, nextCursor, object, smartSnooze, timestamp } from './common.js';

const address = object({ address: z.string(), name: z.string().nullish() });

/** messages.recipients: {to, cc, bcc}, each a list of addresses. */
const recipients = object({
  to: z.array(address).optional(),
  cc: z.array(address).optional(),
  bcc: z.array(address).optional(),
});

const label = object({
  name: z.string(),
  color: z.string().nullable(),
  kind: z.enum(['system', 'user']),
});

const category = object({ id, name: z.string(), color: z.string().nullable() }).nullable();

/** The fields a mail row has in both the mailbox list and search results. */
const mailRowFields = {
  id,
  from_name: z.string().nullable(),
  from_address: z.string(),
  recipients,
  subject: z.string().nullable(),
  snippet: z.string().nullable(),
  sent_at: timestamp,
  is_unread: z.boolean(),
  is_starred: z.boolean(),
  is_sent: z.boolean(),
  is_archived: z.boolean(),
  scheduled_for: timestamp.nullable(),
  smart_snooze: smartSnooze.nullish(),
  follow_up_at: timestamp.nullable(),
  spam_verdict: z.enum(['inbox', 'spam', 'review']).nullable(),
  // Email Expiry: when the sweep will delete the message, or null.
  expires_at: timestamp.nullable(),
  // BOOL_OR over a comparison that can be NULL.
  has_ai_summary: z.boolean().nullable(),
  has_html: z.boolean(),
  has_attachments: z.boolean(),
  labels: z.array(label),
  category,
};

const searchEmailRow = object(mailRowFields);

const emailRow = object({
  ...mailRowFields,
  screening_status: z.enum(['allowed', 'held', 'blocked']),
  priority: z.enum(['low', 'normal', 'high']).nullable(),
  // The classifier's one-line preview; null for sent mail and older mail.
  ai_preview: z.string().nullable(),
});

const count = z.number().int().nonnegative();

const mailboxCounts = {
  unreadCount: count,
  spamCount: count,
  snoozedCount: count,
  nextMeetingWake: timestamp.nullish(),
  scheduledCount: count,
  processingCount: count,
  starredCount: count,
  screeningCount: count,
  blockedCount: count,
};

/** GET /emails — counts only on the inbox's first page, userId on any first page. */
export const emailsList = object({
  emails: z.array(emailRow),
  nextCursor,
  readReceiptsAvailable: z.boolean(),
  ...Object.fromEntries(
    Object.entries(mailboxCounts).map(([key, value]) => [key, value.optional()]),
  ),
  userId: id.optional(),
});

/** GET /emails/journal */
export const journalEmails = object({
  emails: z.array(
    object({
      id,
      subject: z.string().nullable(),
      from_name: z.string().nullable(),
      from_address: z.string(),
      sent_at: timestamp,
    }),
  ),
  truncated: z.boolean(),
});

/** GET /emails/state */
export const emailsState = object({ ...mailboxCounts, userId: id });

/**
 * GET /search?ids= — known messages hydrated in the order given. (An
 * unscoped GET /search?q= answers in this shape too, for Cookie-iOS; Cookie-Web
 * searches with a scope, below.)
 */
export const searchEmails = object({ emails: z.array(searchEmailRow) });

const searchResult = z.discriminatedUnion('type', [
  object({ type: z.literal('email'), ...mailRowFields }),
  object({
    type: z.literal('document'),
    id,
    title: z.string(),
    tags: z.array(z.string()),
    starred: z.boolean(),
    updated_at: timestamp,
  }),
  object({
    type: z.literal('file'),
    id,
    title: z.string(),
    messageId: id.nullable(),
    snippet: z.string(),
    page: z.number().int().positive().nullable(),
  }),
  object({
    type: z.literal('event'),
    id: z.string(),
    title: z.string(),
    date,
    start: clock,
    allDay: z.boolean(),
    location: z.string().nullable(),
  }),
  object({
    type: z.literal('task'),
    id,
    content: z.string(),
    description: z.string().nullable(),
    projectId: id.nullable(),
    dueDate: date.nullable(),
    completedAt: timestamp.nullable(),
  }),
]);

/**
 * GET /search?scope=all|mail|documents|tasks|events|files&q= — hydrated hits and live calendar and file matches. pagination=verified (mail, keyword)
 * adds nextOffset and scanLimitReached.
 */
export const searchResults = object({
  query: z.string(),
  results: z.array(searchResult),
  estimatedTotalHits: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
  offset: z.number().int().nonnegative(),
  nextOffset: z.number().int().nonnegative().nullable().optional(),
  scanLimitReached: z.boolean().optional(),
  truncated: z.boolean().optional(),
  googleError: z.string().optional(),
});

const expiryType = object({
  enabled: z.boolean(),
  days: z.number().int().min(1).max(365),
});

/** GET and PUT /emails/expiry */
export const emailExpirySettings = object({
  expiry: object({ code: expiryType, promotion: expiryType, other: expiryType }),
  minDays: z.number().int(),
  maxDays: z.number().int(),
});

/** PUT /emails/expiry body: any of the three types, each in full. */
export const emailExpiryUpdate = object({
  expiry: object({
    code: expiryType.optional(),
    promotion: expiryType.optional(),
    other: expiryType.optional(),
  }),
});
