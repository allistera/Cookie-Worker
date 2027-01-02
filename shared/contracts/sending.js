import { z } from 'zod';
import { id, timestamp, object } from './common.js';

const scheduled = object({
  id,
  toAddresses: z.string(),
  subject: z.string(),
  scheduledFor: timestamp,
  followUpAt: timestamp.nullable(),
  status: z.string(),
  lastError: z.string().nullable(),
});
const addresses = z.string();

export const sendRequest = object({
  to: addresses,
  cc: addresses.nullish(),
  bcc: addresses.nullish(),
  subject: z.string(),
  text: z.string(),
  html: z.string().nullish(),
  requestId: z.string().optional(),
  replyToMessageId: id.nullish(),
  sendAt: timestamp.nullish(),
  followUpAt: timestamp.nullish(),
  attachmentIds: z.array(id).optional(),
});
export const send = z.union([
  object({
    id: z.string().nullable(),
    messageId: id.nullable(),
    sentCopyPending: z.boolean(),
    followUpScheduled: z.boolean().optional(),
  }),
  object({ scheduledSend: scheduled }),
]);
export const sendSchedule = object({ scheduledSend: scheduled });
export const sendScheduled = object({ scheduledSends: z.array(scheduled) });

export const sendCancelRequest = object({ id });
export const sendCancel = object({
  scheduledSend: object({
    id,
    toAddresses: z.string(),
    ccAddresses: z.string(),
    bccAddresses: z.string(),
    followUpAt: timestamp.nullable(),
    subject: z.string(),
    text: z.string(),
    html: z.string().nullable(),
    replyToMessageId: id.nullable(),
    attachments: z.array(
      object({ id, filename: z.string().nullable(), downloadable: z.boolean() }),
    ),
  }),
});
export const sendConfirmation = object({ confirmation: z.string(), expiresAt: timestamp });

export const sendFollowUpRequest = object({ messageId: id, followUpAt: timestamp.nullable() });
export const sendFollowUp = object({ message: object({ id, followUpAt: timestamp.nullable() }) });

export const sendInvitationReplyRequest = object({
  invitationId: id,
  response: z.enum(['accepted', 'tentative', 'declined']),
  timeZone: z.string(),
});
export const sendInvitationReply = object({
  invitation: object({
    id,
    response: z.string(),
    responded_at: timestamp,
    event: object({ id }).nullable(),
  }),
  sent: z.boolean(),
});
export const sendAttachment = object({
  attachment: object({
    id,
    filename: z.string(),
    content_type: z.string(),
    size_bytes: z.union([z.number(), z.string()]),
  }),
});
