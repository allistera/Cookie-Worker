import { describe, expect, test } from 'vitest';
import { localDate, nextRunAt, normalizeTrigger, TriggerError } from '../src/schedule.js';

const EVERY_DAY = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/** @param {string} expression @param {string} [timeZone] */
function cron(expression, timeZone = 'Europe/London') {
  return normalizeTrigger({ type: 'cron', expression, timeZone });
}

/**
 * The next `count` instants a trigger falls on after `after`.
 *
 * @param {ReturnType<typeof cron>} trigger @param {string} after @param {number} count
 */
function runs(trigger, after, count) {
  const times = [];
  let instant = new Date(after);
  for (let index = 0; index < count; index += 1) {
    instant = nextRunAt(trigger, instant);
    times.push(instant.toISOString());
  }
  return times;
}

/** @param {() => unknown} read */
function refusal(read) {
  try {
    read();
  } catch (error) {
    expect(error).toBeInstanceOf(TriggerError);
    return /** @type {Error} */ (error).message;
  }
  throw new Error('The trigger was accepted');
}

describe('normalizeTrigger', () => {
  test('keeps a cron trigger with its spacing and case tidied and nothing else', () => {
    expect(
      normalizeTrigger({
        type: 'cron',
        expression: '  0   9 * * MON-FRI ',
        timeZone: ' America/New_York ',
        extra: 'dropped',
      }),
    ).toEqual({ type: 'cron', expression: '0 9 * * mon-fri', timeZone: 'America/New_York' });
  });

  test.each([
    ['a missing trigger', undefined],
    ['another type', { type: 'unknown', expression: '0 9 * * *', timeZone: 'UTC' }],
    ['a cron trigger with no expression', { type: 'cron', timeZone: 'UTC' }],
    ['an expression that is not text', { type: 'cron', expression: 9, timeZone: 'UTC' }],
    ['a blank expression', { type: 'cron', expression: '   ', timeZone: 'UTC' }],
    [
      'an expression too long to be a schedule',
      { type: 'cron', expression: `0 9 * * ${'1,'.repeat(60)}1`, timeZone: 'UTC' },
    ],
  ])('refuses %s as no cron schedule', (_label, input) => {
    expect(refusal(() => normalizeTrigger(input))).toBe('trigger must be a cron schedule');
  });

  test.each([
    ['an unknown zone', 'Mars/Olympus'],
    ['no zone', undefined],
    ['a blank zone', '  '],
  ])('refuses %s', (_label, timeZone) => {
    expect(
      refusal(() => normalizeTrigger({ type: 'cron', expression: '0 9 * * *', timeZone })),
    ).toBe('trigger.timeZone must be an IANA time zone such as Europe/London');
  });

  test.each([
    ['four fields', '0 9 * *', 'A schedule is five cron fields'],
    ['six fields', '0 0 9 * * *', 'A schedule is five cron fields'],
    // Every run is a model call, so at most one an hour.
    ['every minute', '* 9 * * *', 'The minute must be one number from 0 to 59'],
    ['a minute step', '*/15 9 * * *', 'The minute must be one number from 0 to 59'],
    ['a minute list', '0,30 9 * * *', 'The minute must be one number from 0 to 59'],
    ['minute 60', '60 9 * * *', 'The minute must be one number from 0 to 59'],
    ['hour 24', '0 24 * * *', 'The hour "24" is not a cron value'],
    ['a step of 0', '0 */0 * * *', 'The hour "*/0" is not a cron value'],
    ['a backwards range', '0 5-1 * * *', 'The hour "5-1" is not a cron value'],
    ['a range with three ends', '0 1-2-3 * * *', 'The hour "1-2-3" is not a cron value'],
    ['an empty list item', '0 9, * * *', 'The hour "9," is not a cron value'],
    ['an empty step', '0 9/ * * *', 'The hour "9/" is not a cron value'],
    ['day of the month 0', '0 9 0 * *', 'The day of the month "0" is not a cron value'],
    ['day of the month 32', '0 9 32 * *', 'The day of the month "32" is not a cron value'],
    ['month 13', '0 9 * 13 *', 'The month "13" is not a cron value'],
    ['day of the week 8', '0 9 * * 8', 'The day of the week "8" is not a cron value'],
    ['an unknown day name', '0 9 * * someday', 'The day of the week "someday" is not a cron value'],
  ])('refuses %s, saying what is wrong', (_label, expression, message) => {
    expect(refusal(() => cron(expression, 'UTC'))).toContain(message);
  });

  test.each([
    ['30 February', '0 0 30 2 *'],
    ['31 April and 31 June', '0 0 31 4,6 *'],
  ])('refuses a schedule that never falls on a real date: %s', (_label, expression) => {
    expect(refusal(() => cron(expression))).toBe('That schedule never falls on a real date');
  });

  test('accepts 29 February, which comes round every four years', () => {
    expect(cron('0 12 29 2 *')).toEqual({
      type: 'cron',
      expression: '0 12 29 2 *',
      timeZone: 'Europe/London',
    });
  });
});

