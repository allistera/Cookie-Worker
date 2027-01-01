import { describe, expect, test } from 'vitest';
import {
  classifyWaitingState,
  createContactDate,
  deleteContactDate,
  formatContactDate,
  getPersonDetail,
  listPeople,
  updateContactDate,
  updateKeepInTouch,
  validContactDate,
} from '../src/people.js';
import { createMockSql } from './helpers.js';

const USER_ID = '99999999-9999-4999-8999-999999999999';
const DATE_ID = '11111111-1111-4111-8111-111111111111';
const THREAD_A = '22222222-2222-4222-8222-222222222222';
const THREAD_B = '33333333-3333-4333-8333-333333333333';
const THREAD_C = '44444444-4444-4444-8444-444444444444';
const MSG_A = '55555555-5555-4555-8555-555555555555';
const MSG_B = '66666666-6666-4666-8666-666666666666';
const MSG_C = '77777777-7777-4777-8777-777777777777';

describe('date helpers', () => {
  test('validates calendar dates including leap birthdays without a year', () => {
    expect(validContactDate(2, 29, null)).toBe(true);
    expect(validContactDate(2, 29, 2024)).toBe(true);
    expect(validContactDate(2, 29, 2025)).toBe(false);
    expect(validContactDate(4, 31, null)).toBe(false);
    expect(validContactDate(13, 1, null)).toBe(false);
  });

  test('computes upcoming yearly occurrence, countdown, and turning age', () => {
    const upcoming = formatContactDate(
      {
        id: DATE_ID,
        address: 'alex@example.com',
        label: 'Birthday',
        kind: 'birthday',
        month: 1,
        day: 10,
        year: 1990,
        repeats_yearly: true,
      },
      '2026-12-28',
    );
    expect(upcoming).toMatchObject({
      nextOccurrence: '2027-01-10',
      daysUntil: 13,
      upcomingYears: 37,
    });

    const leap = formatContactDate(
      {
        id: DATE_ID,
        address: 'alex@example.com',
        label: 'Birthday',
        kind: 'birthday',
        month: 2,
        day: 29,
        year: null,
        repeats_yearly: true,
      },
      '2026-12-28',
    );
    // 2027 is not a leap year, so occurrence clamps to Feb 28.
    expect(leap.nextOccurrence).toBe('2027-02-28');
  });

  test('classifies waiting-on-reply states', () => {
    expect(
      classifyWaitingState(
        { is_sent: false, is_archived: false, is_unread: false, sent_at: '2026-12-20T10:00:00Z' },
        '2026-12-28',
      ),
    ).toBe('waiting_on_you');
    expect(
      classifyWaitingState(
        { is_sent: false, is_archived: true, is_unread: false, sent_at: '2026-12-20T10:00:00Z' },
        '2026-12-28',
      ),
    ).toBeNull();
    expect(
      classifyWaitingState(
        {
          is_sent: true,
          follow_up_at: null,
          sent_at: '2026-12-20T10:00:00Z',
        },
        '2026-12-28',
      ),
    ).toBe('waiting_on_them');
    expect(
      classifyWaitingState(
        {
          is_sent: true,
          follow_up_at: null,
          sent_at: '2026-10-01T10:00:00Z',
        },
        '2026-12-28',
      ),
    ).toBeNull();
    expect(
      classifyWaitingState(
        {
          is_sent: true,
          follow_up_at: '2026-12-30T09:00:00Z',
          sent_at: '2026-10-01T10:00:00Z',
        },
        '2026-12-28',
      ),
    ).toBe('waiting_on_them');
  });
});

