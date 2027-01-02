import { z } from 'zod';
import { id, date, timestamp, nextCursor, object } from './common.js';

const note = object({
  id,
  messageId: id.nullable(),
  body: z.string(),
  createdAt: timestamp,
  updatedAt: timestamp,
});
const commitment = object({ id, status: z.enum(['open', 'completed', 'dismissed']) });
const saved = object({ id, messageId: id, url: z.string(), title: z.string(), savedAt: timestamp });
const feed = object({
  id,
  url: z.string(),
  title: z.string(),
  siteUrl: z.string().nullable(),
  lastFetchedAt: timestamp.nullable(),
  lastError: z.string().nullable(),
  createdAt: timestamp,
});
const article = object({
  id,
  feedId: id,
  feedTitle: z.string(),
  siteUrl: z.string().nullable(),
  url: z.string(),
  title: z.string(),
  author: z.string().nullable(),
  summary: z.string(),
  contentHtml: z.string().nullable(),
  publishedAt: timestamp,
  isRead: z.boolean(),
  isDone: z.boolean(),
});
const profile = object({
  address: z.string(),
  company: z.string().nullable(),
  role: z.string().nullable(),
  linkedinUrl: z.string().nullable(),
  notes: z.string(),
});
const contactDate = object({
  address: z.string(),
  kind: z.enum(['custom', 'birthday', 'anniversary']).optional(),
  label: z.string().optional(),
  month: z.number().int(),
  day: z.number().int(),
  year: z.number().nullish(),
  repeatsYearly: z.boolean().optional(),
});
const savedDate = contactDate.extend({
  id,
  label: z.string(),
  kind: z.string(),
  year: z.number().nullable(),
  repeatsYearly: z.boolean(),
  nextOccurrence: date.nullable(),
  daysUntil: z.number().nullable(),
});
const keepInTouch = object({
  days: z.number().nullable(),
  nextAt: z.string().nullable(),
  due: z.boolean(),
  overdue: z.boolean(),
  dueToday: z.boolean(),
  suggested: z.boolean(),
});
const person = object({ address: z.string(), name: z.string().nullable(), keepInTouch });
const stats = object({
  sentCount: z.number(),
  receivedCount: z.number(),
  totalCount: z.number(),
  daysSinceContact: z.number().nullable(),
  lastContactAt: timestamp.nullable(),
});
const meeting = object({
  id: z.string(),
  title: z.string(),
  date,
  start: z.string(),
  duration: z.number(),
});
const previous = object({ priority: z.string().nullable(), category_id: id.nullable() });

export const messagesNotes = object({ notes: z.array(note) });

export const messagesNotesCreateRequest = object({
  messageId: id,
  scope: z.enum(['message', 'conversation']),
  body: z.string(),
});
export const messagesNotesCreate = object({ note });

export const messagesNotesUpdateRequest = object({ id, body: z.string() });
export const messagesCommitments = object({
  commitments: z.array(
    commitment.extend({
      quote: z.string(),
      dueOn: date.nullable(),
      autoCompleted: z.boolean(),
      taskId: id.nullable(),
      message: object({ id, subject: z.string().nullable() }),
    }),
  ),
});
export const messagesCommitmentsScan = object({ checked: z.number(), more: z.boolean() });

export const messagesCommitmentsUpdateRequest = commitment;
export const messagesReadLater = object({
  items: z.array(saved.extend({ sender: z.string(), subject: z.string().nullable() })),
  nextCursor,
});

export const messagesReadLaterSaveRequest = object({
  messageId: id,
  url: z.string().optional(),
  title: z.string().optional(),
});
export const messagesReadLaterSave = object({ item: saved });
export const messagesFeeds = object({ feeds: z.array(feed) });

export const messagesFeedsCreateRequest = object({ url: z.string(), title: z.string().optional() });
export const messagesFeedsCreate = object({ feed });

export const messagesFeedsUpdateRequest = z.union([
  object({ id, title: z.string() }),
  object({ id, action: z.literal('refresh') }),
]);
export const messagesFeedItems = object({ items: z.array(article) });