describe('the earlier trigger shapes', () => {
  test('reads a daily schedule as the cron expression it amounts to, days in week order', () => {
    expect(
      normalizeTrigger({
        type: 'schedule',
        time: '07:30',
        days: ['fri', 'mon', 'mon'],
        timeZone: ' America/New_York ',
        extra: 'dropped',
      }),
    ).toEqual({ type: 'cron', expression: '30 7 * * 1,5', timeZone: 'America/New_York' });
  });

  test('reads a schedule on every day as any day of the week', () => {
    expect(
      normalizeTrigger({ type: 'schedule', time: '00:00', days: EVERY_DAY, timeZone: 'UTC' }),
    ).toEqual({ type: 'cron', expression: '0 0 * * *', timeZone: 'UTC' });
  });

  test('reads an interval as an hour range, stepped when it is more than hourly', () => {
    // The hours the AI Today refresh has always kept: 09:00 to 19:00.
    expect(
      normalizeTrigger({
        type: 'interval',
        intervalHours: 1,
        startHour: 9,
        endHour: 19,
        days: EVERY_DAY,
        timeZone: 'Europe/London',
      }),
    ).toEqual({ type: 'cron', expression: '0 9-19 * * *', timeZone: 'Europe/London' });
    expect(
      normalizeTrigger({
        type: 'interval',
        intervalHours: 3,
        startHour: 8,
        endHour: 18,
        days: ['mon'],
        timeZone: 'Europe/London',
      }),
    ).toEqual({ type: 'cron', expression: '0 8-18/3 * * 1', timeZone: 'Europe/London' });
  });

  test('runs an earlier interval on the hours it always ran', () => {
    // Every 3 hours from 08:00 to 18:00 on Mondays: 08:00, 11:00, 14:00, 17:00.
    const mondays = normalizeTrigger({
      type: 'interval',
      intervalHours: 3,
      startHour: 8,
      endHour: 18,
      days: ['mon'],
      timeZone: 'Europe/London',
    });
    expect(runs(mondays, '2026-01-05T00:00:00Z', 5)).toEqual([
      '2026-01-05T08:00:00.000Z',
      '2026-01-05T11:00:00.000Z',
      '2026-01-05T14:00:00.000Z',
      '2026-01-05T17:00:00.000Z',
      '2026-01-12T08:00:00.000Z',
    ]);
  });

  test.each([
    ['a 12-hour time', { type: 'schedule', time: '7:30pm', days: ['mon'], timeZone: 'UTC' }],
    ['an hour past 23', { type: 'schedule', time: '24:00', days: ['mon'], timeZone: 'UTC' }],
    ['a schedule with no days', { type: 'schedule', time: '07:30', days: [], timeZone: 'UTC' }],
    [
      'an unknown zone',
      { type: 'schedule', time: '07:30', days: ['mon'], timeZone: 'Mars/Olympus' },
    ],
    [
      'an interval starting after it ends',
      {
        type: 'interval',
        intervalHours: 1,
        startHour: 20,
        endHour: 7,
        days: ['mon'],
        timeZone: 'UTC',
      },
    ],
    [
      'an interval ending past 23',
      {
        type: 'interval',
        intervalHours: 1,
        startHour: 9,
        endHour: 24,
        days: ['mon'],
        timeZone: 'UTC',
      },
    ],
    [
      'an interval hour that is not a whole number',
      {
        type: 'interval',
        intervalHours: 1,
        startHour: 9.5,
        endHour: 19,
        days: ['mon'],
        timeZone: 'UTC',
      },
    ],
    [
      'an interval with no days',
      { type: 'interval', intervalHours: 1, startHour: 9, endHour: 19, days: [], timeZone: 'UTC' },
    ],
  ])('refuses an incomplete one: %s', (_label, input) => {
    expect(() => normalizeTrigger(input)).toThrow(TriggerError);
  });
});

