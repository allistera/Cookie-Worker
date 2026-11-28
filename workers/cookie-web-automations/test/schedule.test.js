import { describe, expect, test } from 'vitest';
import { localDate, nextRunAt, normalizeTrigger, TriggerError } from '../src/schedule.js';

const EVERY_DAY = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/** @param {Partial<{time: string, days: string[], timeZone: string}>} [overrides] */
function trigger(overrides = {}) {
  return normalizeTrigger({
    type: 'schedule',
    time: '00:00',
    days: EVERY_DAY,
    timeZone: 'Europe/London',
    ...overrides,
  });
}

describe('normalizeTrigger', () => {
  test('keeps a complete schedule, with its days in week order', () => {
    expect(
      normalizeTrigger({
        type: 'schedule',
        time: '07:30',
        days: ['fri', 'mon', 'mon'],
        timeZone: ' America/New_York ',
        extra: 'dropped',
      }),
    ).toEqual({
      type: 'schedule',
      time: '07:30',
      days: ['mon', 'fri'],
      timeZone: 'America/New_York',
    });
  });

  test.each([
    ['a missing trigger', undefined],
    ['another type', { type: 'event', time: '07:30', days: ['mon'], timeZone: 'UTC' }],
    ['a 12-hour time', { type: 'schedule', time: '7:30pm', days: ['mon'], timeZone: 'UTC' }],
    ['an hour past 23', { type: 'schedule', time: '24:00', days: ['mon'], timeZone: 'UTC' }],
    ['no days', { type: 'schedule', time: '07:30', days: [], timeZone: 'UTC' }],
    [
      'an unknown day',
      { type: 'schedule', time: '07:30', days: ['mon', 'someday'], timeZone: 'UTC' },
    ],
    [
      'an unknown zone',
      { type: 'schedule', time: '07:30', days: ['mon'], timeZone: 'Mars/Olympus' },
    ],
    ['no zone', { type: 'schedule', time: '07:30', days: ['mon'] }],
  ])('refuses %s', (_label, input) => {
    expect(() => normalizeTrigger(input)).toThrow(TriggerError);
  });
});