describe('listPeople', () => {
  test('builds directory, keep-in-touch suggestions, due reminders, and upcoming dates', async () => {
    const sql = createMockSql([
      [
        {
          address: 'alex@example.com',
          name: 'Alex Morgan',
          company: 'Northwind',
          role: 'Design Lead',
          linkedin_url: null,
          keep_in_touch_days: null,
          keep_in_touch_next_at: null,
          keep_in_touch_dismissed_at: null,
          sent_count: 6,
          received_count: 8,
          total_count: 14,
          last_contact_at: '2026-08-10T10:00:00.000Z',
          first_contact_at: '2025-01-05T10:00:00.000Z',
          blocked: false,
        },
        {
          address: 'sam@example.com',
          name: 'Sam Patel',
          company: 'Studio',
          role: 'Founder',
          linkedin_url: null,
          keep_in_touch_days: 30,
          keep_in_touch_next_at: '2026-12-25',
          keep_in_touch_dismissed_at: null,
          sent_count: 3,
          received_count: 3,
          total_count: 6,
          last_contact_at: '2026-12-20T10:00:00.000Z',
          first_contact_at: '2026-01-01T10:00:00.000Z',
          blocked: false,
        },
      ],
      [{ address: 'sam@example.com', waiting_on_you: 1, waiting_on_them: 0 }],
      [{ address: 'sam@example.com', open_commitments: 2 }],
      [
        {
          id: DATE_ID,
          address: 'alex@example.com',
          label: 'Birthday',
          kind: 'birthday',
          month: 1,
          day: 5,
          year: 1992,
          repeats_yearly: true,
        },
      ],
    ]);

    const response = await listPeople(
      sql,
      USER_ID,
      new URL('https://example.test/messages/people?today=2026-12-28'),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    const body = await response.json();

    expect(body.people).toHaveLength(2);
    expect(body.suggestions).toEqual([
      expect.objectContaining({
        address: 'alex@example.com',
        name: 'Alex Morgan',
        totalCount: 14,
        daysSinceContact: 140,
      }),
    ]);
    expect(body.dueReminders).toEqual([
      expect.objectContaining({
        address: 'sam@example.com',
        keepInTouch: expect.objectContaining({ days: 30, nextAt: '2026-12-25', overdue: true }),
      }),
    ]);
    expect(body.upcomingDates).toEqual([
      expect.objectContaining({
        id: DATE_ID,
        address: 'alex@example.com',
        personName: 'Alex Morgan',
        nextOccurrence: '2027-01-05',
        daysUntil: 8,
      }),
    ]);
  });

  test('bounds default directory mail history to the documented window', async () => {
    const sql = createMockSql([[], [], [], []]);
    await listPeople(
      sql,
      USER_ID,
      new URL('https://example.test/messages/people?today=2026-12-28'),
    );
    expect(sql.calls[0].text).toContain("m.sent_at >= (?::date - (?::int * interval '1 day'))");
    expect(sql.calls[0].values).toContain('2026-12-28');
    expect(sql.calls[0].values).toContain(180);
    expect(sql.calls[0].values).toContain(true);
  });

  test('does not bound directory mail history when searching', async () => {
    const sql = createMockSql([[], [], [], []]);
    await listPeople(sql, USER_ID, new URL('https://example.test/messages/people?q=alex'));
    expect(sql.calls[0].values).toContain(false);
  });
});

describe('getPersonDetail', () => {
  test('orders waiting-on-reply conversations first and splits upcoming vs past events', async () => {
    const sql = createMockSql([
      // profile + stats
      [
        {
          name: 'Alex Morgan',
          company: 'Northwind',
          role: 'Director',
          linkedin_url: 'https://linkedin.com/in/alex',
          notes: 'Met at summit',
          keep_in_touch_days: null,
          keep_in_touch_next_at: null,
          keep_in_touch_dismissed_at: null,
          sent_count: 5,
          received_count: 6,
          total_count: 11,
          last_contact_at: '2026-08-01T12:00:00.000Z',
          first_contact_at: '2025-02-01T12:00:00.000Z',
          screening: null,
        },
      ],
      // conversations (raw newest first)
      [
        {
          id: MSG_A,
          thread_id: THREAD_A,
          from_name: 'Alex Morgan',
          from_address: 'alex@example.com',
          recipients: {},
          subject: 'Archived thread',
          snippet: 'All done',
          sent_at: '2026-12-27T10:00:00.000Z',
          is_sent: false,
          is_unread: false,
          is_archived: true,
          is_starred: false,
          scheduled_for: null,
          follow_up_at: null,
          has_html: false,
          message_count: 4,
          has_attachments: false,
        },
        {
          id: MSG_B,
          thread_id: THREAD_B,
          from_name: 'Me',
          from_address: 'me@example.com',
          recipients: { to: [{ address: 'alex@example.com' }] },
          subject: 'Waiting on Alex',
          snippet: 'Any thoughts?',
          sent_at: '2026-12-24T10:00:00.000Z',
          is_sent: true,
          is_unread: false,
          is_archived: false,
          is_starred: false,
          scheduled_for: null,
          follow_up_at: null,
          has_html: false,
          message_count: 2,
          has_attachments: false,
        },
        {
          id: MSG_C,
          thread_id: THREAD_C,
          from_name: 'Alex Morgan',
          from_address: 'alex@example.com',
          recipients: {},
          subject: 'Needs my reply',
          snippet: 'Can we meet Friday?',
          sent_at: '2026-12-22T10:00:00.000Z',
          is_sent: false,
          is_unread: true,
          is_archived: false,
          is_starred: false,
          scheduled_for: null,
          follow_up_at: null,
          has_html: true,
          message_count: 1,
          has_attachments: true,
        },
      ],
      // files
      [
        {
          id: '88888888-8888-4888-8888-888888888888',
          filename: 'proposal.pdf',
          content_type: 'application/pdf',
          size_bytes: '42000',
          downloadable: true,
          embedded: false,
          message_id: MSG_C,
          subject: 'Needs my reply',
          is_sent: false,
          is_unread: true,
          is_starred: false,
          is_archived: false,
          sent_at: '2026-12-22T10:00:00.000Z',
        },
      ],
      // commitments
      [
        {
          id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          status: 'open',
          quote: 'I will send the updated mockups',
          dueOn: '2026-12-30',
          autoCompleted: false,
          taskId: null,
          message: { id: MSG_B, is_sent: true, subject: 'Waiting on Alex' },
        },
      ],
      // dates
      [
        {
          id: DATE_ID,
          address: 'alex@example.com',
          label: 'Birthday',
          kind: 'birthday',
          month: 3,
          day: 14,
          year: 1989,
          repeats_yearly: true,
        },
      ],
      // calendar events
      [
        {
          id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          title: '1:1 with Alex Morgan',
          description: null,
          location: 'Zoom',
          date: '2027-01-04',
          start: '10:00',
          duration: 30,
          allDay: false,
          recurrenceRule: null,
          excludedDates: [],
          calendar: 'cal-1',
          calendarName: 'Work',
          calendarColor: '#2563eb',
          response: 'accepted',
          messageId: null,
        },
        {
          id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
          title: 'Kickoff with Alex Morgan',
          description: null,
          location: null,
          date: '2026-11-12',
          start: '14:00',
          duration: 60,
          allDay: false,
          recurrenceRule: null,
          excludedDates: [],
          calendar: 'cal-1',
          calendarName: 'Work',
          calendarColor: '#2563eb',
          response: null,
          messageId: null,
        },
      ],
      // standalone invitations
      [],
    ]);

    const response = await getPersonDetail(
      sql,
      USER_ID,
      new URL(
        'https://example.test/messages/people/detail?address=Alex%40Example.com&today=2026-12-28',
      ),
    );
    expect(response.status).toBe(200);
    const body = await response.json();

    expect(body.person.keepInTouch.suggested).toBe(true);
    expect(body.conversations.map((/** @type {any} */ c) => [c.subject, c.waitingState])).toEqual([
      ['Needs my reply', 'waiting_on_you'],
      ['Waiting on Alex', 'waiting_on_them'],
      ['Archived thread', null],
    ]);
    expect(body.files).toHaveLength(1);
    expect(body.files[0]).toMatchObject({ filename: 'proposal.pdf', direction: 'received' });
    expect(body.commitments[0].direction).toBe('from_you');
    expect(body.events.upcoming.map((/** @type {any} */ e) => e.title)).toEqual([
      '1:1 with Alex Morgan',
    ]);
    expect(body.events.past.map((/** @type {any} */ e) => e.title)).toEqual([
      'Kickoff with Alex Morgan',
    ]);
    expect(body.dates[0]).toMatchObject({ label: 'Birthday', nextOccurrence: '2027-03-14' });
  });

  test('rejects invalid addresses', async () => {
    const sql = createMockSql();
    const response = await getPersonDetail(
      sql,
      USER_ID,
      new URL('https://example.test/messages/people/detail?address=not-valid'),
    );
    expect(response.status).toBe(400);
  });
});

describe('keep in touch and dates mutations', () => {
  test('sets, snoozes, and dismisses keep-in-touch reminders', async () => {
    const sqlSet = createMockSql([
      [
        {
          keep_in_touch_days: 90,
          keep_in_touch_next_at: '2027-03-28',
          keep_in_touch_dismissed_at: null,
        },
      ],
    ]);
    const resSet = await updateKeepInTouch(sqlSet, USER_ID, {
      address: 'alex@example.com',
      action: 'set',
      days: 90,
      today: '2026-12-28',
    });
    expect(resSet.status).toBe(200);
    expect((await resSet.json()).keepInTouch).toMatchObject({ days: 90, nextAt: '2027-03-28' });

    const sqlBad = createMockSql();
    const resBad = await updateKeepInTouch(sqlBad, USER_ID, {
      address: 'alex@example.com',
      action: 'set',
      days: 2,
    });
    expect(resBad.status).toBe(400);
  });

  test('creates, updates, and deletes contact dates with validation', async () => {
    const sqlCreate = createMockSql([
      [
        {
          id: DATE_ID,
          address: 'alex@example.com',
          label: 'Birthday',
          kind: 'birthday',
          month: 5,
          day: 20,
          year: 1991,
          repeats_yearly: true,
        },
      ],
    ]);
    const created = await createContactDate(sqlCreate, USER_ID, {
      address: 'alex@example.com',
      kind: 'birthday',
      month: 5,
      day: 20,
      year: 1991,
      today: '2026-12-28',
    });
    expect(created.status).toBe(201);
    expect((await created.json()).date).toMatchObject({
      id: DATE_ID,
      label: 'Birthday',
      nextOccurrence: '2027-05-20',
    });

    const invalid = await createContactDate(createMockSql(), USER_ID, {
      address: 'alex@example.com',
      kind: 'custom',
      label: 'Renewal',
      month: 2,
      day: 30,
      repeatsYearly: true,
    });
    expect(invalid.status).toBe(400);

    const updated = await updateContactDate(
      createMockSql([
        [
          {
            id: DATE_ID,
            address: 'alex@example.com',
            label: 'Work anniversary',
            kind: 'anniversary',
            month: 5,
            day: 21,
            year: 2020,
            repeats_yearly: true,
          },
        ],
      ]),
      USER_ID,
      {
        id: DATE_ID,
        kind: 'anniversary',
        label: 'Work anniversary',
        month: 5,
        day: 21,
        year: 2020,
        today: '2026-12-28',
      },
    );
    expect(updated.status).toBe(200);
    expect((await updated.json()).date.label).toBe('Work anniversary');

    const deleted = await deleteContactDate(createMockSql([[{ id: DATE_ID }]]), USER_ID, DATE_ID);
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ deleted: true, id: DATE_ID });
  });
});
