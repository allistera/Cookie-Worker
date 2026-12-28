import { describe, expect, test, vi } from 'vitest';
import { tools } from './notifications.js';

const sendTool = tools.find((tool) => tool.name === 'cookie_send_push_notification');

describe('cookie_send_push_notification', () => {
  test('posts title, body, channel, and path to the notifications service', async () => {
    if (!sendTool) throw new Error('missing tool');
    const post = vi.fn(async () => ({
      sent: true,
      ntfy: { attempted: true, sent: true },
      browser: { queued: true, deliveredTabs: 1, eventId: 'ev-1' },
    }));
    const api = /** @type {any} */ ({ notifications: { post } });

    const parsed = sendTool.inputSchema.parse({
      title: 'Eye break',
      message: 'Look at something 20 feet away for 20 seconds.',
      channel: 'both',
      path: '/automations',
    });
    const result = await sendTool.run(parsed, api);

    expect(post).toHaveBeenCalledWith('/push', {
      title: 'Eye break',
      body: 'Look at something 20 feet away for 20 seconds.',
      channel: 'both',
      path: '/automations',
    });
    expect(result).toMatchObject({ sent: true });
    expect(sendTool.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
    });
  });

  test('rejects empty messages and non-relative paths', () => {
    if (!sendTool) throw new Error('missing tool');
    expect(sendTool.inputSchema.safeParse({ message: '   ' }).success).toBe(false);
    expect(
      sendTool.inputSchema.safeParse({ message: 'Hi', path: 'https://evil.example' }).success,
    ).toBe(false);
    expect(sendTool.inputSchema.safeParse({ message: 'Hi', path: '//evil.example' }).success).toBe(
      false,
    );
  });
});
