import { describe, expect, it, vi } from 'vitest';
import {
  chainEventData,
  claimChainedRuns,
  claimNextEventRun,
  emailEventData,
  pruneOldEvents,
} from '../src/eventTriggers.js';
import {
  isChainTrigger,
  isEventTrigger,
  nextRunAt,
  normalizeTrigger,
  TriggerError,
} from '../src/schedule.js';

describe('event triggers in schedule.js', () => {
  it('normalizes an email_received trigger with trimmed optional filters', () => {
    const trigger = normalizeTrigger({
      type: 'event',
      event: 'email_received',
      from: '  supplier@acme.example  ',
      subject: '  Invoice ',
      label: '   ',
      timeZone: 'Europe/London',
    });
    expect(trigger).toEqual({
      type: 'event',
      event: 'email_received',
      timeZone: 'Europe/London',
      from: 'supplier@acme.example',
      subject: 'Invoice',
    });
    expect(isEventTrigger(trigger)).toBe(true);
    expect(() => nextRunAt(trigger, new Date())).toThrow(TriggerError);
  });

  it('rejects unknown event names and overlong filters', () => {
    expect(() =>
      normalizeTrigger({ type: 'event', event: 'unknown_event', timeZone: 'UTC' }),
    ).toThrow(TriggerError);
    expect(() =>
      normalizeTrigger({
        type: 'event',
        event: 'email_received',
        from: 'a'.repeat(201),
        timeZone: 'UTC',
      }),
    ).toThrow(TriggerError);
    expect(() =>
      normalizeTrigger({
        type: 'event',
        event: 'email_received',
        label: 'a'.repeat(101),
        timeZone: 'UTC',
      }),
    ).toThrow(TriggerError);
  });
});

describe('emailEventData', () => {
  it('describes the email that started the run', () => {
    expect(
      emailEventData({
        id: 'msg-123',
        fromName: 'Acme Billing',
        fromAddress: 'billing@acme.example',
        subject: 'Invoice #42',
        receivedAt: '2026-12-28T10:00:00.000Z',
      }),
    ).toEqual({
      event: 'email_received',
      messageId: 'msg-123',
      from: 'Acme Billing <billing@acme.example>',
      subject: 'Invoice #42',
      receivedAt: '2026-12-28T10:00:00.000Z',
    });
  });

  it('caps what the sender controls', () => {
    const data = emailEventData({
      id: 'msg-123',
      fromName: 'n'.repeat(5000),
      fromAddress: 'a@example.com',
      subject: 's'.repeat(5000),
    });
    expect(data.from).toHaveLength(500);
    expect(data.subject).toHaveLength(500);
  });
});

describe('claimNextEventRun and pruneOldEvents', () => {
  it('claims a matching email, records dedupe row, and keeps the email apart from the instruction', async () => {
    const now = new Date('2026-12-28T11:00:00.000Z');
    const automationRow = {
      id: '11111111-1111-4111-8111-111111111111',
      userId: '22222222-2222-4222-8222-222222222222',
      email: 'owner@example.com',
      handler: 'agent',
      instruction: 'Extract the invoice.',
      trigger: {
        type: 'event',
        event: 'email_received',
        from: 'supplier@acme.example',
        timeZone: 'UTC',
      },
      mcpServers: [],
      eventCursorAt: '2026-12-28T10:00:00.000Z',
      useCookieMcp: true,
    };
    const messageRow = {
      id: '33333333-3333-4333-8333-333333333333',
      fromName: 'Acme',
      fromAddress: 'supplier@acme.example',
      subject: 'Monthly Invoice',
      receivedAt: '2026-12-28T10:30:00.000Z',
    };
    const queue = [
      [automationRow],
      [messageRow],
      [{ event_key: messageRow.id }],
      [], // the cursor
      [{ id: '44444444-4444-4444-8444-444444444444' }],
    ];
    /** @type {any} */
    const sql = vi.fn(async () => queue.shift() ?? []);
    sql.begin = vi.fn(async (fn) => fn(sql));

    const claim = await claimNextEventRun(sql, now, vi.fn());
    expect(claim?.runId).toBe('44444444-4444-4444-8444-444444444444');
    expect(claim?.automation.instruction).toBe('Extract the invoice.');
    expect(claim?.automation.eventData).toEqual({
      event: 'email_received',
      messageId: '33333333-3333-4333-8333-333333333333',
      from: 'Acme <supplier@acme.example>',
      subject: 'Monthly Invoice',
      receivedAt: '2026-12-28T10:30:00.000Z',
    });
  });

  it('prunes old automation_events rows', async () => {
    /** @type {any} */
    const sql = vi.fn(async () => []);
    await pruneOldEvents(sql);
    expect(sql).toHaveBeenCalledTimes(1);
  });
});

