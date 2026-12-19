import { describe, expect, test } from 'vitest';
import { MAX_SEARCH_LENGTH, containsPattern } from './like-pattern.js';

describe('containsPattern', () => {
  test('wraps the trimmed words so they match anywhere in a value', () => {
    expect(containsPattern('  lease 2026 ')).toBe('%lease 2026%');
  });

  test('escapes the characters LIKE reads as wildcards or as its escape', () => {
    expect(containsPattern('50%_off\\')).toBe('%50\\%\\_off\\\\%');
  });

  test('reads no more than the first characters a search may have', () => {
    expect(containsPattern('a'.repeat(MAX_SEARCH_LENGTH + 50))).toBe(
      `%${'a'.repeat(MAX_SEARCH_LENGTH)}%`,
    );
  });

  test.each([null, undefined, '', '   '])('is null for %j, which searches for nothing', (value) => {
    expect(containsPattern(value)).toBeNull();
  });
});
