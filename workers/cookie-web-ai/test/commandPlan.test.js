import { expectContractResponse } from '../../../shared/test/contracts.js';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { encryptToken } from '../../cookie-web-calendar/src/googleAuth.js';
import {
  extractCurrencyAmounts,
  findFreeSlots,
  formatCurrencyAmount,
  handleCommandPlan,
} from '../src/commandPlan.js';

const USER_ID = '22222222-2222-4222-8222-222222222222';
const ENV = { OPENAI_API_KEY: 'test-key' };
const GOOGLE_KEY = btoa(String.fromCharCode(...new Uint8Array(32)));
const GOOGLE_ENV = {
  ...ENV,
  GOOGLE_CLIENT_ID: 'client-id',
  GOOGLE_CLIENT_SECRET: 'client-secret',
  GOOGLE_TOKEN_ENCRYPTION_KEY: GOOGLE_KEY,
};
const FOCUS_CALENDARS = [
  {
    id: 'c-personal',
    name: 'Personal',
    subscriptionUrl: null,
    defaultCalendarId: 'c-personal',
  },
  {
    id: 'c-focus',
    name: 'Focus time',
    subscriptionUrl: null,
    defaultCalendarId: 'c-personal',
  },
];

/** @param {any[][]} responses */
function createMockSql(responses) {
  let index = 0;
  /** @type {any} */
  const sql = vi.fn(async () => responses[index++] ?? []);
  return sql;
}

/** @param {Record<string, any>} overrides */
function blankPlan(overrides) {
  return {
    kind: 'unsupported',
    summary: '',
    error: null,
    fromDate: null,
    fromDateEnd: null,
    includeOverdue: null,
    toDate: null,
    projectName: null,
    textFilter: null,
    query: null,
    scope: null,
    minAmount: null,
    maxAmount: null,
    currency: null,
    after: null,
    before: null,
    useOpenEmail: null,
    documentInstruction: null,
    eventTitle: null,
    eventDescription: null,
    durationMinutes: null,
    windowStart: null,
    windowEnd: null,
    preferredTime: null,
    calendarName: null,
    taskContent: null,
    taskDescription: null,
    taskPriority: null,
    ...overrides,
  };
}