describe('automation chaining triggers', () => {
  const SOURCE_ID = '11111111-1111-4111-8111-111111111111';

  it('normalizes an automation_succeeded trigger and validates sourceAutomationId', () => {
    const trigger = normalizeTrigger({
      type: 'event',
      event: 'automation_succeeded',
      sourceAutomationId: ` ${SOURCE_ID} `,
      timeZone: 'Europe/London',
    });
    expect(trigger).toEqual({
      type: 'event',
      event: 'automation_succeeded',
      sourceAutomationId: SOURCE_ID,
      timeZone: 'Europe/London',
    });
    expect(isEventTrigger(trigger)).toBe(true);
    expect(isChainTrigger(trigger)).toBe(true);
    expect(() =>
      normalizeTrigger({
        type: 'event',
        event: 'automation_succeeded',
        sourceAutomationId: 'not-a-uuid',
        timeZone: 'UTC',
      }),
    ).toThrow(TriggerError);
  });

  it('describes the run before it in chainEventData, with its output capped', () => {
    expect(
      chainEventData({
        automationName: 'Extract invoice',
        summary: 'Extracted invoice #104.',
        output: 'Total: £640',
      }),
    ).toEqual({
      event: 'automation_succeeded',
      automationName: 'Extract invoice',
      summary: 'Extracted invoice #104.',
      output: 'Total: £640',
    });
    const long = chainEventData({ automationName: 'A', output: 'x'.repeat(5000) });
    expect(long.output).toBe(`${'x'.repeat(2000)}\n[Output truncated.]`);
  });

  it('claims chained children with automation_events dedupe per parent run', async () => {
    const childRow = {
      id: '22222222-2222-4222-8222-222222222222',
      name: 'Notify finance',
      userId: 'user-1',
      email: 'owner@example.com',
      handler: 'agent',
      instruction: 'Alert finance.',
      trigger: {
        type: 'event',
        event: 'automation_succeeded',
        sourceAutomationId: SOURCE_ID,
        timeZone: 'UTC',
      },
      mcpServers: [],
      useCookieMcp: true,
    };
    const queue = [
      [childRow],
      [{ event_key: 'run:run-parent' }],
      [{ id: '33333333-3333-4333-8333-333333333333' }],
    ];
    /** @type {any} */
    const sql = vi.fn(async () => queue.shift() ?? []);
    sql.begin = vi.fn(async (fn) => fn(sql));

    const claimed = await claimChainedRuns(
      sql,
      {
        id: SOURCE_ID,
        name: 'Extract invoice',
        userId: 'user-1',
        email: 'owner@example.com',
        handler: 'agent',
        instruction: 'Extract.',
        trigger: { type: 'cron', expression: '0 9 * * *', timeZone: 'UTC' },
      },
      'run-parent',
      { summary: 'Done.' },
      'Invoice total: £640',
    );
    expect(claimed).toHaveLength(1);
    expect(claimed[0].runId).toBe('33333333-3333-4333-8333-333333333333');
    expect(claimed[0].automation.instruction).toBe('Alert finance.');
    expect(claimed[0].automation.eventData).toMatchObject({ output: 'Invoice total: £640' });
  });
});