describe('nextRunAt', () => {
  test('falls later the same day when the time has not passed yet', () => {
    expect(nextRunAt(trigger({ time: '18:00' }), new Date('2026-11-28T15:00:00Z'))).toEqual(
      new Date('2026-11-28T18:00:00Z'),
    );
  });

  test('falls on the next day once the time has passed, and never on the instant itself', () => {
    expect(nextRunAt(trigger(), new Date('2026-11-28T00:00:00Z'))).toEqual(
      new Date('2026-11-29T00:00:00Z'),
    );
  });

  test('keeps the wall-clock time in the schedule’s own zone', () => {
    // Midnight in New York in November is 05:00 UTC.
    expect(
      nextRunAt(trigger({ timeZone: 'America/New_York' }), new Date('2026-11-28T15:00:00Z')),
    ).toEqual(new Date('2026-11-29T05:00:00Z'));
  });

  test('stays at the same wall-clock time across a clock change', () => {
    // British clocks go forward on 29 March 2026: 09:00 is 09:00 UTC the day
    // before and 08:00 UTC the day after.
    const nineOClock = trigger({ time: '09:00' });
    expect(nextRunAt(nineOClock, new Date('2026-03-28T08:00:00Z'))).toEqual(
      new Date('2026-03-28T09:00:00Z'),
    );
    expect(nextRunAt(nineOClock, new Date('2026-03-28T09:00:00Z'))).toEqual(
      new Date('2026-03-29T08:00:00Z'),
    );
  });

  test('runs at the instant the clocks jump when its time falls in the skipped hour', () => {
    // New York goes from 02:00 straight to 03:00 on Sunday 8 March 2026, at
    // 07:00 UTC. 02:30 never happens that day: the run is at 03:00 local,
    // not at 01:30, an hour before the time asked for.
    const sunday = trigger({ time: '02:30', days: ['sun'], timeZone: 'America/New_York' });
    expect(nextRunAt(sunday, new Date('2026-03-07T12:00:00Z'))).toEqual(
      new Date('2026-03-08T07:00:00Z'),
    );
    // London skips 01:00 to 02:00 on 29 March 2026, at 01:00 UTC.
    expect(
      nextRunAt(trigger({ time: '01:30', days: ['sun'] }), new Date('2026-03-28T12:00:00Z')),
    ).toEqual(new Date('2026-03-29T01:00:00Z'));
    // The week after, 02:30 exists again and is kept exactly.
    expect(nextRunAt(sunday, new Date('2026-03-08T07:00:00Z'))).toEqual(
      new Date('2026-03-15T06:30:00Z'),
    );
  });

  test('takes the first of two for a zone on either side of UTC', () => {
    // London repeats 01:00 to 02:00 on 25 October 2026: 01:30 comes at 00:30
    // UTC, an hour before the instant a naive reading gives.
    expect(
      nextRunAt(trigger({ time: '01:30', days: ['sun'] }), new Date('2026-10-24T12:00:00Z')),
    ).toEqual(new Date('2026-10-25T00:30:00Z'));
    // Auckland repeats 02:00 to 03:00 on 5 April 2026 and skips it on 27
    // September 2026.
    const auckland = trigger({ time: '02:30', days: EVERY_DAY, timeZone: 'Pacific/Auckland' });
    expect(nextRunAt(auckland, new Date('2026-04-04T00:00:00Z'))).toEqual(
      new Date('2026-04-04T13:30:00Z'),
    );
    expect(nextRunAt(auckland, new Date('2026-09-26T00:00:00Z'))).toEqual(
      new Date('2026-09-26T14:00:00Z'),
    );
  });

  test('runs once, at the first of the two, when its time happens twice', () => {
    // New York repeats 01:00 to 02:00 on Sunday 1 November 2026: 01:30 comes
    // at 05:30 UTC and again at 06:30 UTC.
    const sunday = trigger({ time: '01:30', days: ['sun'], timeZone: 'America/New_York' });
    expect(nextRunAt(sunday, new Date('2026-10-31T12:00:00Z'))).toEqual(
      new Date('2026-11-01T05:30:00Z'),
    );
    expect(nextRunAt(sunday, new Date('2026-11-01T05:30:00Z'))).toEqual(
      new Date('2026-11-08T06:30:00Z'),
    );
  });

  test('keeps a half-hour clock change exact', () => {
    // Lord Howe Island goes from 02:00 to 02:30 on 4 October 2026, at 15:30
    // UTC the day before, so 02:30 exists and is the jump itself.
    expect(
      nextRunAt(
        trigger({ time: '02:30', days: ['sun'], timeZone: 'Australia/Lord_Howe' }),
        new Date('2026-10-03T00:00:00Z'),
      ),
    ).toEqual(new Date('2026-10-03T15:30:00Z'));
  });

  test('skips to the next chosen day of the week', () => {
    // 28 November 2026 is a Saturday.
    expect(nextRunAt(trigger({ days: ['mon', 'wed'] }), new Date('2026-11-28T15:00:00Z'))).toEqual(
      new Date('2026-11-30T00:00:00Z'),
    );
  });

  test('waits a week when the only chosen day’s time has passed today', () => {
    expect(
      nextRunAt(trigger({ time: '09:00', days: ['sat'] }), new Date('2026-11-28T15:00:00Z')),
    ).toEqual(new Date('2026-12-05T09:00:00Z'));
  });
});