export const messagesFeedItemsUpdateRequest = z.union([
  object({ id, isRead: z.boolean() }),
  object({ id, isDone: z.boolean() }),
]);
export const messagesFeedItemsUpdate = object({ item: article });
export const messagesContacts = object({
  contacts: z.array(
    object({ address: z.string(), name: z.string().nullable(), familiar: z.boolean() }),
  ),
});
export const messagesSubscriptions = object({
  subscriptions: z.array(
    object({
      address: z.string(),
      name: z.string().nullable(),
      messageId: id,
      messageCount: z.number(),
      lastReceivedAt: timestamp,
      unsubscribedAt: timestamp.nullable(),
    }),
  ),
});
export const messagesAttachments = object({
  attachments: z.array(
    object({
      id,
      filename: z.string().nullable(),
      contentType: z.string().nullable(),
      sizeBytes: z.number().nullable(),
      downloadable: z.boolean(),
      embedded: z.boolean(),
      direction: z.enum(['received', 'sent']),
      messageId: id,
      subject: z.string().nullable(),
      date: timestamp,
      unread: z.boolean(),
      starred: z.boolean(),
      archived: z.boolean(),
    }),
  ),
  nextCursor,
});
export const messagesContactInsights = object({
  contact: profile.extend({ name: z.string().nullable() }),
  history: z.array(object({ id, subject: z.string().nullable(), sent_at: timestamp })),
  nextCursor,
});

export const messagesContactInsightsUpdateRequest = profile.partial().required({ address: true });
export const messagesContactInsightsUpdate = object({ contact: profile });
export const messagesPeople = object({
  today: date,
  people: z.array(
    person.extend({
      ...stats.shape,
      blocked: z.boolean(),
      waitingOnReplyCount: z.number(),
      openCommitmentsCount: z.number(),
    }),
  ),
  suggestions: z.array(object({ address: z.string() })),
  dueReminders: z.array(person),
  upcomingDates: z.array(savedDate),
});
export const messagesPeopleDetail = object({
  today: date,
  person: person.extend({ stats, notes: z.string() }),
  conversations: z.array(
    object({
      threadId: id,
      messageId: id,
      subject: z.string(),
      snippet: z.string(),
      lastMessageAt: timestamp,
      messageCount: z.number(),
      isUnread: z.boolean(),
      isStarred: z.boolean(),
      latestMessage: object({ id, from_address: z.string() }),
    }),
  ),
  files: messagesAttachments.shape.attachments,
  events: object({ upcoming: z.array(meeting), past: z.array(meeting) }),
  commitments: z.array(object({ id })),
  dates: z.array(savedDate),
});

export const messagesPeopleKeepInTouchRequest = object({
  address: z.string(),
  action: z.enum(['set', 'clear', 'dismiss', 'done', 'snooze']),
  days: z.number().optional(),
  nextAt: z.string().optional(),
});
export const messagesPeopleKeepInTouch = object({ address: z.string(), keepInTouch });

export const messagesPeopleDatesCreateRequest = contactDate;
export const messagesPeopleDatesCreate = object({ date: savedDate });

export const messagesPeopleDatesUpdateRequest = contactDate.omit({ address: true }).extend({ id });
export const messagesPeopleDatesDelete = object({ deleted: z.literal(true), id });

export const messagesActionRequest = z.union([
  object({ ids: z.array(id), action: z.enum(['add_label', 'remove_label']), label_id: id }),
  object({
    id,
    action: z.enum(['unsubscribe', 'mute_thread', 'unmute_thread', 'mark_not_important']),
    allow_ai: z.boolean().optional(),
  }),
  object({ id, action: z.literal('read_thread'), read_through: z.string() }),
  object({ id, action: z.enum(['add_label', 'remove_label']), label_id: id }),
  object({
    id,
    action: z.literal('update_labels'),
    add_label_ids: z.array(id).optional(),
    remove_label_ids: z.array(id).optional(),
  }),
  object({ id, action: z.literal('set_category'), category_id: id.nullable() }),
  object({ id, action: z.literal('undo_not_important'), previous }),
]);
export const messagesAction = z.union([
  object({
    thread: z.union([
      object({ id, is_muted: z.boolean() }),
      object({ id, read_through: z.string() }),
    ]),
  }),
  object({ labels: z.array(object({ id, name: z.string() })) }),
  object({ category: object({ id, name: z.string() }).nullable() }),
  object({ updated: z.number(), ids: z.array(id) }),
  previous.extend({ sender: z.string().nullable(), previous }),
  object({ restored: z.literal(true) }),
  object({
    status: z.enum(['unsubscribed', 'manual', 'ai_failed']),
    method: z.string(),
    url: z.string().optional(),
    mailto: z.string().optional(),
  }),
]);
