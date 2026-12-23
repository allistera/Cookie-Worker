// cookie-web-tasks: /task-items (list, page, detail and calendar views;
// create and update).
import { z } from 'zod';
import { clock, date, id, nextCursor, object, timestamp } from './common.js';

const priority = z.number().int().min(1).max(4);

/** The columns every task row carries, as POST and PATCH return them. */
const taskItemFields = {
  id,
  kind: z.enum(['task', 'divider']),
  projectId: id.nullable(),
  parentId: id.nullable(),
  content: z.string(),
  description: z.string().nullable(),
  recurrence: z.string().nullable(),
  dueTime: clock.nullable(),
  timeZone: z.string().nullable(),
  durationMinutes: z.number().int().nullable(),
  labels: z.array(z.string()),
  dueDate: date.nullable(),
  priority,
  position: z.number(),
  todayPosition: z.number().nullable(),
  completedAt: timestamp.nullable(),
  createdAt: timestamp,
};

/** The open tasks that block a row, and whether it blocks any. */
const dependencyFields = {
  blockedBy: z.array(object({ id, content: z.string() })),
  isBlocking: z.boolean(),
};

const sourceDocument = object({ id, title: z.string() }).nullable();
/** The commitment a task was made from, and the email it was found in. */
const sourceCommitment = object({ id, messageId: id, subject: z.string().nullable() }).nullable();

/** POST /task-items and PATCH /task-items: {item}. */
const taskItem = object({
  ...taskItemFields,
  // POST only, when the task was suggested from a document.
  sourceDocument: sourceDocument.optional(),
  // POST only, when the task was made from a commitment.
  sourceCommitment: sourceCommitment.optional(),
});

const listedTaskItem = object({ ...taskItemFields, ...dependencyFields });

/** GET /task-items (project, inbox or today list) */
export const taskItemsList = object({ items: z.array(listedTaskItem) });

/** GET /task-items?view=page — top-level rows with descriptions cut to 240 characters. */
export const taskItemsPage = object({
  items: z.array(object({ ...taskItemFields, ...dependencyFields, summary: z.literal(true) })),
  nextCursor,
});

const detailedTaskItem = object({
  ...taskItemFields,
  ...dependencyFields,
  sourceDocument,
  sourceCommitment,
});

/** GET /task-items?view=detail&id= — one task, its sub-tasks and their progress. */
export const taskItemDetail = object({
  item: object({ ...detailedTaskItem.shape, summary: z.literal(false) }),
  subtasks: z.array(detailedTaskItem),
  counts: object({ total: z.number().int(), done: z.number().int() }),
  nextCursor,
});

/** GET /task-items?view=calendar&from=&to= — tasks due in the window. */
export const taskItemsCalendar = object({
  items: z.array(
    object({
      id,
      projectId: id.nullable(),
      parentId: id.nullable(),
      content: z.string(),
      dueDate: date,
      dueTime: clock.nullable(),
      durationMinutes: z.number().int().nullable(),
      timeZone: z.string().nullable(),
      priority,
      recurrence: z.string().nullable(),
      completedAt: timestamp.nullable(),
      ...dependencyFields,
    }),
  ),
});

/** POST /task-items and PATCH /task-items: {item}. */
export const taskItemResponse = object({ item: taskItem });

const nullableDate = z.union([date, z.literal(''), z.null()]).optional();

/** Fields POST and PATCH /task-items both take. */
const writableFields = {
  content: z.string().optional(),
  description: z.string().nullable().optional(),
  projectId: id.nullable().optional(),
  parentId: id.nullable().optional(),
  dueDate: nullableDate,
  dueTime: z.union([clock, z.literal(''), z.null()]).optional(),
  timeZone: z.string().nullable().optional(),
  durationMinutes: z.number().int().nullable().optional(),
  labels: z.array(z.string()).optional(),
  priority: priority.nullable().optional(),
  recurrence: z.string().nullable().optional(),
  // The caller's own day, which a repeat schedule starts from.
  today: date.optional(),
};

/** POST /task-items body */
export const taskItemCreateRequest = object({
  ...writableFields,
  kind: z.enum(['task', 'divider']).optional(),
  // A divider placed after this top-level task.
  afterId: id.optional(),
  sourceDocumentId: id.nullable().optional(),
  sourceCommitmentId: id.nullable().optional(),
});

/** PATCH /task-items body */
export const taskItemUpdateRequest = object({
  ...writableFields,
  id,
  completed: z.boolean().optional(),
  // Completing a recurring task: the occurrence the client saw.
  expectedDueDate: date.optional(),
  // Preconditions for an automation's read-then-write.
  ifDueDate: date.nullable().optional(),
  ifOpen: z.boolean().optional(),
  ifUnscheduled: z.boolean().optional(),
});

const duration = z.number().int().positive().nullable();
export const eveningReview = object({
  completed: z.number().int().nonnegative(),
  cleared: z.number().int().nonnegative(),
  outstanding: z.number().int().nonnegative(),
  reminder: object({ title: z.string(), date }).nullable(),
  reserved: z.array(object({ dueDate: date, dueTime: clock, durationMinutes: duration })),
  candidates: z.array(
    object({ id, content: z.string(), dueDate: date, durationMinutes: duration }),
  ),
});
