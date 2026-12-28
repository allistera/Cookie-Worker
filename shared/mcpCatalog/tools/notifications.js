import * as z from 'zod';
import { provided } from './common.js';

const channelResult = z.object({
  attempted: z.boolean(),
  sent: z.boolean(),
  reason: z.string().optional(),
  error: z.string().optional(),
});

const browserResult = z.object({
  queued: z.boolean(),
  deliveredTabs: z.number().int().nonnegative(),
  eventId: z.string().optional(),
});

/** @type {import('./types.js').ToolDefinition[]} */
export const tools = [
  {
    name: 'cookie_send_push_notification',
    title: 'Send a push notification',
    description:
      'Sends a push notification to the owner through ntfy (when enabled in Settings) and/or ' +
      'their browser. Use this whenever a task asks to send a push notification, alert, or ' +
      'reminder. Never include secrets, passwords, or access tokens in the notification.',
    inputSchema: z.object({
      title: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .optional()
        .describe('Short notification heading, e.g. sender name or reminder title'),
      message: z.string().trim().min(1).max(1000).describe('Notification message body'),
      channel: z
        .enum(['both', 'ntfy', 'browser'])
        .optional()
        .describe(
          'Delivery channel: both (default — sends to ntfy if enabled and notifies the browser), ntfy only, or browser only',
        ),
      path: z
        .string()
        .trim()
        .regex(/^\/(?!\/)/, 'Must be a relative path starting with /')
        .max(500)
        .optional()
        .describe(
          'Optional Cookie path opened when the notification is clicked, e.g. /inbox?open=<messageId> or /tasks',
        ),
    }),
    outputSchema: z.object({
      sent: z.boolean(),
      ntfy: channelResult,
      browser: browserResult,
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    async run({ title, message, channel, path }, api) {
      return api.notifications.post(
        '/push',
        provided({
          title,
          body: message,
          channel,
          path,
        }),
      );
    },
  },
];
