import { describe, expect, it } from 'vitest';
import { extractDocumentLinks, MAX_DOCUMENT_LINKS, parseCookieLink } from './documentLinks.js';

const UUID = '3f2b8c1e-5a4d-4e7b-9c6a-1d2e3f4a5b6c';
const UUID_2 = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';

describe('parseCookieLink', () => {
  it('reads each in-app link shape', () => {
    expect(parseCookieLink(`/documents/${UUID}`)).toEqual({
      type: 'document',
      id: UUID,
      date: null,
    });
    expect(parseCookieLink(`/inbox?open=${UUID}`)).toEqual({
      type: 'email',
      id: UUID,
      date: null,
    });
    expect(parseCookieLink('/tasks?task=abc123')).toEqual({
      type: 'task',
      id: 'abc123',
      date: null,
    });
    expect(
      parseCookieLink('/calendar?date=2026-12-18&event=google%3Awork%3Aabc%402026-12-18'),
    ).toEqual({ type: 'event', id: 'google:work:abc@2026-12-18', date: '2026-12-18' });
  });

  it('lowercases UUIDs', () => {
    expect(parseCookieLink(`/documents/${UUID.toUpperCase()}`)?.id).toBe(UUID);
  });

  it.each([
    ['absolute URL', `https://x.com/documents/${UUID}`],
    ['protocol-relative URL', `//evil.com/documents/${UUID}`],
    ['backslash host', `/\\evil.com/documents/${UUID}`],
    ['uppercase path', `/DOCUMENTS/${UUID}`],
    ['uppercase query key', `/Inbox?OPEN=${UUID}`],
    ['uppercase task key', '/tasks?TASK=a'],
    ['non-uuid document id', '/documents/not-a-uuid'],
    ['extra path segment', `/documents/${UUID}/extra`],
    ['dot segments', '/documents/x/../../'],
    ['trailing newline', `/documents/${UUID}\n`],
    ['empty task', '/tasks?task='],
    ['extra query key', '/tasks?task=a&next=https://evil'],
    ['extra query key first', '/tasks?next=x&task=a'],
    ['event without date', '/calendar?event=x'],
    ['event with invalid date', '/calendar?date=2026-13-40&event=x'],
    ['event with impossible day', '/calendar?date=2026-02-30&event=x'],
    ['event keys reversed', '/calendar?event=x&date=2026-12-18'],
    ['event with empty id', '/calendar?date=2026-12-18&event='],
    ['encoded slash in task id', '/tasks?task=a%2Fb'],
    ['encoded backslash in task id', '/tasks?task=a%5Cb'],
    ['encoded space in task id', '/tasks?task=a%20b'],
    ['encoded control char in task id', '/tasks?task=a%00b'],
    ['encoded angle bracket in task id', '/tasks?task=a%3Cb'],
    ['encoded quote in task id', '/tasks?task=a%22b'],
    ['encoded backtick in task id', '/tasks?task=a%60b'],
    ['invalid percent encoding', '/tasks?task=%E0%A4%A'],
    ['invalid utf-8', '/tasks?task=%FF'],
    ['plus sign', '/tasks?task=a+b'],
    ['task id over 512 characters', `/tasks?task=${'a'.repeat(513)}`],
    ['fragment', `/inbox?open=${UUID}#x`],
    ['wrong path', `/projects/${UUID}`],
    ['javascript scheme', 'javascript:alert(1)'],
    ['empty string', ''],
    ['non-string', /** @type {any} */ (undefined)],
  ])('rejects %s', (_name, href) => {
    expect(parseCookieLink(href)).toBeNull();
  });

  it('accepts a 512 character task id and rejects an empty one', () => {
    expect(parseCookieLink(`/tasks?task=${'a'.repeat(512)}`)?.id).toHaveLength(512);
    expect(parseCookieLink('/tasks?task=')).toBeNull();
  });
});

const para = (/** @type {string} */ text) => ({ type: 'paragraph', data: { text } });
const a = (/** @type {string} */ href, text = 'x') => `<a href="${href}">${text}</a>`;

