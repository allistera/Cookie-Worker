import { describe, expect, test } from 'vitest';
import { cleanText, isCalendarDate, trimText } from './text.js';

describe('isCalendarDate', () => {
  test('takes a real YYYY-MM-DD day', () => {
    expect(isCalendarDate('2026-02-28')).toBe(true);
    expect(isCalendarDate('2024-02-29')).toBe(true);
  });

  test('refuses a day the calendar does not have, or another shape', () => {
    for (const value of [
      '2026-02-29',
      '2026-13-01',
      '2026-2-1',
      '2026-02-01T00:00',
      ' 2026-02-01',
    ]) {
      expect(isCalendarDate(value)).toBe(false);
    }
  });

  test('refuses anything but a string, even one whose string form is a date', () => {
    for (const value of [null, undefined, 20260201, ['2026-02-01'], new String('2026-02-01')]) {
      expect(isCalendarDate(value)).toBe(false);
    }
  });
});

describe('trimText and cleanText', () => {
  test('trim and bound a string', () => {
    expect(trimText('  hi  ', 10)).toBe('hi');
    expect(cleanText('abcdef', 3)).toBe('abc');
  });

  test("differ only on nothing left: '' or null", () => {
    expect(trimText('   ', 10)).toBe('');
    expect(cleanText('   ', 10)).toBeNull();
  });

  test('are null for anything but a string', () => {
    for (const value of [null, undefined, 42, {}, ['a']]) {
      expect(trimText(value, 10)).toBeNull();
      expect(cleanText(value, 10)).toBeNull();
    }
  });
});
