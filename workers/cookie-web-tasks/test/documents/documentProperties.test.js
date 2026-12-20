import { describe, expect, it } from 'vitest';
import {
  MAX_DOCUMENT_PROPERTIES,
  normalizeDocumentColor,
  normalizeDocumentProperties,
} from '../../src/documents/documentProperties.js';

/** @param {Record<string, any>} [overrides] */
const property = (overrides = {}) => ({
  id: 'p1',
  name: 'Owner',
  type: 'text',
  value: 'Sam',
  ...overrides,
});

/** @param {Record<string, any>} overrides */
const one = (overrides) => normalizeDocumentProperties([property(overrides)]);

describe('document properties', () => {
  it('accepts an empty list', () => {
    expect(normalizeDocumentProperties([])).toEqual([]);
  });

  it('rejects anything that is not a list of objects', () => {
    expect(normalizeDocumentProperties('x')).toBeNull();
    expect(normalizeDocumentProperties(null)).toBeNull();
    expect(normalizeDocumentProperties({ 0: property() })).toBeNull();
    expect(normalizeDocumentProperties([null])).toBeNull();
    expect(normalizeDocumentProperties(['text'])).toBeNull();
    expect(normalizeDocumentProperties([[]])).toBeNull();
  });

  it('bounds the number of properties', () => {
    const list = (/** @type {number} */ length) =>
      Array.from({ length }, (_, index) => property({ id: `p${index}` }));
    expect(normalizeDocumentProperties(list(MAX_DOCUMENT_PROPERTIES))).toHaveLength(30);
    expect(normalizeDocumentProperties(list(MAX_DOCUMENT_PROPERTIES + 1))).toBeNull();
  });

  it('requires an id of 1 to 64 safe characters, unique in the document', () => {
    expect(one({ id: 'a-B_9' })).toHaveLength(1);
    expect(one({ id: 'x'.repeat(64) })).toHaveLength(1);
    expect(one({ id: '' })).toBeNull();
    expect(one({ id: 'a b' })).toBeNull();
    expect(one({ id: 'x'.repeat(65) })).toBeNull();
    expect(one({ id: 7 })).toBeNull();
    expect(normalizeDocumentProperties([property(), property()])).toBeNull();
  });

  it('trims the name, allows it empty, and bounds it', () => {
    expect(one({ name: '  Owner  ' })?.[0].name).toBe('Owner');
    expect(one({ name: '' })?.[0].name).toBe('');
    expect(one({ name: '   ' })?.[0].name).toBe('');
    expect(one({ name: 'n'.repeat(60) })).toHaveLength(1);
    expect(one({ name: 'n'.repeat(61) })).toBeNull();
    expect(one({ name: 42 })).toBeNull();
    expect(one({ name: undefined })).toBeNull();
  });

  it('rejects an unknown type', () => {
    expect(one({ type: 'url', value: 'https://example.com' })).toBeNull();
    expect(one({ type: undefined })).toBeNull();
  });

  it('keeps a text value up to 2000 characters', () => {
    expect(one({ value: '' })?.[0].value).toBe('');
    expect(one({ value: 't'.repeat(2000) })).toHaveLength(1);
    expect(one({ value: 't'.repeat(2001) })).toBeNull();
    expect(one({ value: 3 })).toBeNull();
    expect(one({ value: null })).toBeNull();
  });

  it('keeps a finite number or null', () => {
    const number = (/** @type {any} */ value) => one({ type: 'number', value });
    expect(number(1.5)?.[0].value).toBe(1.5);
    expect(number(0)?.[0].value).toBe(0);
    expect(number(null)?.[0].value).toBeNull();
    expect(number(Number.NaN)).toBeNull();
    expect(number(Infinity)).toBeNull();
    expect(number('3')).toBeNull();
  });

  it('keeps a real calendar date or null', () => {
    const date = (/** @type {any} */ value) => one({ type: 'date', value });
    expect(date('2026-12-24')?.[0].value).toBe('2026-12-24');
    expect(date('2028-02-29')?.[0].value).toBe('2028-02-29');
    expect(date(null)?.[0].value).toBeNull();
    expect(date('2026-13-01')).toBeNull();
    expect(date('2026-02-30')).toBeNull();
    expect(date('24/12/2026')).toBeNull();
    expect(date('2026-12-24T00:00:00Z')).toBeNull();
    expect(date('')).toBeNull();
    expect(date(20261224)).toBeNull();
  });

  it('keeps only a boolean for a checkbox', () => {
    const checkbox = (/** @type {any} */ value) => one({ type: 'checkbox', value });
    expect(checkbox(true)?.[0].value).toBe(true);
    expect(checkbox(false)?.[0].value).toBe(false);
    expect(checkbox('true')).toBeNull();
    expect(checkbox(null)).toBeNull();
  });

  it('keeps a list of up to 20 short strings, trimmed', () => {
    const list = (/** @type {any} */ value) => one({ type: 'list', value });
    expect(list([])?.[0].value).toEqual([]);
    expect(list([' a ', 'b'])?.[0].value).toEqual(['a', 'b']);
    expect(list(Array.from({ length: 20 }, (_, index) => `item ${index}`))).toHaveLength(1);
    expect(list(Array.from({ length: 21 }, (_, index) => `item ${index}`))).toBeNull();
    expect(list(['a', '  '])).toBeNull();
    expect(list(['i'.repeat(100)])).toHaveLength(1);
    expect(list(['i'.repeat(101)])).toBeNull();
    expect(list(['a', 3])).toBeNull();
    expect(list('a')).toBeNull();
  });

  it('stores only the four known fields', () => {
    expect(one({ extra: 'x', __proto__: { polluted: true } })).toEqual([
      { id: 'p1', name: 'Owner', type: 'text', value: 'Sam' },
    ]);
  });
});

describe('document colour', () => {
  it('clears with null', () => {
    expect(normalizeDocumentColor(null)).toBeNull();
  });

  it('normalizes a hex colour', () => {
    expect(normalizeDocumentColor(' #1A73E8 ')).toBe('#1a73e8');
  });

  it('answers undefined for anything else', () => {
    for (const value of ['red', '#fff', '1a73e8', '#1a73e8ff', '', 42, undefined, {}]) {
      expect(normalizeDocumentColor(value)).toBeUndefined();
    }
  });
});
