import { describe, expect, it } from 'vitest';
import { normalizeTabs } from '../../src/documents/documents.js';

describe('normalizeTabs', () => {
  it('accepts nested tabs and sanitizes their blocks', () => {
    const result = normalizeTabs([
      {
        id: 'tab-1',
        parentId: null,
        title: '  Overview  ',
        blocks: [{ type: 'paragraph', data: { text: '<b>Hello</b><script>alert(1)</script>' } }],
      },
      {
        id: 'tab-2',
        parentId: 'tab-1',
        title: 'Subtab',
        blocks: [{ type: 'header', data: { text: 'Details', level: 2 } }],
      },
    ]);

    expect(result).toEqual([
      {
        id: 'tab-1',
        parentId: null,
        title: 'Overview',
        blocks: [{ type: 'paragraph', data: { text: '<b>Hello</b>' } }],
      },
      {
        id: 'tab-2',
        parentId: 'tab-1',
        title: 'Subtab',
        blocks: [{ type: 'header', data: { text: 'Details', level: 2 } }],
      },
    ]);
  });

  it('rejects duplicate ids, dangling parents, and cycles', () => {
    expect(
      normalizeTabs([
        { id: 'a', parentId: null, title: 'One', blocks: [] },
        { id: 'a', parentId: null, title: 'Dup', blocks: [] },
      ]),
    ).toBeNull();
    expect(
      normalizeTabs([{ id: 'a', parentId: 'missing', title: 'Orphan', blocks: [] }]),
    ).toBeNull();
    expect(normalizeTabs([{ id: 'a', parentId: 'a', title: 'Self', blocks: [] }])).toBeNull();
    expect(
      normalizeTabs([
        { id: 'a', parentId: 'b', title: 'A', blocks: [] },
        { id: 'b', parentId: 'a', title: 'B', blocks: [] },
      ]),
    ).toBeNull();
    expect(normalizeTabs('not-an-array')).toBeNull();
  });
});
