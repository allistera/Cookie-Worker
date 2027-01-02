import { z } from 'zod';
import { id, nextCursor, object } from './common.js';

const fields = {
  name: z.string(),
  color: z.string().nullable(),
  description: z.string().nullable(),
};
const label = object({
  id,
  ...fields,
  kind: z.string(),
  auto_apply: z.boolean(),
  message_count: z.number().optional(),
});
const category = object({
  id,
  ...fields,
  notifications_enabled: z.boolean(),
  message_count: z.number().optional(),
});
const condition = object({
  field: z.enum(['subject', 'body', 'from', 'to']),
  operator: z.enum(['contains', 'starts_with', 'ends_with', 'equals']),
  value: z.string().min(1).max(200),
});
const action = object({
  type: z.enum([
    'apply_label',
    'set_category',
    'snooze',
    'set_expiry',
    'create_task',
    'mark_done',
    'star',
    'send_push',
  ]),
  label_id: id.nullish(),
  category_id: id.nullish(),
  days: z.number().int().optional(),
  expiry_type: z.string().optional(),
  task_due: z.string().optional(),
});
// Preview accepts the legacy single action as well as ordered actions.
export const previewAction = z.union([
  object({ actions: z.array(action).min(1).max(10) }),
  object({ action: z.literal('apply_label'), label_id: id }),
  object({ action: z.literal('mark_done') }),
]);
const rule = object({
  id,
  name: z.string().nullable(),
  label_id: id.nullable(),
  kind: z.enum(['conditions', 'ai']),
  action: z.string(),
  prompt: z.string().nullable(),
  time_zone: z.string(),
  match_type: z.enum(['all', 'any']),
  enabled: z.boolean(),
  conditions: z.array(condition),
  actions: z.array(action),
});
const ruleInput = rule.omit({ id: true }).partial();
export const preview = object({
  matches: z.array(
    object({
      id,
      sentAt: z.string(),
      fromName: z.string().nullable(),
      fromAddress: z.string(),
      subject: z.string().nullable(),
      snippet: z.string().nullable(),
      alreadyApplied: z.boolean(),
    }),
  ),
  nextCursor,
});

export const labelsList = object({ labels: z.array(label) });
export const labelsCreateRequest = label
  .pick({ name: true, color: true, description: true, auto_apply: true })
  .partial()
  .extend({ name: z.string().min(1).max(50), color: z.string().regex(/^#[0-9a-fA-F]{6}$/) });
export const labelsCreate = object({ label });
export const labelsUpdateRequest = label
  .pick({ name: true, color: true, description: true, auto_apply: true })
  .partial()
  .extend({ id });
export const deleteRequest = object({ id });
export const categoriesList = object({ categories: z.array(category) });
export const categoriesCreateRequest = category
  .pick({ name: true, color: true, description: true, notifications_enabled: true })
  .partial()
  .extend({ name: z.string().min(1).max(50), color: z.string().regex(/^#[0-9a-fA-F]{6}$/) });
export const categoriesCreate = object({ category });
export const categoriesUpdateRequest = category
  .pick({ name: true, color: true, description: true, notifications_enabled: true })
  .partial()
  .extend({ id });
export const rulesList = object({ rules: z.array(rule) });
export const rulesCreateRequest = ruleInput.and(
  z.union([
    object({ kind: z.literal('ai'), prompt: z.string().min(1).max(500) }),
    object({ conditions: z.array(condition).min(1).max(10) }),
  ]),
);
export const rulesCreate = object({ rule });
export const rulesUpdateRequest = ruleInput.extend({ id });
export const rulesPreviewRequest = object({
  kind: z.literal('conditions'),
  conditions: z.array(condition).min(1),
  match_type: z.enum(['all', 'any']),
  after: nextCursor.optional(),
}).and(previewAction);
export const rulesPreview = preview.extend({
  total: z.number().optional(),
  affected: z.number().optional(),
});