describe('an interval trigger', () => {
  /** @param {Record<string, unknown>} [overrides] */
  const interval = (overrides = {}) =>
    normalizeTrigger({
      type: 'interval',
      intervalHours: 1,
      startHour: 9,
      endHour: 19,
      days: EVERY_DAY,
      timeZone: 'Europe/London',
      ...overrides,
    });
  /** @param {ReturnType<typeof interval>} from @param {string} after @param {number} count */
  const runs = (from, after, count) => {
    const times = [];
    let instant = new Date(after);
    for (let index = 0; index < count; index += 1) {
      instant = nextRunAt(from, instant);
      times.push(instant.toISOString());
    }
    return times;
  };

  test('keeps a complete one and drops what does not belong to it', () => {
    expect(interval({ days: ['fri', 'mon'], time: '07:30' })).toEqual({
      type: 'interval',
      intervalHours: 1,
      startHour: 9,
      endHour: 19,
      days: ['mon', 'fri'],
      timeZone: 'Europe/London',
    });
  });

  test.each([
    ['an interval that is not offered', { intervalHours: 5 }],
    ['a start after the end', { startHour: 20, endHour: 7 }],
    ['an hour past 23', { endHour: 24 }],
    ['an hour that is not a whole number', { startHour: 9.5 }],
    ['no days', { days: [] }],
    ['an unknown zone', { timeZone: 'Mars/Olympus' }],
  ])('refuses %s', (_label, overrides) => {
    expect(() => interval(overrides)).toThrow(TriggerError);
  });

  test('runs on the hour from the start hour to the end hour, both included', () => {
    // The hours the AI Today refresh has always kept: 09:00 to 19:00.
    expect(runs(interval(), '2026-12-07T08:59:00Z', 3)).toEqual([
      '2026-12-07T09:00:00.000Z',
      '2026-12-07T10:00:00.000Z',
      '2026-12-07T11:00:00.000Z',
    ]);
    expect(runs(interval(), '2026-12-07T18:30:00Z', 2)).toEqual([
      '2026-12-07T19:00:00.000Z',
      '2026-12-08T09:00:00.000Z',
    ]);
  });

  test('counts the interval from the start hour, on the chosen days only', () => {
    // Every 3 hours from 08:00 to 18:00 on Mondays: 08:00, 11:00, 14:00, 17:00.
    const mondays = interval({ intervalHours: 3, startHour: 8, endHour: 18, days: ['mon'] });
    expect(runs(mondays, '2026-01-05T00:00:00Z', 5)).toEqual([
      '2026-01-05T08:00:00.000Z',
      '2026-01-05T11:00:00.000Z',
      '2026-01-05T14:00:00.000Z',
      '2026-01-05T17:00:00.000Z',
      '2026-01-12T08:00:00.000Z',
    ]);
  });

  test('keeps its hours in the trigger’s zone across the year', () => {
    // The Todoist sync's window, 07:00 to 20:00: 06:00 UTC in British summer.
    const sync = interval({ startHour: 7, endHour: 20 });
    expect(runs(sync, '2026-07-01T00:00:00Z', 1)).toEqual(['2026-07-01T06:00:00.000Z']);
    expect(runs(sync, '2026-12-01T00:00:00Z', 1)).toEqual(['2026-12-01T07:00:00.000Z']);
    const tokyo = interval({ startHour: 7, endHour: 20, timeZone: 'Asia/Tokyo' });
    expect(runs(tokyo, '2026-12-01T00:00:00Z', 1)).toEqual(['2026-12-01T01:00:00.000Z']);
  });

  test('runs a repeated hour once and a skipped hour not at all', () => {
    const allNight = interval({ startHour: 0, endHour: 3, days: ['sun'] });
    // Clocks go back on 25 October 2026: 01:00 happens at 00:00 and 01:00 UTC.
    expect(runs(allNight, '2026-10-24T22:30:00Z', 4)).toEqual([
      '2026-10-24T23:00:00.000Z', // 00:00
      '2026-10-25T00:00:00.000Z', // 01:00, the first time
      '2026-10-25T02:00:00.000Z', // 02:00
      '2026-10-25T03:00:00.000Z', // 03:00
    ]);
    // Clocks go forward on 29 March 2026: 01:00 is skipped, and falls on the
    // same instant as 02:00.
    expect(runs(allNight, '2026-03-28T23:30:00Z', 3)).toEqual([
      '2026-03-29T00:00:00.000Z', // 00:00
      '2026-03-29T01:00:00.000Z', // 02:00, which 01:00 jumps to
      '2026-03-29T02:00:00.000Z', // 03:00
    ]);
  });
});

describe('localDate', () => {
  test('gives the date where the person is, not the UTC date', () => {
    const instant = new Date('2026-11-28T23:30:00Z');
    expect(localDate('Europe/London', instant)).toBe('2026-11-28');
    expect(localDate('Asia/Tokyo', instant)).toBe('2026-11-29');
    expect(localDate('America/Los_Angeles', instant)).toBe('2026-11-28');
  });
});
