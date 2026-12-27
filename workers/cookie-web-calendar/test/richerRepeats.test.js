import { test, expect } from 'vitest';
import {
  expandEventsPage,
  buildRecurrenceRule,
  validRepeatPattern,
} from '../../../shared/recurrence.js';

const master = { id: 'review', date: '2026-01-07', start: '12:00' };
test('alternating weeks stay anchored to Monday across range boundaries', () => {
  const recurrenceRule = buildRecurrenceRule('weekly', '2026-02-02', ['MO', 'WE'], 2);
  expect(recurrenceRule).toBe('WEEKLY;INTERVAL=2;BYDAY=MO,WE;UNTIL=2026-02-02');
  const { events } = expandEventsPage([{ ...master, recurrenceRule }], undefined, {
    from: '2026-01-08',
    to: '2026-02-28',
  });
  expect(events.map((e) => e.date)).toEqual(['2026-01-19', '2026-01-21', '2026-02-02']);
});
test('a last weekday can fall in week four or five and never precedes the start', () => {
  const recurrenceRule = buildRecurrenceRule('monthly', null, null, 1, '-1FR');
  const { events } = expandEventsPage(
    [{ ...master, date: '2026-01-31', recurrenceRule }],
    undefined,
    { from: '2026-01-01', to: '2026-05-31' },
  );
  expect(events.map((e) => e.date)).toEqual([
    '2026-02-27',
    '2026-03-27',
    '2026-04-24',
    '2026-05-29',
  ]);
  expect(validRepeatPattern('weekly', 1, '-1FR')).toBe(false);
  expect(validRepeatPattern('monthly', 1, '5FR')).toBe(false);
  expect(validRepeatPattern('weekly', 1.5)).toBe(false);
});
