import { describe, expect, it } from 'vitest';
import { replaceDocumentLinks } from '../src/documentLinkIndex.js';
import { createMockSql } from './helpers.js';

const USER_ID = '55555555-5555-4555-8555-555555555555';
const DOC_ID = '33333333-3333-4333-8333-333333333333';
const OTHER_DOC = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';

const para = (/** @type {string} */ text) => ({ type: 'paragraph', data: { text } });
const a = (/** @type {string} */ href) => `<a href="${href}">x</a>`;

/** @param {any} sql */
function insertedRows(sql) {
  const insert = sql.calls.find((/** @type {any} */ call) => call.text.includes('INSERT INTO'));
  if (!insert) return [];
  const [, , types, ids, dates] = insert.values;
  return types.__array.map((/** @type {string} */ type, /** @type {number} */ i) => ({
    type,
    id: ids.__array[i],
    date: dates.__array[i],
  }));
}

describe('replaceDocumentLinks', () => {
  it("deletes the document's rows, then inserts the links it now holds", async () => {
    const sql = createMockSql();
    await replaceDocumentLinks(sql, USER_ID, DOC_ID, [
      para(a(`/documents/${OTHER_DOC}`) + a('/calendar?date=2026-12-18&event=e1')),
    ]);

    expect(sql.calls[0].text).toContain('DELETE FROM document_links');
    expect(sql.calls[0].values).toEqual([DOC_ID]);
    expect(sql.calls[1].values.slice(0, 2)).toEqual([USER_ID, DOC_ID]);
    expect(insertedRows(sql)).toEqual([
      { type: 'document', id: OTHER_DOC, date: null },
      { type: 'event', id: 'e1', date: '2026-12-18' },
    ]);
  });

  it('only deletes when the blocks hold no links', async () => {
    const sql = createMockSql();
    await replaceDocumentLinks(sql, USER_ID, DOC_ID, [para('plain')]);
    expect(sql.calls).toHaveLength(1);
    expect(sql.calls[0].text).toContain('DELETE FROM document_links');
  });

  it('does not store a link to the document itself', async () => {
    const sql = createMockSql();
    await replaceDocumentLinks(sql, USER_ID, DOC_ID, [
      para(a(`/documents/${DOC_ID}`) + a('/tasks?task=t1')),
    ]);
    expect(insertedRows(sql)).toEqual([{ type: 'task', id: 't1', date: null }]);
  });

  it('stores 500 links for a document with a self-link and 600 other links', async () => {
    const sql = createMockSql();
    const text =
      a(`/documents/${DOC_ID}`) +
      Array.from({ length: 600 }, (_, i) => a(`/tasks?task=t${i}`)).join('');
    await replaceDocumentLinks(sql, USER_ID, DOC_ID, [para(text)]);
    const rows = insertedRows(sql);
    expect(rows).toHaveLength(500);
    expect(rows.some((/** @type {any} */ row) => row.type === 'document')).toBe(false);
  });
});
