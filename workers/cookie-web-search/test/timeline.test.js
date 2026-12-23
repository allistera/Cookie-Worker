import { describe, expect, it } from 'vitest';
import {
  TIMELINE_KINDS,
  loadTimeline,
  parseTimelineQuery,
  timelineQuestion,
} from '../src/timeline.js';
import { createMockSql } from './helpers.js';

const PROJECT = '7d4f1a52-1b6e-4c8e-9d3a-2f5b6c7d8e9f';
const parse = (/** @type {string} */ query) =>
  parseTimelineQuery(new URL(`https://search.test/timeline?${query}`));
const base = 'from=2026-12-21&to=2026-12-28&timeZone=Europe/London';

describe('parseTimelineQuery', () => {
  it('reads a window with every kind by default', () => {
    expect(parse(base)).toEqual({
      from: '2026-12-21',
      to: '2026-12-28',
      timeZone: 'Europe/London',
      kinds: new Set(TIMELINE_KINDS),
      person: null,
      project: null,
    });
    expect(TIMELINE_KINDS).toEqual([
      'mail_received',
      'mail_sent',
      'task_created',
      'task_completed',
      'task_reopened',
      'task_deleted',
      'document_created',
      'document_edited',
    ]);
  });

  it('narrows to the types asked for', () => {
    expect(parse(`${base}&types=mail_sent,task_created`)).toMatchObject({
      kinds: new Set(['mail_sent', 'task_created']),
    });
  });

  it.each([
    ['types=mail_sent,x', 'Unknown activity type: x.'],
    ['from=2026-12-2&to=2026-12-28&timeZone=UTC', 'from and to must be dates.'],
    ['from=2026-12-21&to=2026-13-01&timeZone=UTC', 'from and to must be dates.'],
    ['from=2026-12-21&to=2026-12-21&timeZone=UTC', 'Choose a window of 1 to 31 days.'],
    ['from=2026-12-01&to=2027-01-02&timeZone=UTC', 'Choose a window of 1 to 31 days.'],
    ['from=2026-12-21&to=2026-12-28&timeZone=Mars/Base', 'Unknown time zone.'],
    ['project=nope', 'project must be a project id.'],
  ])('refuses %s', (query, error) => {
    const full = query.startsWith('from=') ? query : `${base}&${query}`;
    expect(parse(full)).toEqual({ error });
  });

  it('accepts a 31-day window', () => {
    expect(parse('from=2026-12-01&to=2027-01-01&timeZone=UTC')).not.toHaveProperty('error');
  });

  it('matches a person on mail only', () => {
    const query = /** @type {any} */ (parse(`${base}&person=%20James@Example.COM%20`));
    expect(query.person).toBe('james@example.com');
    expect(query.kinds).toEqual(new Set(['mail_received', 'mail_sent']));
    expect(parse(`${base}&person=`)).toMatchObject({ person: null });
  });

  it('matches a project on tasks only', () => {
    const query = /** @type {any} */ (
      parse(`${base}&project=${PROJECT}&types=mail_sent,task_completed`)
    );
    expect(query.project).toBe(PROJECT);
    expect(query.kinds).toEqual(new Set(['task_completed']));
  });
});