describe('nextRunAt', () => {
  test('falls later the same day when the time has not passed yet', () => {
    expect(nextRunAt(cron('0 18 * * *'), new Date('2026-11-28T15:00:00Z'))).toEqual(
      new Date('2026-11-28T18:00:00Z'),
    );
  });

  test('falls on the next day once the time has passed, and never on the instant itself', () => {
    expect(nextRunAt(cron('0 0 * * *'), new Date('2026-11-28T00:00:00Z'))).toEqual(
      new Date('2026-11-29T00:00:00Z'),
    );
  });

  test('keeps the wall-clock time in the schedule’s own zone', () => {
    // Midnight in New York in November is 05:00 UTC.
    expect(
      nextRunAt(cron('0 0 * * *', 'America/New_York'), new Date('2026-11-28T15:00:00Z')),
    ).toEqual(new Date('2026-11-29T05:00:00Z'));
  });

  test('stays at the same wall-clock time across a clock change', () => {
    // British clocks go forward on 29 March 2026: 09:00 is 09:00 UTC the day
    // before and 08:00 UTC the day after.
    const nineOClock = cron('0 9 * * *');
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
    const sunday = cron('30 2 * * 0', 'America/New_York');
    expect(nextRunAt(sunday, new Date('2026-03-07T12:00:00Z'))).toEqual(
      new Date('2026-03-08T07:00:00Z'),
    );
    // London skips 01:00 to 02:00 on 29 March 2026, at 01:00 UTC.
    expect(nextRunAt(cron('30 1 * * 0'), new Date('2026-03-28T12:00:00Z'))).toEqual(
      new Date('2026-03-29T01:00:00Z'),
    );
    // The week after, 02:30 exists again and is kept exactly.
    expect(nextRunAt(sunday, new Date('2026-03-08T07:00:00Z'))).toEqual(
      new Date('2026-03-15T06:30:00Z'),
    );
  });

  test('takes the first of two for a zone on either side of UTC', () => {
    // London repeats 01:00 to 02:00 on 25 October 2026: 01:30 comes at 00:30
    // UTC, an hour before the instant a naive reading gives.
    expect(nextRunAt(cron('30 1 * * 0'), new Date('2026-10-24T12:00:00Z'))).toEqual(
      new Date('2026-10-25T00:30:00Z'),
    );
    // Auckland repeats 02:00 to 03:00 on 5 April 2026 and skips it on 27
    // September 2026.
    const auckland = cron('30 2 * * *', 'Pacific/Auckland');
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
    const sunday = cron('30 1 * * 0', 'America/New_York');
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
      nextRunAt(cron('30 2 * * 0', 'Australia/Lord_Howe'), new Date('2026-10-03T00:00:00Z')),
    ).toEqual(new Date('2026-10-03T15:30:00Z'));
  });

  test('skips to the next chosen day of the week', () => {
    // 28 November 2026 is a Saturday.
    expect(nextRunAt(cron('0 0 * * 1,3'), new Date('2026-11-28T15:00:00Z'))).toEqual(
      new Date('2026-11-30T00:00:00Z'),
    );
  });

  test('waits a week when the only chosen day’s time has passed today', () => {
    expect(nextRunAt(cron('0 9 * * 6'), new Date('2026-11-28T15:00:00Z'))).toEqual(
      new Date('2026-12-05T09:00:00Z'),
    );
  });

  test('reads 0, 7 and sun all as Sunday, and a range of day names', () => {
    const saturday = '2026-11-28T15:00:00Z';
    for (const sunday of ['0', '7', 'sun']) {
      expect(runs(cron(`0 9 * * ${sunday}`), saturday, 1)).toEqual(['2026-11-29T09:00:00.000Z']);
    }
    expect(runs(cron('0 9 * * mon-fri'), saturday, 2)).toEqual([
      '2026-11-30T09:00:00.000Z',
      '2026-12-01T09:00:00.000Z',
    ]);
  });

  test('runs a day matching either day field when both are restricted', () => {
    // The 1st of the month or any Monday: Monday 30 November, Tuesday 1
    // December, then Monday 7 December.
    expect(runs(cron('0 9 1 * 1'), '2026-11-28T15:00:00Z', 3)).toEqual([
      '2026-11-30T09:00:00.000Z',
      '2026-12-01T09:00:00.000Z',
      '2026-12-07T09:00:00.000Z',
    ]);
    // With the day of the week left open, only the day of the month counts.
    expect(runs(cron('0 9 1 * *'), '2026-11-28T15:00:00Z', 1)).toEqual([
      '2026-12-01T09:00:00.000Z',
    ]);
  });

  test('needs both day fields when the day of the month starts with a star', () => {
    // */2 is the odd days, read as cron reads *: a Monday on an odd day.
    // Monday 30 November is even; Monday 7 December is odd.
    expect(runs(cron('0 9 */2 * 1'), '2026-11-28T15:00:00Z', 1)).toEqual([
      '2026-12-07T09:00:00.000Z',
    ]);
  });

  test('runs a lone hour with a step from that hour to the end of the day', () => {
    // 9/4 is 9-23/4: 09, 13, 17 and 21.
    expect(runs(cron('15 9/4 * * *'), '2026-11-28T15:00:00Z', 3)).toEqual([
      '2026-11-28T17:15:00.000Z',
      '2026-11-28T21:15:00.000Z',
      '2026-11-29T09:15:00.000Z',
    ]);
  });

  test('finds 29 February in the next leap year', () => {
    expect(runs(cron('0 12 29 2 *'), '2026-03-01T00:00:00Z', 1)).toEqual([
      '2028-02-29T12:00:00.000Z',
    ]);
  });
});

