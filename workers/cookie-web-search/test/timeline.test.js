import { describe, expect, it } from 'vitest';
import { TIMELINE_KINDS, parseTimelineQuery } from '../src/timeline.js';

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
