import { describe, expect, it } from 'vitest';
import { contracts } from './index.js';
import { expectContract } from '../test/contracts.js';

const id = '11111111-1111-4111-8111-111111111111';
const today = '2026-03-02';
const timeZone = 'Europe/London';
const instruction = 'Write an agenda';
const document = { id, title: 'Standup', blocks: [] };
const text = 'Please confirm the meeting';
const server = 'todoist';
const claim = { action: 'claim', eventId: id };
const ack = { action: 'ack', eventId: id, claimToken: id };

// Requests that need a provider, a stream or a separate Worker test fixture.
// The database suite checks the other bodies as it sends them to the router.
describe('Cookie-Web JSON requests', () => {
  const examples = {
    'ai.commandPlan.request': { instruction, today, timeZone },
    'ai.compose.request': { instruction, mode: 'draft' },
    'ai.composeSuggest.request': { text },
    'ai.document.request': { instruction },
    'ai.documentChat.request': {
      document,
      instruction,
      history: [{ role: 'user', content: text }],
    },
    'ai.meetingFollowThrough.request': { document, today },
    'ai.replyCoverage.request': { replyToMessageId: id, text },
    'ai.ruleDraft.request': { instruction: 'Star invoices' },
    'ai.summarize.request': { id },
    'ask.request': { question: 'What came in?' },
    'chat.request': { messages: [{ role: 'user', content: text }], timeZone },
    'automations.delete.request': { id },
    'automations.run.request': { id },
    'automations.dryRun.request': { id },
    'calendarEvents.interpret.request': { action: 'interpret', text, timeZone },
    'calendars.sync.request': { action: 'sync', id },
    'files.update.request': { folder: null },
    'googleCalendar.connect.request': {
      action: 'authorize',
      returnTo: 'https://example.test/calendar',
    },
    'googleCalendar.update.request': { calendarIds: ['primary'] },
    'mcpConnections.custom.create.request': { name: 'Example', url: 'https://example.test/mcp' },
    'mcpConnections.custom.delete.request': { server: 'mcp_12345678' },
    'mcpConnections.delete.request': { server },
    'mcpConnections.oauth.start.request': { server },
    'mcpConnections.oauth.finish.request': {
      state: crypto.randomUUID(),
      code: crypto.randomUUID(),
    },
    'mcpConnections.save.request': { server, token: crypto.randomUUID() },
    'messages.feeds.create.request': { url: 'https://example.test/feed.xml' },
    'messages.feeds.update.request': { id, action: 'refresh' },
    'messages.feedItems.update.request': { id, isDone: true },
    'notificationEvent.request': claim,
    'reminderEvent.request': ack,
    'pushEvent.request': claim,
    'ntfy.update.request': { serverUrl: 'https://example.test', topic: 'inbox' },
    'push.request': { body: text, channel: 'browser' },
    'send.request': { to: 'reader@example.test', subject: 'Standup', text, attachmentIds: [id] },
    'send.cancel.request': { id },
    'send.followUp.request': { messageId: id, followUpAt: null },
    'send.invitationReply.request': { invitationId: id, response: 'accepted', timeZone },
    'spaces.ask.request': { revision: 1, question: 'What is due?' },
    'taskItems.generate.request': { text, timeZone, generateSubtasks: true },
    'taskItems.interpret.request': { text, timeZone },
    'todoist.update.request': { enabled: false },
  };
  for (const key of /** @type {(keyof typeof examples)[]} */ (Object.keys(examples))) {
    it(key, () => {
      expect(contracts[key].kind).toBe('request');
      expectContract(key, { ...examples[key], future: true });
    });
  }
  it('requires action-specific fields', () => {
    expect(
      contracts['pushEvent.request'].schema.safeParse({ ...claim, action: 'ack' }).success,
    ).toBe(false);
    expect(
      contracts['messages.action.request'].schema.safeParse({ action: 'add_label', id }).success,
    ).toBe(false);
    expect(
      contracts['calendarAvailability.request'].schema.safeParse({
        calendarIds: [id],
        from: today,
        to: today,
        timeZone,
      }).success,
    ).toBe(false);
    expect(
      contracts['ai.documentChat.request'].schema.safeParse({
        instruction,
        document: { ...document, blocks: 'text' },
      }).success,
    ).toBe(false);
  });
});