describe('an hour range', () => {
  test('runs on the hour from the first hour to the last, both included', () => {
    expect(runs(cron('0 9-19 * * *'), '2026-12-07T08:59:00Z', 3)).toEqual([
      '2026-12-07T09:00:00.000Z',
      '2026-12-07T10:00:00.000Z',
      '2026-12-07T11:00:00.000Z',
    ]);
    expect(runs(cron('0 9-19 * * *'), '2026-12-07T18:30:00Z', 2)).toEqual([
      '2026-12-07T19:00:00.000Z',
      '2026-12-08T09:00:00.000Z',
    ]);
  });

  test('keeps its hours in the trigger’s zone across the year', () => {
    // The Todoist sync's window, 07:00 to 20:00: 06:00 UTC in British summer.
    const sync = cron('0 7-20 * * *');
    expect(runs(sync, '2026-07-01T00:00:00Z', 1)).toEqual(['2026-07-01T06:00:00.000Z']);
    expect(runs(sync, '2026-12-01T00:00:00Z', 1)).toEqual(['2026-12-01T07:00:00.000Z']);
    const tokyo = cron('0 7-20 * * *', 'Asia/Tokyo');
    expect(runs(tokyo, '2026-12-01T00:00:00Z', 1)).toEqual(['2026-12-01T01:00:00.000Z']);
  });

  test('runs a repeated hour once and a skipped hour not at all', () => {
    const allNight = cron('0 0-3 * * 0');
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
