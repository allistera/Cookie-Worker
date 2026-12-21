// cookie-web-drafts: /drafts, /drafts/:id and /drafts/:id/star.
import { z } from 'zod';
import { id, object, timestamp } from './common.js';

/** GET /drafts — summaries, newest first. */
export const draftsList = object({
  drafts: z.array(
    object({
      id,
      to: z.string(),
      subject: z.string(),
      preview: z.string(),
      replyToMessageId: id.nullable(),
      updatedAt: timestamp,
      isAiGenerated: z.boolean(),
      isSummary: z.literal(true),
      isStarred: z.boolean(),
      attachmentCount: z.number().int().nonnegative(),
    }),
  ),
});

const draft = object({
  id,
  to: z.string(),
  cc: z.string(),
  bcc: z.string(),
  subject: z.string(),
  text: z.string(),
  html: z.string().nullable(),
  replyToMessageId: id.nullable(),
  followUpAt: timestamp.nullable(),
  updatedAt: timestamp,
  isAiGenerated: z.boolean(),
  isStarred: z.boolean(),
  attachments: z.array(
    object({
      id,
      filename: z.string().nullable(),
      content_type: z.string().nullable(),
      size_bytes: z.number().nullable(),
      source: z.enum(['upload', 'inbound']),
    }),
  ),
});

/** GET /drafts/:id */
export const draftDetail = object({ draft });

/** POST /drafts (201) and PATCH /drafts/:id: the version to send back next time. */
export const draftSaved = object({ draft: object({ id, updatedAt: timestamp }) });

/** PATCH /drafts/:id 409: another tab saved first; the current draft comes back. */
export const draftConflict = object({ error: z.string(), draft });

/** POST /drafts and PATCH /drafts/:id body: the whole draft, every field optional. */
export const draftSaveRequest = object({
  to: z.string().optional(),
  cc: z.string().optional(),
  bcc: z.string().optional(),
  subject: z.string().optional(),
  text: z.string().optional(),
  html: z.string().nullable().optional(),
  replyToMessageId: id.nullable().optional(),
  followUpAt: z.string().nullable().optional(),
  attachmentIds: z.array(id).max(20).optional(),
  // PATCH only: makes the write conditional on this version.
  expectedUpdatedAt: z.string().nullable().optional(),
});

/** PUT /drafts/:id/star body */
export const draftStarRequest = object({ starred: z.boolean() });

/** PUT /drafts/:id/star */
export const draftStar = object({ draft: object({ id, isStarred: z.boolean() }) });
