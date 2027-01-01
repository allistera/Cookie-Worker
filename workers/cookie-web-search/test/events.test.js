import { expect, test, vi } from 'vitest';
import { calendarQuestion, localNow, searchEvents } from '../src/events.js';
import { createMockSql } from './helpers.js';
import {
  PRIMARY,
  connectionRow,
  env as googleEnv,
  googleFetch,
  jsonResponse,
} from '../../cookie-web-calendar/test/googleFixtures.js';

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
  expect((await searchEvents(sql, 'user', query)).events.map((event) => event.id)).toEqual([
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
  expect(matches.events).toHaveLength(500);
  expect(matches.events[0].id).toBe('holiday');
  expect(matches.truncated).toBe(true);
  expect(
    (await searchEvents(sql, 'user', { now, text: 'holiday', direction: 'past' })).events,
  ).toEqual([]);
  expect(
    await searchEvents(sql, 'user', { now, text: 'holiday', direction: 'future' }),
  ).toMatchObject({ events: [{ id: 'holiday' }] });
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
  expect(hits.events.map((e) => e.id)).toEqual(['a:2026-06-29']);
});

test('caps recurring series before expansion and reports truncated', async () => {
  const series = Array.from({ length: 501 }, (_, i) => ({
    id: 'series' + String(i).padStart(3, '0'),
    title: 'Standup',
    date: '2026-01-05',
    start: '09:00',
    allDay: false,
    location: null,
    recurrenceRule: 'WEEKLY;BYDAY=MO',
  }));
  const sql = createMockSql([series]);
  const result = await searchEvents(sql, 'user', {
    now: '2026-06-01T10:00',
    text: 'standup',
    direction: 'future',
  });
  expect(sql.calls[0].text).toContain('LIMIT');
  expect(result.truncated).toBe(true);
  expect(result.events).toHaveLength(500);
  expect(result.events.every((event) => event.id.startsWith('series'))).toBe(true);
});

test('includes matching Google events from the selected calendars', async () => {
  const fetchImpl = googleFetch({
    [`GET /calendars/${encodeURIComponent(PRIMARY.id)}/events`]: (url) => {
      expect(url.searchParams.get('q')).toBe('dentist');
      return jsonResponse({
        items: [
          {
            id: 'g1',
            summary: 'Dentist',
            location: 'Bath',
            start: { dateTime: '2026-06-03T09:00:00Z' },
            end: { dateTime: '2026-06-03T09:30:00Z' },
          },
          {
            id: 'g2',
            summary: 'Planning',
            start: { dateTime: '2026-06-03T11:00:00Z' },
            end: { dateTime: '2026-06-03T12:00:00Z' },
          },
        ],
      });
    },
    [`GET /calendars/${encodeURIComponent('work@group.calendar.google.com')}/events`]: () =>
      jsonResponse({ items: [] }),
  });
  const sql = createMockSql([[await connectionRow()], []]);
  const result = await searchEvents(
    sql,
    'user',
    { now: '2026-06-01T10:00', text: 'dentist', direction: 'future', timeZone: 'UTC' },
    googleEnv,
    { fetchImpl },
  );
  expect(result.googleError).toBeNull();
  expect(result.events).toEqual([
    {
      type: 'event',
      id: `google:${PRIMARY.id}:g1`,
      title: 'Dentist',
      date: '2026-06-03',
      start: '09:00',
      allDay: false,
      location: 'Bath',
    },
  ]);
});

test('keeps native hits and reports a Google listing failure', async () => {
  const native = {
    id: 'n1',
    title: 'Dentist',
    date: '2026-06-03',
    start: '09:00',
    allDay: false,
    location: 'Bath',
  };
  const fetchImpl = vi.fn(async () => {
    throw new Error('google down');
  });
  const sql = createMockSql([[await connectionRow()], [native]]);
  const result = await searchEvents(
    sql,
    'user',
    { now: '2026-06-01T10:00', text: 'dentist', timeZone: 'UTC' },
    googleEnv,
    { fetchImpl },
  );
  expect(result.events.map((event) => event.id)).toEqual(['n1']);
  expect(result.googleError).toBe(
    'Events from the Google calendar "Personal" could not be loaded.',
  );
});
