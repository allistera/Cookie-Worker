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
