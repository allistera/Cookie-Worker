// cookie-web-search: GET /timeline.
import { z } from 'zod';
import { object, timestamp } from './common.js';

const timelineItem = object({
  id: z.string(),
  kind: z.enum([
    'mail_received',
    'mail_sent',
    'task_created',
    'task_completed',
    'task_reopened',
    'task_deleted',
    'document_created',
    'document_edited',
  ]),
  at: timestamp,
  title: z.string(),
  person: object({ name: z.string().nullable(), address: z.string() }).nullable(),
  project: object({ id: z.string(), name: z.string() }).nullable(),
  ai: z.boolean(),
  // Null for a task deleted since.
  ref: z.string().nullable(),
});

/** GET /timeline?from=&to=&timeZone= */
export const timelineItems = object({
  items: z.array(timelineItem),
  truncated: z.boolean(),
});
