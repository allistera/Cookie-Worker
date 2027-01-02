import { z } from 'zod';
import { id, date, timestamp, nextCursor, object } from './common.js';

const retention = object({
  spamRetentionDays: z.number().int(),
  defaultDays: z.number(),
  minDays: z.number(),
  maxDays: z.number(),
});
const preferences = object({
  revision: z.number().int().nonnegative(),
  signatureHtml: z.string(),
  snippets: z.array(object({ id: z.string(), name: z.string(), html: z.string() })),
});
const vacation = object({
  revision: z.number().int(),
  enabled: z.boolean(),
  startDate: z.string(),
  endDate: z.string(),
  timeZone: z.string(),
  subject: z.string(),
  text: z.string(),
});
const decision = z.enum(['accepted', 'blocked']);

export const emailsSpamRetention = retention;

export const emailsSpamRetentionUpdateRequest = object({ spamRetentionDays: z.number().int() });
export const emailsComposePreferences = preferences;
export const emailsOutOfOffice = vacation.extend({
  status: z.enum(['active', 'disabled', 'scheduled', 'expired']),
  review: z.array(
    object({
      id,
      recipient: z.string(),
      status: z.string(),
      reason: z.string().nullable(),
      created_at: timestamp,
    }),
  ),
});

export const emailsOutOfOfficeUpdateRequest = z.union([
  vacation.extend({ startDate: date, endDate: date }),
  object({ action: z.literal('stop') }),
  object({
    action: z.literal('resolve'),
    deliveryId: id,
    outcome: z.enum(['delivered', 'not_delivered']),
  }),
]);
export const emailsSenders = object({
  enabled: z.boolean(),
  decisions: z.array(object({ address: z.string(), decision })),
  nextCursor,
});

export const emailsSendersUpdateRequest = z.union([
  object({ action: z.literal('settings'), enabled: z.boolean() }),
  object({ action: z.literal('restore'), messageId: id }),
  object({
    action: z.enum(['block', 'accept', 'forget', 'unblock']),
    address: z.string(),
    messageId: id.nullish(),
  }),
]);
export const emailsSendersUpdate = z.union([
  object({ enabled: z.boolean() }),
  object({ restored: z.literal(true) }),
  object({
    address: z.string(),
    decision: decision.nullable(),
    effective: decision.nullable(),
    status: z.string().nullable(),
    updated: z.number(),
    related: z.array(z.string()),
  }),
]);
export const receiptsList = object({
  receipts: z.array(
    object({
      message_id: id,
      first_opened_at: timestamp.nullable(),
      last_opened_at: timestamp.nullable(),
      open_count: z.number().int(),
    }),
  ),
});