describe('extractDocumentLinks', () => {
  it('reads paragraph, header and nested list v2 anchors in document order', () => {
    const blocks = [
      para(`see ${a(`/documents/${UUID}`)} and ${a('/tasks?task=t1')}`),
      { type: 'header', data: { text: a(`/inbox?open=${UUID_2}`), level: 2 } },
      {
        type: 'list',
        data: {
          style: 'unordered',
          items: [
            {
              content: a('/calendar?date=2026-12-18&amp;event=e%401', 'ev'),
              items: [{ content: a('/tasks?task=t2'), items: [{ content: a('/tasks?task=t3') }] }],
            },
          ],
        },
      },
    ];
    expect(extractDocumentLinks(blocks)).toEqual([
      { type: 'document', id: UUID, date: null },
      { type: 'task', id: 't1', date: null },
      { type: 'email', id: UUID_2, date: null },
      { type: 'event', id: 'e@1', date: '2026-12-18' },
      { type: 'task', id: 't2', date: null },
      { type: 'task', id: 't3', date: null },
    ]);
  });

  it('reads list v1 string items', () => {
    const blocks = [{ type: 'list', data: { items: [a('/tasks?task=t1')] } }];
    expect(extractDocumentLinks(blocks)).toEqual([{ type: 'task', id: 't1', date: null }]);
  });

  it('ignores code, table, kanban and excalidraw blocks', () => {
    const link = a('/tasks?task=t1');
    const blocks = [
      { type: 'code', data: { code: link } },
      { type: 'table', data: { content: [[link]] } },
      { type: 'kanban', data: { items: [{ text: link }], text: link } },
      { type: 'excalidraw', data: { text: link } },
    ];
    expect(extractDocumentLinks(blocks)).toEqual([]);
  });

  it('ignores escaped markup and hostile hrefs', () => {
    const blocks = [
      para('&lt;a href="/tasks?task=t1"&gt;x&lt;/a&gt;'),
      para(a(`//evil.com/documents/${UUID}`)),
      para(a('/tasks?task=a&amp;next=https://evil')),
      para(a('/documents/x/../../')),
      para(a(`javascript&colon;alert(1)`)),
      para(`<a title="x" href="/tasks?task=t1">x</a>`),
    ];
    expect(extractDocumentLinks(blocks)).toEqual([]);
  });

  it('decodes entities in hrefs before parsing', () => {
    const blocks = [para(a('&#47;tasks?task=t1'))];
    expect(extractDocumentLinks(blocks)).toEqual([{ type: 'task', id: 't1', date: null }]);
  });

  it('dedupes on type and id, keeping the first', () => {
    const blocks = [
      para(`${a('/tasks?task=t1')}${a('/tasks?task=t1')}`),
      para(a('/calendar?date=2026-12-18&amp;event=e1')),
      para(a('/calendar?date=2026-12-19&amp;event=e1')),
    ];
    expect(extractDocumentLinks(blocks)).toEqual([
      { type: 'task', id: 't1', date: null },
      { type: 'event', id: 'e1', date: '2026-12-18' },
    ]);
  });

  it('caps the index at 500 links', () => {
    const text = Array.from({ length: 700 }, (_, i) => a(`/tasks?task=t${i}`)).join('');
    const links = extractDocumentLinks([para(text)]);
    expect(MAX_DOCUMENT_LINKS).toBe(500);
    expect(links).toHaveLength(500);
    expect(links[499].id).toBe('t499');
  });

  it('skips links to the excluded document before the cap applies', () => {
    const self = a(`/documents/${UUID.toUpperCase()}`);
    const others = Array.from({ length: 500 }, (_, i) => a(`/tasks?task=t${i}`)).join('');
    const links = extractDocumentLinks([para(self + others)], { excludeDocumentId: UUID });
    expect(links).toHaveLength(500);
    expect(links.some((link) => link.type === 'document')).toBe(false);
    expect(extractDocumentLinks([para(self)])).toHaveLength(1);
  });

  it('survives malformed blocks and very deep lists', () => {
    expect(extractDocumentLinks(/** @type {any} */ (null))).toEqual([]);
    expect(
      extractDocumentLinks([
        null,
        1,
        { type: 'paragraph' },
        { type: 'paragraph', data: { text: 5 } },
      ]),
    ).toEqual([]);
    /** @type {any} */
    let item = { content: a('/tasks?task=deep') };
    for (let i = 0; i < 50000; i += 1) item = { content: '', items: [item] };
    expect(extractDocumentLinks([{ type: 'list', data: { items: [item] } }])).toEqual([
      { type: 'task', id: 'deep', date: null },
    ]);
  });
});
