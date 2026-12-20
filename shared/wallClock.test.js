import { describe, expect, it } from 'vitest';
import { wallClockParts, zoneFormatter } from './wallClock.js';

describe('wallClockParts', () => {
  it('reads the zero-padded wall clock in a zone, either side of a DST change', () => {
    expect(wallClockParts(Date.parse('2026-07-01T12:05:09Z'), 'Europe/London')).toMatchObject({
      year: '2026',
      month: '07',
      day: '01',
      hour: '13',
      minute: '05',
      second: '09',
    });
    expect(wallClockParts(new Date('2026-12-01T12:00:00Z'), 'Europe/London')).toMatchObject({
      month: '12',
      hour: '12',
    });
    expect(wallClockParts(Date.parse('2026-07-01T23:30:00Z'), 'Asia/Tokyo')).toMatchObject({
      day: '02',
      hour: '08',
      minute: '30',
    });
  });

  it('prints midnight as hour 00', () => {
    expect(wallClockParts(Date.parse('2026-01-01T00:00:00Z'), 'UTC').hour).toBe('00');
  });
});

describe('zoneFormatter', () => {
  it('reuses one formatter per zone', () => {
    expect(zoneFormatter('Europe/Paris')).toBe(zoneFormatter('Europe/Paris'));
  });

  it('throws for a zone the runtime does not know', () => {
    expect(() => zoneFormatter('Not/AZone')).toThrow(RangeError);
  });
});