describe('loadTimeline', () => {
  const USER = 'b6f1c7a2-0d3e-4f5a-8b9c-1d2e3f4a5b6c';
  const query = (/** @type {string} */ extra = '') =>
    /** @type {import('../src/timeline.js').TimelineQuery} */ (parse(`${base}${extra}`));
  const mail = (/** @type {object} */ fields) => ({
    id: 'm1',
    is_sent: false,
    sent_at: new Date('2026-12-23T09:00:00Z'),
    subject: 'Proposal',
    from_name: 'James Ward',
    from_address: 'james@example.com',
    recipients: { to: ['me@example.com'] },
    ...fields,
  });

  it('asks only the tables the kinds need', async () => {
    const sql = createMockSql([[mail({})]]);
    const result = await loadTimeline(sql, USER, query('&types=mail_received'));
    expect(sql.calls).toHaveLength(1);
    expect(sql.calls[0].text).toContain('FROM messages');
    expect(result).toEqual({
      truncated: false,
      items: [
        {
          id: 'mail:m1',
          kind: 'mail_received',
          at: '2026-12-23T09:00:00.000Z',
          title: 'Proposal',
          person: { name: 'James Ward', address: 'james@example.com' },
          project: null,
          ai: false,
          ref: 'm1',
        },
      ],
    });
  });

  it('names who sent mail went to, and untitled things', async () => {
    const sql = createMockSql([
      [
        mail({
          id: 's1',
          is_sent: true,
          subject: '  ',
          recipients: { to: [{ name: 'Ann', address: 'ann@example.com' }, 'b@example.com'] },
        }),
        mail({
          id: 's2',
          is_sent: true,
          sent_at: new Date('2026-12-23T08:00:00Z'),
          recipients: { to: ['Cara@Example.com'] },
        }),
      ],
    ]);
    const { items } = await loadTimeline(sql, USER, query('&types=mail_sent'));
    expect(items.map(({ kind, title, person }) => ({ kind, title, person }))).toEqual([
      {
        kind: 'mail_sent',
        title: '(no subject)',
        person: { name: 'Ann', address: 'ann@example.com' },
      },
      { kind: 'mail_sent', title: 'Proposal', person: { name: null, address: 'Cara@Example.com' } },
    ]);
  });

  it('shapes task and document rows', async () => {
    const sql = createMockSql([
      [
        {
          id: 'a1',
          task_id: 't1',
          task_title: 'Review proposal',
          action: 'completed',
          occurred_at: new Date('2026-12-23T12:00:00Z'),
          live: true,
          project_id: 'p1',
          project_name: 'Website',
        },
        {
          id: 'a2',
          task_id: 't2',
          task_title: 'Old task',
          action: 'deleted',
          occurred_at: new Date('2026-12-23T08:00:00Z'),
          live: false,
          project_id: null,
          project_name: null,
        },
      ],
      [
        {
          id: 'd1',
          title: 'Requirements',
          at: new Date('2026-12-23T10:30:00Z'),
          ai: true,
          hour: 'x',
        },
      ],
      [{ id: 'd2', title: '', created_at: new Date('2026-12-23T07:00:00Z') }],
    ]);
    const { items } = await loadTimeline(
      sql,
      USER,
      query('&types=task_completed,task_deleted,document_edited,document_created'),
    );
    expect(items).toEqual([
      expect.objectContaining({
        id: 'task:a1',
        kind: 'task_completed',
        ref: 't1',
        project: { id: 'p1', name: 'Website' },
      }),
      expect.objectContaining({
        id: 'document:d1:2026-12-23T10:30:00.000Z',
        kind: 'document_edited',
        title: 'Requirements',
        ai: true,
        ref: 'd1',
      }),
      expect.objectContaining({
        id: 'task:a2',
        kind: 'task_deleted',
        title: 'Old task',
        ref: null,
        project: null,
      }),
      expect.objectContaining({
        id: 'document-created:d2',
        kind: 'document_created',
        title: 'Untitled',
        ref: 'd2',
      }),
    ]);
  });

  it('caps the window at 500 newest', async () => {
    const rows = Array.from({ length: 501 }, (_, index) =>
      mail({ id: `m${index}`, sent_at: new Date(Date.UTC(2026, 11, 23, 12) - index * 60_000) }),
    );
    const { items, truncated } = await loadTimeline(
      createMockSql([rows]),
      USER,
      query('&types=mail_received'),
    );
    expect(items).toHaveLength(500);
    expect(items[0].ref).toBe('m0');
    expect(items.at(-1)?.ref).toBe('m499');
    expect(truncated).toBe(true);
  });
});

describe('timelineQuestion', () => {
  // A Wednesday.
  const NOW = '2026-12-23T10:00';
  it.each([
    ['What did I work on last Tuesday?', '2026-12-22', '2026-12-23'],
    ['what did I do yesterday', '2026-12-22', '2026-12-23'],
    ['What did I work on today?', '2026-12-23', '2026-12-24'],
    ['What did I get done this week?', '2026-12-21', '2026-12-24'],
    ['What did I work on last week?', '2026-12-14', '2026-12-21'],
    ['What did I do on Monday?', '2026-12-21', '2026-12-22'],
    ['what did I work on wednesday', '2026-12-23', '2026-12-24'],
    ['What have I been doing this week?', '2026-12-21', '2026-12-24'],
    ['What did I work on 2026-12-01?', '2026-12-01', '2026-12-02'],
    ['So, what did I actually get done yesterday', '2026-12-22', '2026-12-23'],
    // The first day named wins over a later aside.
    ['What did I work on yesterday, not today?', '2026-12-22', '2026-12-23'],
    ['What did I do on Monday rather than last week?', '2026-12-21', '2026-12-22'],
  ])('reads %s', (question, from, to) => {
    expect(timelineQuestion(question, NOW)).toEqual({ from, to });
  });

  it.each([
    'When is my dentist?',
    'What did Bob say about the roof?',
    'What did I work on?',
    'What did I work on 2026-13-40?',
    'What did I mean when I wrote ' +
      'that the spreadsheet formula '.repeat(4) +
      'was done yesterday',
    `what did I\nchange in this log. ${'filler '.repeat(20)}work on yesterday`,
  ])('leaves %s alone', (question) => {
    expect(timelineQuestion(question, NOW)).toBeNull();
  });
});
