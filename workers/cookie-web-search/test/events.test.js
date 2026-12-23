import { expect, test } from 'vitest';
import { calendarQuestion, localNow, searchEvents } from '../src/events.js';
import { createMockSql } from './helpers.js';

test('separates past and future using local time on the same day, including an old weekly series', async () => {
  const now = localNow('Europe/London', new Date('2026-06-01T09:30:00Z'));
  expect(now).toBe('2026-06-01T10:30');
  const series = {
    id: 'a',
    title: 'Dentist',
    date: '2016-05-30',
    start: '10:00',
    allDay: false,
    location: null,
    recurrenceRule: 'WEEKLY;BYDAY=MO,WE',
  };
  const sql = createMockSql([
    [series, { ...series, id: 'b', start: '11:00', recurrenceRule: null, date: '2026-06-01' }],
  ]);
  const query = calendarQuestion('When is my next dentist appointment?', now);
  expect(query).toEqual({ text: 'dentist', direction: 'future', now });
  if (!query) throw new Error('Missing query');
  expect((await searchEvents(sql, 'user', query)).map((event) => event.id)).toEqual([
    'b',
    'a:2026-06-03',
  ]);
  expect(calendarQuestion('What is on my calendar tomorrow?', now)).toEqual({
    text: '',
    after: '2026-06-02',
    before: '2026-06-03',
    now,
  });
  expect(calendarQuestion('Tell me', now)).toBeNull();
});

test('a current all-day event stays upcoming and the cap follows expansion', async () => {
  const now = '2026-06-01T11:00';
  const current = {
    id: 'holiday',
    title: 'Holiday',
    date: '2026-06-01',
    allDay: true,
    start: '00:00',
    location: null,
  };
  const old = Array.from({ length: 500 }, (_, i) => ({
    ...current,
    id: 'old' + i,
    date: '2010-01-01',
    recurrenceRule: 'YEARLY;UNTIL=2015-01-01',
  }));
  const sql = createMockSql([[...old, current], [current], [current]]);
  const matches = await searchEvents(sql, 'user', { now, text: 'holiday' });
  expect(matches).toHaveLength(500);
  expect(matches[0].id).toBe('holiday');
  expect(await searchEvents(sql, 'user', { now, text: 'holiday', direction: 'past' })).toEqual([]);
  expect(
    await searchEvents(sql, 'user', { now, text: 'holiday', direction: 'future' }),
  ).toMatchObject([{ id: 'holiday' }]);
});

test('looks past a skipped fortnightly meeting when finding the next one', async () => {
  const sql = createMockSql([
    [
      {
        id: 'a',
        title: 'Review',
        date: '2026-06-01',
        start: '09:00',
        recurrenceRule: 'WEEKLY;INTERVAL=2',
        excludedDates: ['2026-06-15'],
      },
    ],
  ]);
  const hits = await searchEvents(sql, 'user', {
    now: '2026-06-02T09:00',
    text: 'Review',
    direction: 'future',
  });
  expect(hits.map((e) => e.id)).toEqual(['a:2026-06-29']);
});