/** @param {...any} payloads */
function stubOpenAi(...payloads) {
  let call = 0;
  const fetchMock = vi.fn(async () => ({
    ok: true,
    json: async () => ({ output_text: JSON.stringify(payloads[call++] ?? payloads.at(-1)) }),
  }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('extractCurrencyAmounts', () => {
  test('parses symbol-prefixed and ISO-code monetary values', () => {
    expect(extractCurrencyAmounts('Total due: £1,250.50 (was £85) or 149.99 GBP and $200')).toEqual(
      [
        { value: 1250.5, currency: 'GBP', display: '£1,250.50' },
        { value: 85, currency: 'GBP', display: '£85' },
        { value: 200, currency: 'USD', display: '$200' },
        { value: 149.99, currency: 'GBP', display: '£149.99' },
      ],
    );
  });

  test('filters by requested currency code', () => {
    expect(extractCurrencyAmounts('Subtotal $400 / £120.00 / EUR 95', 'GBP')).toEqual([
      { value: 120, currency: 'GBP', display: '£120' },
    ]);
    expect(formatCurrencyAmount(99.5, 'EUR')).toBe('€99.50');
  });
});

describe('findFreeSlots', () => {
  test('finds open slots across weekdays while respecting buffers and busy events', () => {
    const slots = findFreeSlots(
      [
        {
          date: '2027-01-04',
          start: '09:00',
          duration: 90,
          prepMinutes: 15,
          travelAfterMinutes: 15,
        },
        { date: '2027-01-04', start: '13:00', duration: 60 },
      ],
      {
        windowStart: '2027-01-04',
        windowEnd: '2027-01-08',
        durationMinutes: 120,
        preferredTime: 'morning',
        maxSlots: 3,
      },
    );

    expect(slots).toEqual([
      { date: '2027-01-04', start: '11:00', end: '13:00', duration: 120 },
      { date: '2027-01-05', start: '09:00', end: '11:00', duration: 120 },
      { date: '2027-01-06', start: '09:00', end: '11:00', duration: 120 },
    ]);
  });

  test('honours explicit preferred start time when free', () => {
    const slots = findFreeSlots([], {
      windowStart: '2027-01-04',
      windowEnd: '2027-01-04',
      durationMinutes: 60,
      preferredTime: '14:30',
      maxSlots: 1,
    });
    expect(slots).toEqual([{ date: '2027-01-04', start: '14:30', end: '15:30', duration: 60 }]);
  });

  test('treats all-day events as busy for every day they cover', () => {
    const slots = findFreeSlots(
      [{ date: '2027-01-04', start: '00:00', duration: 2880, allDay: true }],
      {
        windowStart: '2027-01-04',
        windowEnd: '2027-01-06',
        durationMinutes: 60,
        preferredTime: 'morning',
        maxSlots: 1,
      },
    );
    expect(slots).toEqual([{ date: '2027-01-06', start: '09:00', end: '10:00', duration: 60 }]);
  });
});

describe('handleCommandPlan', () => {
  test('rejects blank instructions before claiming quota', async () => {
    const claimQuota = vi.fn(async () => null);
    const response = await handleCommandPlan(
      createMockSql([]),
      USER_ID,
      { instruction: '   ' },
      ENV,
      claimQuota,
    );
    expect(response.status).toBe(400);
    expect(claimQuota).not.toHaveBeenCalled();
  });

  test('hydrates move_tasks preview with owned unfinished tasks', async () => {
    stubOpenAi(
      blankPlan({
        kind: 'move_tasks',
        summary: "Move tomorrow's unfinished tasks to Friday.",
        fromDate: '2026-12-30',
        fromDateEnd: '2026-12-30',
        toDate: '2027-01-01',
      }),
    );
    const sql = createMockSql([
      [{ id: 'p-1', name: 'Work' }],
      [{ id: 'c-1', name: 'Focus time', subscriptionUrl: null, defaultCalendarId: 'c-1' }],
      [
        {
          id: 't-1',
          content: 'Finish quarterly slides',
          dueDate: '2026-12-30',
          projectId: 'p-1',
          projectName: 'Work',
        },
        {
          id: 't-2',
          content: 'Book dentist',
          dueDate: '2026-12-30',
          projectId: null,
          projectName: null,
        },
      ],
    ]);

    const response = await handleCommandPlan(
      sql,
      USER_ID,
      { instruction: "Move tomorrow's unfinished tasks to Friday", today: '2026-12-29' },
      ENV,
    );
    expect(response.status).toBe(200);
    const { plan } = await expectContractResponse('ai.commandPlan', response);
    expect(plan).toMatchObject({
      kind: 'move_tasks',
      requiresConfirmation: true,
      toDate: '2027-01-01',
      tasks: [
        {
          id: 't-1',
          content: 'Finish quarterly slides',
          dueDate: '2026-12-30',
          projectName: 'Work',
        },
        {
          id: 't-2',
          content: 'Book dentist',
          dueDate: '2026-12-30',
          projectName: 'Inbox',
        },
      ],
    });
  });

  test('hydrates find_invoices preview filtering by currency and threshold', async () => {
    stubOpenAi(
      blankPlan({
        kind: 'find_invoices',
        summary: 'Find invoices over £100 from November 2026.',
        query: 'invoice',
        minAmount: 100,
        currency: 'GBP',
        after: '2026-11-01',
        before: '2026-11-30',
      }),
    );
    const sql = createMockSql([
      [],
      [],
      [
        {
          id: 'm-1',
          subject: 'Invoice #1042 from Acme Cloud',
          fromName: 'Acme Billing',
          fromAddress: 'billing@acme.example',
          sentAt: '2026-11-18T09:15:00Z',
          snippet: 'Amount due £245.00',
          bodyText: 'Thank you. Total due: £245.00',
        },
        {
          id: 'm-2',
          subject: 'Invoice #1043 Coffee',
          fromName: 'Roasters',
          fromAddress: 'hi@roasters.example',
          sentAt: '2026-11-12T08:00:00Z',
          snippet: 'Total £24.00',
          bodyText: 'Paid £24.00',
        },
      ],
    ]);

    const response = await handleCommandPlan(
      sql,
      USER_ID,
      { instruction: 'Find all invoices over £100 from last month', today: '2026-12-29' },
      ENV,
    );
    expect(response.status).toBe(200);
    const { plan } = await expectContractResponse('ai.commandPlan', response);
    expect(plan.kind).toBe('find_invoices');
    expect(plan.invoices).toEqual([
      {
        id: 'm-1',
        subject: 'Invoice #1042 from Acme Cloud',
        sender: 'Acme Billing',
        sentAt: '2026-11-18T09:15:00.000Z',
        amountValue: 245,
        amountDisplay: '£245',
        currency: 'GBP',
      },
    ]);
    expect(plan.searchQuery).toBe('invoice after:2026-11-01 before:2026-11-30');
  });

  test('hydrates create_document preview from the open email thread', async () => {
    stubOpenAi(
      blankPlan({
        kind: 'create_document',
        summary: 'Create a summary document for this conversation.',
        useOpenEmail: true,
        documentInstruction: 'Summarise this conversation with decisions and next steps.',
      }),
      {
        title: 'Q1 Launch Summary',
        markdown: '## Decisions\n- Launch on 12 January\n\n## Next steps\n- [ ] Finalise blog post',
      },
    );
    const openEmailId = '11111111-1111-4111-8111-111111111111';
    const sql = createMockSql([
      [],
      [],
      [
        {
          id: openEmailId,
          thread_id: '33333333-3333-4333-8333-333333333333',
          from_name: 'Sam',
          from_address: 'sam@example.com',
          recipients: { to: [{ name: 'Me', address: 'me@example.com' }] },
          subject: 'Q1 Launch',
          body_text: 'Let us launch on 12 January and finalise the blog post.',
          sent_at: '2026-12-28T10:00:00Z',
          is_sent: false,
        },
      ],
    ]);

    const response = await handleCommandPlan(
      sql,
      USER_ID,
      {
        instruction: 'Create a document summarising this conversation',
        today: '2026-12-29',
        context: { openEmailId, openEmailSubject: 'Q1 Launch' },
      },
      ENV,
    );
    expect(response.status).toBe(200);
    const { plan } = await expectContractResponse('ai.commandPlan', response);
    expect(plan.kind).toBe('create_document');
    expect(plan.requiresConfirmation).toBe(true);
    expect(plan.sourceMessageCount).toBe(1);
    expect(plan.document.title).toBe('Q1 Launch Summary');
    expect(plan.document.blocks.length).toBeGreaterThanOrEqual(3);
  });

  test('returns a clear message when summarising a conversation with no email open', async () => {
    stubOpenAi(
      blankPlan({
        kind: 'create_document',
        summary: 'Summarise open conversation.',
        useOpenEmail: true,
      }),
    );
    const response = await handleCommandPlan(
      createMockSql([[], []]),
      USER_ID,
      { instruction: 'Create a document summarising this conversation', today: '2026-12-29' },
      ENV,
    );
    expect(response.status).toBe(200);
    const { plan } = await expectContractResponse('ai.commandPlan', response);
    expect(plan.kind).toBe('unsupported');
    expect(plan.error).toContain('Open an email conversation first');
  });

  test('hydrates schedule_event preview with open slots in the Focus time calendar', async () => {
    stubOpenAi(
      blankPlan({
        kind: 'schedule_event',
        summary: 'Block out 2 hours next week to work on Cookie.',
        eventTitle: 'Work on Cookie',
        durationMinutes: 120,
        windowStart: '2027-01-04',
        windowEnd: '2027-01-08',
        preferredTime: 'morning',
        calendarName: 'Focus time',
      }),
    );
    const sql = createMockSql([
      [],
      [
        {
          id: 'c-personal',
          name: 'Personal',
          subscriptionUrl: null,
          defaultCalendarId: 'c-personal',
        },
        {
          id: 'c-focus',
          name: 'Focus time',
          subscriptionUrl: null,
          defaultCalendarId: 'c-personal',
        },
      ],
      [
        {
          id: 'ev-1',
          title: 'Team standup',
          date: '2027-01-04',
          start: '09:00',
          duration: 60,
          calendar: 'c-personal',
          allDay: false,
          recurrenceRule: null,
          excludedDates: [],
          prepMinutes: 0,
          travelBeforeMinutes: 0,
          travelAfterMinutes: 0,
        },
      ],
    ]);

    const response = await handleCommandPlan(
      sql,
      USER_ID,
      { instruction: 'Block out two hours next week to work on Cookie', today: '2026-12-29' },
      ENV,
    );
    expect(response.status).toBe(200);
    const { plan } = await expectContractResponse('ai.commandPlan', response);
    expect(plan.kind).toBe('schedule_event');
    expect(plan.requiresConfirmation).toBe(true);
    expect(plan.event).toEqual({
      title: 'Work on Cookie',
      description: '',
      date: '2027-01-04',
      start: '10:00',
      end: '12:00',
      duration: 120,
      calendarId: 'c-focus',
      calendarName: 'Focus time',
    });
    expect(plan.alternatives.length).toBeGreaterThan(0);
    const eventsQuery = sql.mock.calls
      .map(([strings]) => strings.join('?'))
      .find((text) => text.includes('FROM calendar_events ce'));
    expect(eventsQuery).toBeDefined();
    expect(eventsQuery).toContain('ce.event_date AS date');
    expect(eventsQuery).toContain('ce.start_time AS start');
    expect(eventsQuery).not.toContain('to_char(ce.event_date');
    expect(eventsQuery).not.toContain('LIMIT 1000');
    expect(eventsQuery).toContain('ORDER BY ce.event_date, ce.start_time');
  });

  test('does not propose a slot on an all-day event', async () => {
    stubOpenAi(
      blankPlan({
        kind: 'schedule_event',
        summary: 'Block an hour next Monday.',
        eventTitle: 'Focus block',
        durationMinutes: 60,
        windowStart: '2027-01-04',
        windowEnd: '2027-01-05',
        preferredTime: 'morning',
        calendarName: 'Focus time',
      }),
    );
    const sql = createMockSql([
      [],
      FOCUS_CALENDARS,
      [
        {
          id: 'ev-holiday',
          title: 'Bank holiday',
          date: '2027-01-04',
          start: '00:00',
          duration: 1440,
          calendar: 'c-personal',
          allDay: true,
          recurrenceRule: null,
          excludedDates: [],
          prepMinutes: 0,
          travelBeforeMinutes: 0,
          travelAfterMinutes: 0,
        },
      ],
    ]);

    const response = await handleCommandPlan(
      sql,
      USER_ID,
      { instruction: 'Block an hour next Monday morning', today: '2026-12-29' },
      ENV,
    );
    expect(response.status).toBe(200);
    const { plan } = await expectContractResponse('ai.commandPlan', response);
    expect(plan.kind).toBe('schedule_event');
    expect(plan.event?.date).not.toBe('2027-01-04');
    expect(plan.event).toMatchObject({ date: '2027-01-05', start: '09:00' });
  });

  test('does not propose a slot on a Google calendar event', async () => {
    const connection = {
      userId: USER_ID,
      email: 'person@example.com',
      refreshTokenEncrypted: await encryptToken('refresh-1', GOOGLE_KEY),
      accessTokenEncrypted: await encryptToken('access-1', GOOGLE_KEY),
      accessTokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
      selectedCalendars: [
        {
          id: 'person@example.com',
          name: 'Personal',
          color: '#9fe1e7',
          primary: true,
          readOnly: false,
        },
      ],
      needsReauth: false,
    };
    const fetchMock = vi.fn(async (input) => {
      const url = String(input);
      if (url.includes('googleapis.com')) {
        return Response.json({
          items: [
            {
              id: 'g-meet',
              summary: 'Google standup',
              start: { dateTime: '2027-01-04T09:00:00Z' },
              end: { dateTime: '2027-01-04T17:00:00Z' },
            },
          ],
        });
      }
      return {
        ok: true,
        json: async () => ({
          output_text: JSON.stringify(
            blankPlan({
              kind: 'schedule_event',
              summary: 'Block an hour next Monday.',
              eventTitle: 'Focus block',
              durationMinutes: 60,
              windowStart: '2027-01-04',
              windowEnd: '2027-01-05',
              preferredTime: 'morning',
              calendarName: 'Focus time',
            }),
          ),
        }),
      };
    });
    vi.stubGlobal('fetch', fetchMock);
    const sql = createMockSql([[], FOCUS_CALENDARS, [connection], []]);

    const response = await handleCommandPlan(
      sql,
      USER_ID,
      { instruction: 'Block an hour next Monday morning', today: '2026-12-29' },
      GOOGLE_ENV,
    );
    expect(response.status).toBe(200);
    const { plan } = await expectContractResponse('ai.commandPlan', response);
    expect(plan.kind).toBe('schedule_event');
    expect(plan.event?.date).not.toBe('2027-01-04');
    expect(plan.event).toMatchObject({ date: '2027-01-05', start: '09:00' });
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes('googleapis.com'))).toBe(
      true,
    );
  });

  test('does not drop a busy event the old unordered LIMIT 1000 would omit', async () => {
    stubOpenAi(
      blankPlan({
        kind: 'schedule_event',
        summary: 'Block an hour next Monday.',
        eventTitle: 'Focus block',
        durationMinutes: 60,
        windowStart: '2027-01-04',
        windowEnd: '2027-01-04',
        preferredTime: 'morning',
        calendarName: 'Focus time',
      }),
    );
    const fillers = Array.from({ length: 1000 }, (_, index) => ({
      id: `ev-fill-${index}`,
      title: `Filler ${index}`,
      date: '2027-01-04',
      start: '16:00',
      duration: 15,
      calendar: 'c-personal',
      allDay: false,
      recurrenceRule: null,
      excludedDates: [],
      prepMinutes: 0,
      travelBeforeMinutes: 0,
      travelAfterMinutes: 0,
    }));
    const busy = {
      id: 'ev-busy',
      title: 'Offsite',
      date: '2027-01-04',
      start: '09:00',
      duration: 480,
      calendar: 'c-personal',
      allDay: false,
      recurrenceRule: null,
      excludedDates: [],
      prepMinutes: 0,
      travelBeforeMinutes: 0,
      travelAfterMinutes: 0,
    };
    /** @type {any} */
    const sql = vi.fn(async (strings) => {
      const text = Array.isArray(strings) ? strings.join('?') : '';
      if (text.includes('FROM task_projects')) return [];
      if (text.includes('FROM users u')) return FOCUS_CALENDARS;
      if (text.includes('FROM calendar_events ce')) {
        // Reproduce the old silent cap: an unordered LIMIT 1000 keeps the
        // fillers and drops the later busy row.
        if (text.includes('LIMIT 1000')) return fillers;
        return [...fillers, busy];
      }
      return [];
    });

    const response = await handleCommandPlan(
      sql,
      USER_ID,
      { instruction: 'Block an hour next Monday morning', today: '2026-12-29' },
      ENV,
    );
    expect(response.status).toBe(200);
    const { plan } = await expectContractResponse('ai.commandPlan', response);
    expect(plan.kind).toBe('schedule_event');
    expect(plan.event).toBeNull();
    expect(plan.alternatives).toEqual([]);
  });

  test('hydrates search plan for broad cross-app queries', async () => {
    stubOpenAi(
      blankPlan({
        kind: 'search',
        summary: 'Show everything related to car insurance.',
        query: 'car insurance',
        scope: 'all',
      }),
    );
    const response = await handleCommandPlan(
      createMockSql([[], []]),
      USER_ID,
      { instruction: 'Show me everything related to my car insurance', today: '2026-12-29' },
      ENV,
    );
    expect(response.status).toBe(200);
    const { plan } = await expectContractResponse('ai.commandPlan', response);
    expect(plan).toEqual({
      kind: 'search',
      requiresConfirmation: false,
      title: 'Search for "car insurance"',
      summary: 'Show everything related to car insurance.',
      query: 'car insurance',
      scope: 'all',
    });
  });
});
