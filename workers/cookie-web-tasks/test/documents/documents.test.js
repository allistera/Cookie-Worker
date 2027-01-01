import { describe, expect, it, vi } from 'vitest';
import {
  MAX_BLOCKS_BYTES,
  cleanEmoji,
  cleanText,
  createDocument,
  deleteDocument,
  getDocuments,
  normalizeBlocks,
  updateDocument,
  WORKSPACE_DOCUMENT_LIMIT,
} from '../../src/documents/documents.js';
import { DOCUMENTS_INDEX } from '../../../../shared/meili/documents.js';
import { runAsInternalCaller } from '../../../../shared/internal-identity.js';
import { createMockSql } from '../helpers.js';

const USER_ID = '55555555-5555-4555-8555-555555555555';
const DOC_ID = '33333333-3333-4333-8333-333333333333';
const FOLDER_ID = '44444444-4444-4444-8444-444444444444';
const TEMPLATE_ID = '66666666-6666-4666-8666-666666666666';

/** @param {Partial<import('../../src/documents/documents.js').DocumentsDeps>} [overrides] */
function deps(overrides = {}) {
  return {
    env: {},
    hybridSearch: vi.fn(async () => {
      throw new Error('hybridSearch should not be called in these tests');
    }),
    ...overrides,
  };
}

/** @param {string} [query] */
function url(query = '') {
  return new URL(`https://cookie-web-tasks.example/documents${query}`);
}

describe('GET /documents', () => {
  it("returns the caller's folders and documents together", async () => {
    const sql = createMockSql([
      [{ id: FOLDER_ID, parent_id: null, title: 'Projects', emoji: '📁' }],
      [{ id: DOC_ID, folder_id: FOLDER_ID, title: 'Notes', starred: false }],
    ]);
    const response = await getDocuments(sql, USER_ID, url(), deps());

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.folders).toHaveLength(1);
    expect(body.documents).toHaveLength(1);
    expect(body.truncated).toBe(false);
    expect(sql.calls[0].text).toContain('f.user_id =');
    expect(sql.calls[1].text).toContain('d.user_id =');
    expect(sql.calls[1].text).toContain('LIMIT');
    expect(sql.calls[1].values).toContain(WORKSPACE_DOCUMENT_LIMIT + 1);
  });

  it('caps the default workspace list and says when more documents exist', async () => {
    const rows = Array.from({ length: WORKSPACE_DOCUMENT_LIMIT + 1 }, (_, index) => ({
      id: DOC_ID,
      folder_id: FOLDER_ID,
      title: `Notes ${index}`,
      starred: false,
    }));
    const sql = createMockSql([[], rows]);
    const response = await getDocuments(sql, USER_ID, url(), deps());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.documents).toHaveLength(WORKSPACE_DOCUMENT_LIMIT);
    expect(body.documents.at(-1).title).toBe(`Notes ${WORKSPACE_DOCUMENT_LIMIT - 1}`);
    expect(body.truncated).toBe(true);
  });

  it('keeps view=meta as navigation metadata without a document list', async () => {
    const sql = createMockSql([
      [],
      [{ revision: '7' }],
      [{ id: FOLDER_ID, parent_id: null, title: 'Projects', emoji: '📁' }],
      [{ tags: [], total: 2, starred: 0 }],
      [],
    ]);
    const response = await getDocuments(sql, USER_ID, url('?view=meta'), deps());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.folders).toHaveLength(1);
    expect(body.documents).toBeUndefined();
    expect(body.counts).toEqual({ total: 2, starred: 0 });
    expect(body.truncated).toBeUndefined();
  });

  it('returns a single document with blocks when an id is given', async () => {
    const sql = createMockSql([[{ id: DOC_ID, title: 'Notes', blocks: [{ type: 'paragraph' }] }]]);
    const response = await getDocuments(sql, USER_ID, url(`?id=${DOC_ID}`), deps());

    expect(response.status).toBe(200);
    expect((await response.json()).document.blocks).toEqual([{ type: 'paragraph' }]);
    expect(sql.calls[0].text).toContain('d.blocks');
  });

  it('rejects a non-uuid id without touching the database', async () => {
    const sql = createMockSql();
    const response = await getDocuments(sql, USER_ID, url('?id=not-a-uuid'), deps());
    expect(response.status).toBe(400);
    expect(sql).not.toHaveBeenCalled();
  });

  it('404s a document the caller does not own', async () => {
    const sql = createMockSql([[]]);
    const response = await getDocuments(sql, USER_ID, url(`?id=${DOC_ID}`), deps());
    expect(response.status).toBe(404);
  });

  it('lists template metadata without loading blocks', async () => {
    const sql = createMockSql([[{ id: TEMPLATE_ID, title: 'Meeting notes', emoji: '📄' }]]);
    const response = await getDocuments(sql, USER_ID, url('?templates'), deps());

    expect(response.status).toBe(200);
    expect((await response.json()).templates[0].title).toBe('Meeting notes');
    expect(sql.calls[0].text).not.toContain('t.blocks');
  });

  it('returns one owned template with its blocks', async () => {
    const sql = createMockSql([
      [{ id: TEMPLATE_ID, title: 'Meeting notes', blocks: [{ type: 'header' }] }],
    ]);
    const response = await getDocuments(sql, USER_ID, url(`?templateId=${TEMPLATE_ID}`), deps());

    expect(response.status).toBe(200);
    expect((await response.json()).template.blocks).toEqual([{ type: 'header' }]);
    expect(sql.calls[0].text).toContain('t.blocks');
  });
});

describe('document colour and properties on reads', () => {
  it('lists the colour on workspace rows but leaves the properties out', async () => {
    const sql = createMockSql([[], []]);
    await getDocuments(sql, USER_ID, url(), deps());

    expect(sql.calls[1].text).toContain('d.color');
    expect(sql.calls[1].text).not.toContain('properties');
  });

  it('reads the colour and the properties with a single document', async () => {
    const properties = [{ id: 'p1', name: 'Owner', type: 'text', value: 'Sam' }];
    const sql = createMockSql([[{ id: DOC_ID, color: '#1a73e8', properties, blocks: [] }]]);
    const response = await getDocuments(sql, USER_ID, url(`?id=${DOC_ID}`), deps());

    expect((await response.json()).document).toMatchObject({ color: '#1a73e8', properties });
    expect(sql.calls[0].text).toContain('d.color');
    expect(sql.calls[0].text).toContain('d.properties');
  });

  it('lists the colour on search results but leaves the properties out', async () => {
    const sql = createMockSql([[{ id: DOC_ID, title: 'Notes' }]]);
    await getDocuments(
      sql,
      USER_ID,
      url('?q=notes'),
      deps({ hybridSearch: vi.fn(async () => [{ id: DOC_ID }]) }),
    );

    expect(sql.calls[0].text).toContain('d.color');
    expect(sql.calls[0].text).not.toContain('properties');
  });

  it('returns the colour and the properties of a new document', async () => {
    const sql = createMockSql([[{ exists: 1 }], [{ id: DOC_ID, color: null, properties: [] }]]);
    const response = await createDocument(sql, USER_ID, { kind: 'document' }, deps());

    expect(response.status).toBe(201);
    const insert = sql.calls.find((call) => call.text.includes('INSERT INTO documents'));
    expect(insert.text).toMatch(/RETURNING[^;]*color/);
    expect(insert.text).toMatch(/RETURNING[^;]*properties/);
  });
});

describe('GET /documents?q=… (search)', () => {
  it('rejects an oversized query', async () => {
    const sql = createMockSql();
    const response = await getDocuments(sql, USER_ID, url(`?q=${'x'.repeat(501)}`), deps());
    expect(response.status).toBe(400);
    expect(sql).not.toHaveBeenCalled();
  });

  it('returns no documents without touching the database when the query has no text or filters', async () => {
    const sql = createMockSql();
    // tag:"" carries an empty quoted operator value, so it is stripped to
    // blank free text and sets no filter — the query has nothing left to
    // search.
    const response = await getDocuments(
      sql,
      USER_ID,
      url(`?q=${encodeURIComponent('tag:""')}`),
      deps(),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ documents: [] });
    expect(sql).not.toHaveBeenCalled();
  });
});

describe('document search engine', () => {
  it('searches Meilisearch', async () => {
    const search = vi.fn(async () => [{ id: DOC_ID }]);
    const sql = createMockSql([[{ id: DOC_ID, title: 'Roof' }]]);

    const response = await getDocuments(
      sql,
      USER_ID,
      url('?q=roof'),
      deps({ hybridSearch: search }),
    );

    expect(response.status).toBe(200);
    expect(search).toHaveBeenCalledTimes(1);
  });

  it('passes tag and starred filters to Meilisearch', async () => {
    const search = vi.fn(async () => []);
    const sql = createMockSql([[]]);

    await getDocuments(
      sql,
      USER_ID,
      url('?q=tag%3Ahome+is%3Astarred+roof'),
      deps({ hybridSearch: search }),
    );

    const query = /** @type {any} */ (search).mock.calls[0][2];
    expect(query.filter).toContain("tags = 'home'");
    expect(query.filter).toContain('starred = true');
  });

  // A bare quote in a tag would terminate the Meilisearch filter string
  // early and let the rest of the tag value run as filter syntax. Assert
  // the escaped output directly (not by reusing meiliFilter's own regex)
  // so a broken escape actually fails this test.
  it('escapes a single quote in a tag filter', async () => {
    const search = vi.fn(async () => []);
    const sql = createMockSql([[]]);

    await getDocuments(
      sql,
      USER_ID,
      url(`?q=${encodeURIComponent("tag:o'brien roof")}`),
      deps({ hybridSearch: search }),
    );

    const query = /** @type {any} */ (search).mock.calls[0][2];
    expect(query.filter).toContain("tags = 'o\\'brien'");
  });

  // Same for a bare backslash: unescaped, it would change how the following
  // character (including a following quote) is interpreted.
  it('escapes a backslash in a tag filter', async () => {
    const search = vi.fn(async () => []);
    const sql = createMockSql([[]]);

    await getDocuments(
      sql,
      USER_ID,
      url(`?q=${encodeURIComponent('tag:back\\slash roof')}`),
      deps({ hybridSearch: search }),
    );

    const query = /** @type {any} */ (search).mock.calls[0][2];
    expect(query.filter).toContain("tags = 'back\\\\slash'");
  });

  // A filters-only query has no relevance signal, so it sorts newest-first —
  // what the recency leg did.
  it('sorts by updated_at when there is no free text', async () => {
    const search = vi.fn(async () => []);
    const sql = createMockSql([[]]);

    await getDocuments(sql, USER_ID, url('?q=tag%3Ahome'), deps({ hybridSearch: search }));

    expect(/** @type {any} */ (search).mock.calls[0][2].sort).toEqual(['updated_at:desc']);
  });

  // mode=keyword is the lower-latency type-ahead path (see searchDocuments'
  // own comment) and must not spend an embedding call on every keystroke,
  // so it forces Meilisearch's keyword-only setting (semanticRatio 0)
  // rather than falling through to the descriptor's default hybrid ratio.
  it('mode=keyword sends semanticRatio: 0', async () => {
    const search = vi.fn(async () => []);
    const sql = createMockSql([[]]);

    await getDocuments(sql, USER_ID, url('?q=roof&mode=keyword'), deps({ hybridSearch: search }));

    expect(/** @type {any} */ (search).mock.calls[0][2].semanticRatio).toBe(0);
  });

  // No mode param (or any value other than "keyword") is the default hybrid
  // path — semanticRatio is left unset here so hybridSearch falls back to
  // DOCUMENTS_INDEX's own default (0.5).
  it('defaults to the descriptor semanticRatio when mode is not keyword', async () => {
    const search = vi.fn(async () => []);
    const sql = createMockSql([[]]);

    await getDocuments(sql, USER_ID, url('?q=roof'), deps({ hybridSearch: search }));

    expect(/** @type {any} */ (search).mock.calls[0][2].semanticRatio).toBeUndefined();
    expect(DOCUMENTS_INDEX.semanticRatio).toBe(0.5);
  });

  // Meilisearch is required: a failure is an error, not a silent empty list.
  it('returns 503 when Meilisearch fails, and reports it', async () => {
    const search = vi.fn(async () => {
      throw new Error('meili down');
    });
    const sql = createMockSql();
    const captureHandledException = vi.fn();
    const searchDeps = deps({ hybridSearch: search, captureHandledException });

    const response = await getDocuments(sql, USER_ID, url('?q=roof'), searchDeps);

    expect(response.status).toBe(503);
    // Same split as cookie-web-search: a rejection by Meilisearch itself is
    // not a transient gateway blip, and the query text goes nowhere.
    expect(captureHandledException).toHaveBeenCalledExactlyOnceWith(
      'meili_search_rejected',
      expect.any(Error),
      searchDeps.env,
      { scope: 'documents', mode: 'hybrid' },
    );
  });
});

describe('POST /documents', () => {
  it('creates a document in a folder the caller owns', async () => {
    const sql = createMockSql([
      [{ id: USER_ID }],
      [{ id: FOLDER_ID }],
      [{ id: DOC_ID, folder_id: FOLDER_ID, title: '', blocks: [] }],
    ]);
    const response = await createDocument(
      sql,
      USER_ID,
      { kind: 'document', folderId: FOLDER_ID },
      deps(),
    );

    expect(response.status).toBe(201);
    expect((await response.json()).document.id).toBe(DOC_ID);
    expect(sql.calls[2].text).toContain('INSERT INTO documents');
  });

  it('writes content_text for a new document', async () => {
    const sql = createMockSql([
      [{ id: USER_ID }],
      [{ id: DOC_ID, folder_id: null, title: 'Roadmap', blocks: [] }],
    ]);
    const response = await createDocument(
      sql,
      USER_ID,
      { kind: 'document', title: 'Roadmap' },
      deps(),
    );

    expect(response.status).toBe(201);
    expect(sql.calls[1].text).toContain('content_text');
    expect(sql.calls[1].text).not.toContain('embedding');
    expect(sql.calls[1].values).toContainEqual({
      __json: [{ id: 'main', parentId: null, title: 'Tab 1', blocks: [] }],
    });
    expect(sql.calls[1].values).toContain('Roadmap');
  });

  it('rejects a folderId the caller does not own', async () => {
    const sql = createMockSql([[{ id: USER_ID }], []]);
    const response = await createDocument(
      sql,
      USER_ID,
      { kind: 'document', folderId: FOLDER_ID },
      deps(),
    );

    expect(response.status).toBe(400);
    expect(sql.calls.some((/** @type {any} */ c) => c.text.includes('INSERT'))).toBe(false);
  });

  it('creates a nested folder', async () => {
    const sql = createMockSql([
      [{ id: USER_ID }],
      [{ id: FOLDER_ID }],
      [{ id: 'new-folder', parent_id: FOLDER_ID, title: 'Sprint Planning' }],
    ]);
    const response = await createDocument(
      sql,
      USER_ID,
      { kind: 'folder', title: 'Sprint Planning', parentId: FOLDER_ID },
      deps(),
    );

    expect(response.status).toBe(201);
    expect((await response.json()).folder.title).toBe('Sprint Planning');
  });

  it('requires a folder title', async () => {
    const sql = createMockSql([[{ id: USER_ID }]]);
    const response = await createDocument(sql, USER_ID, { kind: 'folder', title: '   ' }, deps());
    expect(response.status).toBe(400);
  });

  it('rejects an unknown kind', async () => {
    const sql = createMockSql([[{ id: USER_ID }]]);
    const response = await createDocument(sql, USER_ID, { kind: 'widget' }, deps());
    expect(response.status).toBe(400);
  });

  it('creates a reusable document template', async () => {
    const sql = createMockSql([
      [{ id: USER_ID }],
      [{ id: TEMPLATE_ID, title: 'Meeting notes', blocks: [{ type: 'header' }] }],
    ]);
    const response = await createDocument(
      sql,
      USER_ID,
      {
        kind: 'template',
        title: 'Meeting notes',
        blocks: [{ type: 'header', data: { text: 'Agenda' } }],
      },
      deps(),
    );

    expect(response.status).toBe(201);
    expect((await response.json()).template.id).toBe(TEMPLATE_ID);
    expect(sql.calls[1].text).toContain('INSERT INTO document_templates');
  });

  it('creates a document by copying an owned template', async () => {
    const sql = createMockSql([
      [{ id: USER_ID }],
      [{ id: TEMPLATE_ID, title: 'Meeting notes', emoji: '📄', blocks: [{ type: 'header' }] }],
      [{ id: DOC_ID, title: 'Meeting notes', emoji: '📄', blocks: [{ type: 'header' }] }],
    ]);
    const response = await createDocument(
      sql,
      USER_ID,
      { kind: 'document', templateId: TEMPLATE_ID },
      deps(),
    );

    expect(response.status).toBe(201);
    expect((await response.json()).document.title).toBe('Meeting notes');
    expect(sql.calls[1].text).toContain('document_templates');
    expect(sql.calls[2].text).toContain('INSERT INTO documents');
  });

  it('rejects a template the caller does not own', async () => {
    const sql = createMockSql([[{ id: USER_ID }], []]);
    const response = await createDocument(
      sql,
      USER_ID,
      { kind: 'document', templateId: TEMPLATE_ID },
      deps(),
    );

    expect(response.status).toBe(400);
    expect(sql.calls.some((/** @type {any} */ c) => c.text.includes('INSERT INTO documents'))).toBe(
      false,
    );
  });
});

const LINKED = `<a href="/tasks?task=t1">a</a> <a href="/documents/${TEMPLATE_ID}">b</a>`;
const linkBlock = { type: 'paragraph', data: { text: LINKED } };

describe('document link index', () => {
  it('indexes the links of a document copied from a template, in one transaction', async () => {
    const sql = createMockSql([
      [{ id: USER_ID }],
      [{ id: TEMPLATE_ID, title: 'T', emoji: '📄', blocks: [linkBlock] }],
      [{ id: DOC_ID, title: 'T', blocks: [linkBlock] }],
    ]);
    const begin = sql.begin;
    /** @type {number[]} */
    const insideBegin = [];
    sql.begin = vi.fn(async (/** @type {any} */ callback) => {
      const before = sql.calls.length;
      const result = await begin(callback);
      insideBegin.push(sql.calls.length - before);
      return result;
    });
    const response = await createDocument(
      sql,
      USER_ID,
      { kind: 'document', templateId: TEMPLATE_ID },
      deps(),
    );

    expect(response.status).toBe(201);
    const texts = sql.calls.map((/** @type {any} */ call) => call.text);
    expect(texts[2]).toContain('INSERT INTO documents');
    expect(texts[3]).toContain('INSERT INTO document_links');
    expect(texts.some((/** @type {string} */ t) => t.includes('DELETE FROM document_links'))).toBe(
      false,
    );
    expect(sql.calls[3].values.slice(0, 2)).toEqual([USER_ID, DOC_ID]);
    expect(insideBegin).toEqual([2]);
  });

  it('writes no link rows for a blank document', async () => {
    const sql = createMockSql([[{ id: USER_ID }], [{ id: DOC_ID, title: '', blocks: [] }]]);
    await createDocument(sql, USER_ID, { kind: 'document' }, deps());
    expect(sql.calls.some((/** @type {any} */ call) => call.text.includes('document_links'))).toBe(
      false,
    );
  });

  it('reindexes from the sanitised blocks when blocks are saved, inside the transaction', async () => {
    const sql = createMockSql([
      [{ content_source: 'you', title: 'Notes', blocks: [] }],
      [{ id: DOC_ID, title: 'Notes', folder_id: null }],
    ]);
    const response = await updateDocument(
      sql,
      USER_ID,
      { id: DOC_ID, blocks: [linkBlock] },
      deps(),
    );

    expect(response.status).toBe(200);
    const texts = sql.calls.map((/** @type {any} */ call) => call.text);
    expect(texts[2]).toContain('UPDATE documents');
    expect(texts[3]).toContain('SELECT target_type');
    expect(texts[4]).toContain('DELETE FROM document_links');
    expect(texts[5]).toContain('INSERT INTO document_links');
    expect(sql.calls[5].values[2].__array).toEqual(['task', 'document']);
  });

  it('skips the link writes when a save leaves the links unchanged', async () => {
    const sql = createMockSql([
      [{ content_source: 'you', title: 'Notes', blocks: [] }],
      [{ id: DOC_ID, title: 'Notes', folder_id: null }],
      [
        { target_type: 'task', target_id: 't1', target_date: null },
        { target_type: 'document', target_id: TEMPLATE_ID, target_date: null },
      ],
    ]);
    const response = await updateDocument(
      sql,
      USER_ID,
      { id: DOC_ID, blocks: [linkBlock] },
      deps(),
    );
    expect(response.status).toBe(200);
    const linkTexts = sql.calls
      .map((/** @type {any} */ call) => call.text)
      .filter((/** @type {string} */ t) => t.includes('document_links'));
    expect(linkTexts).toHaveLength(1);
    expect(linkTexts[0]).toContain('SELECT');
  });

  it('does not index a link the sanitiser stripped', async () => {
    const sql = createMockSql([
      [{ content_source: 'you', title: 'Notes', blocks: [] }],
      [{ id: DOC_ID, title: 'Notes', folder_id: null }],
    ]);
    const hostile = { type: 'paragraph', data: { text: '<a href="//evil.com/documents/x">x</a>' } };
    await updateDocument(sql, USER_ID, { id: DOC_ID, blocks: [hostile] }, deps());
    expect(
      sql.calls.some((/** @type {any} */ call) => call.text.includes('INSERT INTO document_links')),
    ).toBe(false);
  });

  it('leaves the rows alone when the patch has no blocks', async () => {
    const sql = createMockSql([
      [{ content_source: 'you', title: 'Old', blocks: [] }],
      [{ id: DOC_ID, title: 'New', folder_id: null }],
    ]);
    await updateDocument(sql, USER_ID, { id: DOC_ID, title: 'New' }, deps());
    expect(sql.calls.some((/** @type {any} */ call) => call.text.includes('document_links'))).toBe(
      false,
    );
  });

  it('reindexes on the updatedAt-guarded path, and not when the guard conflicts', async () => {
    const guarded = { id: DOC_ID, blocks: [linkBlock], updatedAt: '2026-08-28T12:58:25.526Z' };
    const ok = createMockSql([
      [{ content_source: 'you', title: 'Notes', blocks: [] }],
      [{ id: DOC_ID, title: 'Notes', folder_id: null }],
    ]);
    expect((await updateDocument(ok, USER_ID, guarded, deps())).status).toBe(200);
    expect(
      ok.calls.some((/** @type {any} */ call) => call.text.includes('INSERT INTO document_links')),
    ).toBe(true);

    const stale = createMockSql([
      [{ content_source: 'you', title: 'Notes', blocks: [] }],
      [],
      [{ exists: 1 }],
    ]);
    expect((await updateDocument(stale, USER_ID, guarded, deps())).status).toBe(409);
    expect(
      stale.calls.some((/** @type {any} */ call) => call.text.includes('document_links')),
    ).toBe(false);
  });
});

// The FOR UPDATE row of a document last written by its owner inside the
// current session: no version is captured.
const unchangedSession = {
  id: DOC_ID,
  title: 'Notes',
  folder_id: null,
  emoji: '📄',
  starred: false,
  tags: [],
  color: null,
  properties: [],
  blocks: [],
  content_source: 'you',
  session_ended: false,
  fresh: true,
};
/** @param {any} sql the object passed to postgres.js's `sql(updates)` helper */
const setArgument = (sql) =>
  sql.mock.calls.find((/** @type {any[]} */ call) => !Array.isArray(call[0]))[0];

describe('PATCH /documents', () => {
  it('saves blocks through sql.json and bumps updated_at', async () => {
    const sql = createMockSql([
      [{ content_source: 'you', title: 'Notes', blocks: [] }],
      [{ id: DOC_ID, title: 'Notes', folder_id: null }],
    ]);
    const response = await updateDocument(
      sql,
      USER_ID,
      { id: DOC_ID, blocks: [{ type: 'paragraph', data: {} }] },
      deps(),
    );

    expect(response.status).toBe(200);
    expect(sql.calls[0].text).toContain('FOR UPDATE');
    expect(sql.calls[1].text).toBe('SET(blocks,content_text,content_source)');
    expect(sql.calls[2].text).toContain('updated_at = now()');
  });

  it('writes blocks sent without tabs into the first root tab, leaving the others alone', async () => {
    const root = { id: 'main', parentId: null, title: 'Main', blocks: [] };
    const child = {
      id: 'child',
      parentId: 'main',
      title: 'Child',
      blocks: [{ type: 'paragraph', data: { text: 'Untouched' } }],
    };
    const blocks = [{ type: 'paragraph', data: { text: 'From the connector' } }];
    const sql = createMockSql([
      // The child is listed first: the root is found by its parent, not its place.
      [{ content_source: 'you', title: 'Notes', blocks: [], tabs: [child, root] }],
      [{ id: DOC_ID, title: 'Notes', folder_id: null }],
    ]);
    const response = await updateDocument(sql, USER_ID, { id: DOC_ID, blocks }, deps());

    expect(response.status).toBe(200);
    const updates = setArgument(sql);
    expect(updates.tabs).toEqual({ __json: [child, { ...root, blocks }] });
    expect(updates.blocks).toEqual({ __json: blocks });
    expect(updates.content_text).toContain('From the connector');
    expect(updates.content_text).toContain('Untouched');
  });

  it('repairs a first tab that fell behind the same blocks', async () => {
    const blocks = [{ type: 'paragraph', data: { text: 'Sent before' } }];
    const tab = { id: 'main', parentId: null, title: 'Main', blocks: [] };
    const sql = createMockSql([
      [{ content_source: 'you', title: 'Notes', blocks, tabs: [tab] }],
      [{ id: DOC_ID, title: 'Notes', folder_id: null }],
    ]);
    await updateDocument(sql, USER_ID, { id: DOC_ID, blocks }, deps());
    expect(setArgument(sql).tabs).toEqual({ __json: [{ ...tab, blocks }] });
  });

  it('replaces the tabs with the ones a body sends', async () => {
    const blocks = [{ type: 'paragraph', data: { text: 'New' } }];
    const sql = createMockSql([
      [
        {
          content_source: 'you',
          title: 'Notes',
          blocks: [],
          tabs: [{ id: 'main', parentId: null, title: 'Main', blocks: [] }],
        },
      ],
      [{ id: DOC_ID, title: 'Notes', folder_id: null }],
    ]);
    const tabs = [{ id: 'other', parentId: null, title: 'Other', blocks }];
    await updateDocument(sql, USER_ID, { id: DOC_ID, tabs }, deps());
    expect(setArgument(sql).tabs).toEqual({ __json: tabs });
  });

  describe('works blocks out from the tabs it is sent', () => {
    const first = [{ type: 'paragraph', data: { text: 'First tab' } }];
    const child = { id: 'child', parentId: 'main', title: 'Child', blocks: [] };
    const root = { id: 'main', parentId: null, title: 'Main', blocks: first };
    const stored = { ...unchangedSession, tabs: [] };

    it.each([
      ['other blocks', { blocks: [{ type: 'paragraph', data: { text: 'Stale copy' } }] }],
      ['no blocks', {}],
    ])('with %s beside them', async (_name, sent) => {
      const sql = createMockSql([[stored], [{ id: DOC_ID, title: 'Notes', folder_id: null }]]);
      /** @type {any} */
      let reported;
      const response = await updateDocument(
        sql,
        USER_ID,
        // The child is listed first: the root is found by its parent, not its place.
        { id: DOC_ID, ...sent, tabs: [child, root] },
        deps(),
        {},
        { onNormalizedBlocks: (blocks) => (reported = blocks) },
      );

      expect(response.status).toBe(200);
      expect(setArgument(sql).blocks).toEqual({ __json: first });
      expect(setArgument(sql).tabs).toEqual({ __json: [child, root] });
      // What a version restore answers with.
      expect(reported).toEqual(first);
    });

    it('puts the blocks in one tab when the tabs are empty', async () => {
      const sql = createMockSql([
        [{ ...stored, tabs: [root] }],
        [{ id: DOC_ID, title: 'Notes', folder_id: null }],
      ]);
      const blocks = [{ type: 'paragraph', data: { text: 'From before tabs' } }];
      const tabs = [{ id: 'main', parentId: null, title: 'Tab 1', blocks }];
      /** @type {any} */
      let reported;
      await updateDocument(
        sql,
        USER_ID,
        { id: DOC_ID, blocks, tabs: [] },
        deps(),
        {},
        { onNormalizedTabs: (sent) => (reported = sent) },
      );
      expect(setArgument(sql).blocks).toEqual({ __json: blocks });
      expect(setArgument(sql).tabs).toEqual({ __json: tabs });
      // What a version restore answers with.
      expect(reported).toEqual(tabs);
    });

    it('still refuses malformed blocks', async () => {
      const response = await updateDocument(
        createMockSql([]),
        USER_ID,
        { id: DOC_ID, blocks: 'nope', tabs: [root] },
        deps(),
      );
      expect(response.status).toBe(400);
    });
  });

  it('answers with the version the write replaced', async () => {
    const previous = '2026-08-10T10:00:00.123Z';
    const next = '2026-08-10T11:00:00.456Z';
    const sql = createMockSql([
      [{ id: DOC_ID, starred: false, updated_at: new Date(previous) }],
      [{ id: DOC_ID, starred: true, updated_at: new Date(next) }],
    ]);
    const response = await updateDocument(sql, USER_ID, { id: DOC_ID, starred: true }, deps());
    const body = await response.json();
    expect(body.previousUpdatedAt).toBe(previous);
    expect(body.document.updated_at).toBe(next);
  });

  it('answers a no-op with the version it left in place', async () => {
    const current = '2026-08-10T10:00:00.123Z';
    const sql = createMockSql([
      [{ id: DOC_ID, starred: true, updated_at: new Date(current), fresh: true }],
    ]);
    const response = await updateDocument(sql, USER_ID, { id: DOC_ID, starred: true }, deps());
    const body = await response.json();
    expect(body.previousUpdatedAt).toBe(current);
    expect(body.document.updated_at).toBe(current);
  });

  it('stores sanitised block HTML, whoever wrote it', async () => {
    const sql = createMockSql([
      [{ content_source: 'you', title: 'Notes', blocks: [] }],
      [{ id: DOC_ID, title: 'Notes', folder_id: null }],
    ]);
    const response = await updateDocument(
      sql,
      USER_ID,
      {
        id: DOC_ID,
        blocks: [
          {
            type: 'paragraph',
            data: { text: '<a href="javascript:x()" style="position:fixed">Hi</a><img src=x>' },
          },
          { type: 'list', data: { items: [{ content: '<b onclick="x()">One</b>', items: [] }] } },
        ],
      },
      deps(),
    );

    expect(response.status).toBe(200);
    expect(sql.json).toHaveBeenCalledWith([
      { type: 'paragraph', data: { text: '<a>Hi</a>' } },
      { type: 'list', data: { items: [{ content: '<b>One</b>', items: [] }] } },
    ]);
  });

  it('syncs a Daily note time-range line into a linked calendar event', async () => {
    const sql = createMockSql([
      [{ content_source: 'you', title: '14-08-26', folder_id: FOLDER_ID, blocks: [] }],
      [{ id: DOC_ID, title: '14-08-26', folder_id: FOLDER_ID }],
      [{ title: 'Daily' }],
      [{ id: 'cal-personal' }],
      [],
    ]);
    const response = await updateDocument(
      sql,
      USER_ID,
      {
        id: DOC_ID,
        blocks: [{ id: 'block-1', type: 'paragraph', data: { text: '10:00 - 11:00 - Team sync' } }],
      },
      deps(),
    );

    expect(response.status).toBe(200);
    expect(sql.calls).toHaveLength(7);
    expect(sql.calls[3].text).toContain('ancestry');
    expect(sql.calls[4].text).toContain('FROM calendars');
    expect(sql.calls[5].text).toContain('ON CONFLICT (source_document_id, source_block_id)');
  });

  it('syncs a time-range line inside a bulleted/checklist list item', async () => {
    const sql = createMockSql([
      [{ content_source: 'you', title: '14-08-26', folder_id: FOLDER_ID, blocks: [] }],
      [{ id: DOC_ID, title: '14-08-26', folder_id: FOLDER_ID }],
      [{ title: 'Daily' }],
      [{ id: 'cal-personal' }],
      [],
    ]);
    const response = await updateDocument(
      sql,
      USER_ID,
      {
        id: DOC_ID,
        blocks: [
          {
            id: 'list-1',
            type: 'list',
            data: {
              style: 'checklist',
              items: [
                { content: '09:00 - Standup', meta: { checked: false } },
                { content: 'Plain task, no time', meta: { checked: false } },
              ],
            },
          },
        ],
      },
      deps(),
    );

    expect(response.status).toBe(200);
    expect(sql.calls).toHaveLength(7);
    expect(sql.calls[5].text).toContain('ON CONFLICT (source_document_id, source_block_id)');
  });

  // Every save used to upsert every time line, holding the FOR UPDATE lock a
  // round trip per line and overwriting edits made from the calendar.
  it('writes only the Daily note lines that changed since the previous save', async () => {
    const standup = { id: 'block-1', type: 'paragraph', data: { text: '09:00 - Standup' } };
    const sql = createMockSql([
      [{ content_source: 'you', title: '14-08-26', folder_id: FOLDER_ID, blocks: [standup] }],
      [{ id: DOC_ID, title: '14-08-26', folder_id: FOLDER_ID }],
      [{ title: 'Daily' }],
    ]);
    const response = await updateDocument(
      sql,
      USER_ID,
      {
        id: DOC_ID,
        blocks: [standup, { id: 'block-2', type: 'paragraph', data: { text: 'Plain text' } }],
      },
      deps(),
    );

    expect(response.status).toBe(200);
    // FOR UPDATE, SET, UPDATE, ancestry — and no calendar write at all.
    expect(sql.calls).toHaveLength(5);
    expect(sql.calls.some((call) => call.text.includes('calendar_events'))).toBe(false);
  });

  // A rename onto another day has to carry the unchanged lines' events along.
  it('rewrites every line when the note moved to another date', async () => {
    const standup = { id: 'block-1', type: 'paragraph', data: { text: '09:00 - Standup' } };
    const sql = createMockSql([
      [{ content_source: 'you', title: '13-08-26', folder_id: FOLDER_ID, blocks: [standup] }],
      [{ id: DOC_ID, title: '14-08-26', folder_id: FOLDER_ID }],
      [{ title: 'Daily' }],
      [{ title: 'Daily' }],
      [{ id: 'cal-personal' }],
      [],
    ]);
    const response = await updateDocument(
      sql,
      USER_ID,
      { id: DOC_ID, title: '14-08-26', blocks: [standup] },
      deps(),
    );

    expect(response.status).toBe(200);
    // The blocks equal the stored ones, so only the rename is written and the
    // link index is left alone: the event upsert is the last query.
    expect(sql.calls.at(-1)?.text).toContain('INSERT INTO calendar_events');
    expect(sql.calls.at(-1)?.values).toContain('2026-08-14');
  });

  // A title-only rename carries no blocks, but the note still changes day.
  it('syncs a time-range line that lives on a later tab', async () => {
    const first = { id: 'main', parentId: null, title: 'Tab 1', blocks: [] };
    const later = {
      id: 'later',
      parentId: null,
      title: 'Tab 2',
      blocks: [{ id: 'block-2', type: 'paragraph', data: { text: '10:00 - 11:00 - Team sync' } }],
    };
    const sql = createMockSql([
      [
        {
          content_source: 'you',
          title: '14-08-26',
          folder_id: FOLDER_ID,
          blocks: [],
          tabs: [first, { ...later, blocks: [] }],
        },
      ],
      [{ id: DOC_ID, title: '14-08-26', folder_id: FOLDER_ID }],
      [{ title: 'Daily' }],
      [{ id: 'cal-personal' }],
      [],
    ]);
    const response = await updateDocument(
      sql,
      USER_ID,
      { id: DOC_ID, tabs: [first, later] },
      deps(),
    );

    expect(response.status).toBe(200);
    const upsert = sql.calls.find((call) =>
      call.text.includes('ON CONFLICT (source_document_id, source_block_id)'),
    );
    expect(upsert).toBeDefined();
    expect(upsert?.values).toContainEqual(['block-2']);
  });

  it('rewrites a later-tab time line when the Daily note is renamed', async () => {
    const standup = { id: 'block-2', type: 'paragraph', data: { text: '09:00 - Standup' } };
    const sql = createMockSql([
      [
        {
          content_source: 'you',
          title: '13-08-26',
          folder_id: FOLDER_ID,
          blocks: [],
          tabs: [
            { id: 'main', parentId: null, title: 'Tab 1', blocks: [] },
            { id: 'later', parentId: null, title: 'Tab 2', blocks: [standup] },
          ],
        },
      ],
      [{ id: DOC_ID, title: '14-08-26', folder_id: FOLDER_ID }],
      [{ title: 'Daily' }],
      [{ title: 'Daily' }],
      [{ id: 'cal-personal' }],
      [],
    ]);
    const response = await updateDocument(sql, USER_ID, { id: DOC_ID, title: '14-08-26' }, deps());

    expect(response.status).toBe(200);
    expect(sql.calls.at(-1)?.text).toContain('INSERT INTO calendar_events');
    expect(sql.calls.at(-1)?.values).toContainEqual(['block-2']);
    expect(sql.calls.at(-1)?.values).toContain('2026-08-14');
  });

  it('moves the events of a Daily note renamed to another date without blocks', async () => {
    const standup = { id: 'block-1', type: 'paragraph', data: { text: '09:00 - Standup' } };
    const sql = createMockSql([
      [{ content_source: 'you', title: '13-08-26', folder_id: FOLDER_ID, blocks: [standup] }],
      [{ id: DOC_ID, title: '14-08-26', folder_id: FOLDER_ID }],
      [{ title: 'Daily' }],
      [{ title: 'Daily' }],
      [{ id: 'cal-personal' }],
      [],
    ]);
    const response = await updateDocument(sql, USER_ID, { id: DOC_ID, title: '14-08-26' }, deps());

    expect(response.status).toBe(200);
    expect(sql.calls.at(-1)?.text).toContain('INSERT INTO calendar_events');
    expect(sql.calls.at(-1)?.values).toContain('2026-08-14');
  });

  it("does not touch calendar_events for a non-Daily document's blocks", async () => {
    const sql = createMockSql([
      [{ content_source: 'you', title: 'Notes', blocks: [] }],
      [{ id: DOC_ID, title: 'Notes', folder_id: FOLDER_ID }],
    ]);
    const response = await updateDocument(
      sql,
      USER_ID,
      {
        id: DOC_ID,
        blocks: [{ id: 'block-1', type: 'paragraph', data: { text: '10:00 - 11:00 - Team sync' } }],
      },
      deps(),
    );

    expect(response.status).toBe(200);
    expect(sql.calls).toHaveLength(4);
  });

  it('fetches the current blocks to compute content_text for a title-only rename', async () => {
    const sql = createMockSql([
      [
        {
          content_source: 'you',
          title: 'Old title',
          blocks: [{ type: 'paragraph', data: { text: 'Body text' } }],
        },
      ],
      [{ id: DOC_ID, title: 'New title' }],
    ]);
    const response = await updateDocument(sql, USER_ID, { id: DOC_ID, title: 'New title' }, deps());

    expect(response.status).toBe(200);
    expect(sql.calls[0].text).toContain('blocks, content_source');
    expect(sql.calls[1].text).toBe('SET(title,content_text,content_source)');
  });

  it('reads the current row inside the transaction, locked, before deriving content_text', async () => {
    const sql = createMockSql([
      [
        {
          content_source: 'you',
          title: 'Old title',
          blocks: [{ type: 'paragraph', data: { text: 'Locked body' } }],
        },
      ],
      [{ id: DOC_ID, title: 'New title' }],
    ]);
    /** @type {number[]} */
    const queriesBeforeBegin = [];
    const begin = sql.begin;
    sql.begin = vi.fn(async (/** @type {any} */ callback) => {
      queriesBeforeBegin.push(sql.calls.length);
      return begin(callback);
    });
    const response = await updateDocument(sql, USER_ID, { id: DOC_ID, title: 'New title' }, deps());

    expect(response.status).toBe(200);
    expect(queriesBeforeBegin).toEqual([0]);
    expect(sql.calls[0].text).toContain('FOR UPDATE');
    const set = sql.mock.calls.find((/** @type {any[]} */ call) => !Array.isArray(call[0]))[0];
    expect(set.content_text).toContain('New title');
    expect(set.content_text).toContain('Locked body');
  });

  it('404s a title/blocks-touching patch for a document the caller does not own', async () => {
    const sql = createMockSql([[]]);
    const response = await updateDocument(sql, USER_ID, { id: DOC_ID, title: 'New title' }, deps());

    expect(response.status).toBe(404);
    expect(sql.calls).toHaveLength(1);
  });

  it('toggles starred', async () => {
    const sql = createMockSql([[unchangedSession], [{ id: DOC_ID, starred: true }]]);
    const response = await updateDocument(sql, USER_ID, { id: DOC_ID, starred: true }, deps());

    expect(response.status).toBe(200);
    expect(sql.calls[1].text).toBe('SET(starred)');
  });

  it('compares the updatedAt guard at millisecond precision', async () => {
    const sql = createMockSql([[unchangedSession], [{ id: DOC_ID, starred: true }]]);
    const response = await updateDocument(
      sql,
      USER_ID,
      { id: DOC_ID, starred: true, updatedAt: '2026-08-28T12:58:25.526Z' },
      deps(),
    );

    expect(response.status).toBe(200);
    // updated_at is a microsecond-precision timestamptz, but a client can only
    // ever echo back the millisecond ISO string it was given. Raw equality
    // therefore conflicted on every save of a row whose stored microseconds
    // were not zero.
    const update = sql.calls.find((call) => call.text.includes('UPDATE documents'));
    expect(update.text).toContain("date_trunc('milliseconds', d.updated_at)");
    expect(update.text).not.toMatch(/d\.updated_at\s*=\s*\?/);
  });

  it('409s a save whose updatedAt no longer matches the stored row', async () => {
    const sql = createMockSql([[], [{ exists: 1 }]]);
    const response = await updateDocument(
      sql,
      USER_ID,
      { id: DOC_ID, starred: true, updatedAt: '2026-08-28T12:58:25.526Z' },
      deps(),
    );

    expect(response.status).toBe(409);
    expect((await response.json()).error).toContain('updated elsewhere');
  });

  it('saves a Material Symbols icon longer than the emoji cap untruncated', async () => {
    const sql = createMockSql([
      [unchangedSession],
      [{ id: DOC_ID, emoji: 'ms:check_box_outline_blank' }],
    ]);
    const response = await updateDocument(
      sql,
      USER_ID,
      { id: DOC_ID, emoji: 'ms:check_box_outline_blank' },
      deps(),
    );

    expect(response.status).toBe(200);
    expect(sql.calls[1].text).toBe('SET(emoji,content_source)');
    expect(setArgument(sql)).toEqual({
      emoji: 'ms:check_box_outline_blank',
      content_source: 'you',
    });
  });

  it('rejects a malformed Material Symbols icon', async () => {
    const sql = createMockSql();
    const response = await updateDocument(
      sql,
      USER_ID,
      { id: DOC_ID, emoji: 'ms:Rocket-Launch' },
      deps(),
    );

    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain('ms:<icon_name>');
    expect(sql.calls).toHaveLength(0);
  });

  it('moves a document to the root with folderId null', async () => {
    const sql = createMockSql([
      [{ content_source: 'you', title: 'Notes', folder_id: FOLDER_ID, blocks: [] }],
      [{ id: DOC_ID, folder_id: null }],
    ]);
    const response = await updateDocument(sql, USER_ID, { id: DOC_ID, folderId: null }, deps());

    expect(response.status).toBe(200);
    expect(sql.calls[0].text).toContain('FOR UPDATE');
    expect(sql.calls[1].text).toBe('SET(folder_id)');
  });

  it('normalizes and saves document tags', async () => {
    const sql = createMockSql([
      [unchangedSession],
      [{ id: DOC_ID, tags: ['project-one', 'home'] }],
    ]);
    const response = await updateDocument(
      sql,
      USER_ID,
      { id: DOC_ID, tags: ['#Project-One', 'home', 'HOME'] },
      deps(),
    );

    expect(response.status).toBe(200);
    expect((await response.json()).document.tags).toEqual(['project-one', 'home']);
    expect(sql.calls[1].text).toBe('SET(tags)');
  });

  it('rejects invalid document tags', async () => {
    const sql = createMockSql();
    const response = await updateDocument(
      sql,
      USER_ID,
      { id: DOC_ID, tags: ['two words'] },
      deps(),
    );
    expect(response.status).toBe(400);
    expect(sql).not.toHaveBeenCalled();
  });

  it('saves document properties as the jsonb list itself', async () => {
    const properties = [{ id: 'p1', name: 'Owner', type: 'text', value: 'Sam' }];
    const sql = createMockSql([[unchangedSession], [{ id: DOC_ID, properties }]]);
    const response = await updateDocument(
      sql,
      USER_ID,
      { id: DOC_ID, properties: [{ ...properties[0], name: '  Owner ', extra: 'dropped' }] },
      deps(),
    );

    expect(response.status).toBe(200);
    expect((await response.json()).document.properties).toEqual(properties);
    expect(sql.calls[1].text).toBe('SET(properties)');
    expect(sql.json).toHaveBeenCalledWith(properties);
    expect(setArgument(sql)).toEqual({ properties: { __json: properties } });
  });

  it('rejects invalid document properties', async () => {
    const sql = createMockSql();
    const response = await updateDocument(sql, USER_ID, { id: DOC_ID, properties: 'x' }, deps());

    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe(
      'properties must be an array of valid document properties',
    );
    expect(sql).not.toHaveBeenCalled();
  });

  it('stores a background colour in lower case', async () => {
    const sql = createMockSql([[unchangedSession], [{ id: DOC_ID, color: '#1a73e8' }]]);
    const response = await updateDocument(sql, USER_ID, { id: DOC_ID, color: '#1A73E8' }, deps());

    expect(response.status).toBe(200);
    expect(sql.calls[1].text).toBe('SET(color,content_source)');
    expect(setArgument(sql)).toEqual({ color: '#1a73e8', content_source: 'you' });
  });

  it('clears a background colour with null', async () => {
    const sql = createMockSql([
      [{ ...unchangedSession, color: '#1a73e8' }],
      [{ id: DOC_ID, color: null }],
    ]);
    const response = await updateDocument(sql, USER_ID, { id: DOC_ID, color: null }, deps());

    expect(response.status).toBe(200);
    expect(setArgument(sql)).toEqual({ color: null, content_source: 'you' });
  });

  it('rejects a colour that is not a hex colour', async () => {
    const sql = createMockSql();
    const response = await updateDocument(sql, USER_ID, { id: DOC_ID, color: 'red' }, deps());

    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe(
      'color must be a hex colour such as #1a73e8 or null',
    );
    expect(sql).not.toHaveBeenCalled();
  });

  it('saves properties as a non-content write', async () => {
    const property = { id: 'p1', name: 'Owner', type: 'text', value: 'Sam' };
    const sql = createMockSql([
      [{ ...unchangedSession, properties: [property] }],
      [{ id: DOC_ID }],
    ]);
    await updateDocument(sql, USER_ID, { id: DOC_ID, properties: [] }, deps());

    expect(sql.calls[0].text).toContain('FOR UPDATE');
    expect(sql.calls[1].text).toBe('SET(properties)');
  });

  // A colour is versioned, so its change decides whether to snapshot.
  it('reads the row under FOR UPDATE for a colour saved with properties', async () => {
    const property = { id: 'p1', name: 'Owner', type: 'text', value: 'Sam' };
    const sql = createMockSql([
      [{ ...unchangedSession, color: '#1a73e8', properties: [property] }],
      [{ id: DOC_ID }],
    ]);
    await updateDocument(sql, USER_ID, { id: DOC_ID, properties: [], color: null }, deps());

    expect(sql.calls[0].text).toContain('FOR UPDATE');
    expect(sql.calls[1].text).toBe('SET(properties,color,content_source)');
  });

  it('returns the colour and the properties of the document it saved', async () => {
    const sql = createMockSql([[unchangedSession], [{ id: DOC_ID, starred: true }]]);
    await updateDocument(sql, USER_ID, { id: DOC_ID, starred: true }, deps());

    const update = sql.calls.find((call) => call.text.includes('UPDATE documents'));
    expect(update.text).toMatch(/RETURNING[^;]*d\.color/);
    expect(update.text).toMatch(/RETURNING[^;]*d\.properties/);
  });

  it('rejects non-array blocks', async () => {
    const sql = createMockSql();
    const response = await updateDocument(sql, USER_ID, { id: DOC_ID, blocks: 'nope' }, deps());
    expect(response.status).toBe(400);
    expect(sql).not.toHaveBeenCalled();
  });

  it('rejects an empty update', async () => {
    const sql = createMockSql();
    const response = await updateDocument(sql, USER_ID, { id: DOC_ID }, deps());
    expect(response.status).toBe(400);
  });

  it('renames a folder', async () => {
    const sql = createMockSql([[{ id: FOLDER_ID, title: 'Renamed' }]]);
    const response = await updateDocument(
      sql,
      USER_ID,
      { kind: 'folder', id: FOLDER_ID, title: 'Renamed' },
      deps(),
    );

    expect(response.status).toBe(200);
    expect((await response.json()).folder.title).toBe('Renamed');
  });

  it('404s a document the caller does not own', async () => {
    const sql = createMockSql([[]]);
    const response = await updateDocument(sql, USER_ID, { id: DOC_ID, title: 'Stolen' }, deps());
    expect(response.status).toBe(404);
  });

  it('updates an owned template title and blocks together', async () => {
    const sql = createMockSql([
      [{ id: TEMPLATE_ID, title: 'Weekly notes', blocks: [{ type: 'list' }] }],
    ]);
    const response = await updateDocument(
      sql,
      USER_ID,
      {
        kind: 'template',
        id: TEMPLATE_ID,
        title: 'Weekly notes',
        blocks: [{ type: 'list', data: { items: [] } }],
      },
      deps(),
    );

    expect(response.status).toBe(200);
    expect((await response.json()).template.title).toBe('Weekly notes');
    expect(sql.calls[0].text).toContain('UPDATE document_templates');
  });

  it('rejects a non-uuid id', async () => {
    const sql = createMockSql();
    const response = await updateDocument(sql, USER_ID, { id: 'not-a-uuid', title: 'x' }, deps());
    expect(response.status).toBe(400);
    expect(sql).not.toHaveBeenCalled();
  });
});

describe('version capture', () => {
  const VERSION_ID = '77777777-7777-4777-8777-777777777777';
  /** @param {Record<string, any>} [overrides] */
  const previousRow = (overrides = {}) => ({
    title: 'Notes',
    folder_id: null,
    blocks: [],
    content_source: 'you',
    session_ended: false,
    ...overrides,
  });
  const saved = { id: DOC_ID, title: 'Notes', folder_id: null };
  /** @param {any} sql */
  const texts = (sql) => sql.calls.map((/** @type {any} */ call) => call.text);
  /** @param {any} sql */
  const updateCall = (sql) =>
    sql.calls.find((/** @type {any} */ call) => call.text.includes('UPDATE documents'));

  it('an ordinary save inside a session adds no query', async () => {
    const sql = createMockSql([[previousRow()], [saved]]);
    const response = await updateDocument(sql, USER_ID, { id: DOC_ID, title: 'Renamed' }, deps());

    expect(response.status).toBe(200);
    expect(texts(sql).some((t) => t.includes('document_versions'))).toBe(false);
    expect(sql.calls).toHaveLength(3);
    expect(sql.calls[0].text).toContain('content_source');
    expect(sql.calls[0].text).toContain("interval '10 minutes'");
  });

  it('a save after a 10-minute gap snapshots before the UPDATE and prunes', async () => {
    const sql = createMockSql([
      [previousRow({ session_ended: true })],
      [{ id: VERSION_ID }],
      [],
      [saved],
    ]);
    const response = await updateDocument(sql, USER_ID, { id: DOC_ID, title: 'Renamed' }, deps());

    expect(response.status).toBe(200);
    expect(texts(sql)[1]).toContain('INSERT INTO document_versions');
    expect(texts(sql)[2]).toContain('DELETE FROM document_versions');
    expect(texts(sql)[3]).toMatch(/^SET\(/);
    expect(texts(sql)[4]).toContain('UPDATE documents');
  });

  it('a stale updatedAt rolls the snapshot back and answers 409', async () => {
    const sql = createMockSql([
      [previousRow({ session_ended: true })],
      [{ id: VERSION_ID }],
      [],
      [],
      [{ exists: 1 }],
    ]);
    let rolledBack = false;
    sql.begin = vi.fn(async (/** @type {any} */ callback) => {
      try {
        return await callback(sql);
      } catch (error) {
        rolledBack = true;
        throw error;
      }
    });
    const response = await updateDocument(
      sql,
      USER_ID,
      { id: DOC_ID, title: 'Renamed', updatedAt: '2026-08-28T12:58:25.526Z' },
      deps(),
    );

    expect(response.status).toBe(409);
    expect(rolledBack).toBe(true);
  });

  it('a stale write without a snapshot needs no rollback and still answers 409', async () => {
    const sql = createMockSql([[previousRow()], [], [{ exists: 1 }]]);
    let rolledBack = false;
    sql.begin = vi.fn(async (/** @type {any} */ callback) => {
      try {
        return await callback(sql);
      } catch (error) {
        rolledBack = true;
        throw error;
      }
    });
    const response = await updateDocument(
      sql,
      USER_ID,
      { id: DOC_ID, title: 'Renamed', updatedAt: '2026-08-28T12:58:25.526Z' },
      deps(),
    );
    expect(response.status).toBe(409);
    expect(rolledBack).toBe(false);
  });

  it('a tags, star, folder or properties-only save never snapshots and keeps content_source', async () => {
    for (const patch of [
      { tags: ['home'] },
      { starred: true },
      { properties: [] },
      { folderId: null },
    ]) {
      const queue = createMockSql([
        [
          previousRow({
            session_ended: true,
            content_source: 'ai',
            tags: [],
            starred: false,
            properties: [{ id: 'p1', name: 'Owner', type: 'text', value: 'Sam' }],
            folder_id: FOLDER_ID,
          }),
        ],
        [saved],
      ]);
      const response = await updateDocument(queue, USER_ID, { id: DOC_ID, ...patch }, deps());
      expect(response.status).toBe(200);
      expect(texts(queue).some((t) => t.includes('document_versions'))).toBe(false);
      const setCall = queue.calls.find((/** @type {any} */ call) => call.text.startsWith('SET('));
      expect(setCall.text).not.toContain('content_source');
      expect(updateCall(queue).values).toContain(false);
    }
  });

  it('an emoji-only or colour-only save is a content write', async () => {
    for (const patch of [{ emoji: '🚀' }, { color: '#1a73e8' }]) {
      const sql = createMockSql([[previousRow()], [saved]]);
      const response = await updateDocument(sql, USER_ID, { id: DOC_ID, ...patch }, deps());
      expect(response.status).toBe(200);
      expect(sql.calls[0].text).toContain('FOR UPDATE');
      const setCall = sql.calls.find((/** @type {any} */ call) => call.text.startsWith('SET('));
      expect(setCall.text).toContain('content_source');
      expect(updateCall(sql).values).toContain(true);
    }
  });

  it('a body equal to the stored row writes nothing and answers with the row as it is', async () => {
    const stored = {
      ...unchangedSession,
      blocks: [{ type: 'paragraph', data: { text: 'Hi' } }],
      created_at: new Date('2026-12-01T10:00:00Z'),
      updated_at: new Date('2026-12-20T10:00:00Z'),
    };
    const sql = createMockSql([[{ ...stored, session_ended: true, content_source: 'ai' }]]);
    const deferSearchSync = vi.fn();
    const response = await updateDocument(
      sql,
      USER_ID,
      {
        id: DOC_ID,
        title: 'Notes',
        // Same block, keys in another order.
        blocks: [{ data: { text: 'Hi' }, type: 'paragraph' }],
        tags: [],
        starred: false,
        source: 'ai',
        updatedAt: '2026-12-20T10:00:00.000Z',
      },
      deps(),
      { deferSearchSync },
    );

    expect(response.status).toBe(200);
    const { document } = await response.json();
    expect(document).toMatchObject({ id: DOC_ID, updated_at: '2026-12-20T10:00:00.000Z' });
    expect(document).not.toHaveProperty('blocks');
    expect(document).not.toHaveProperty('fresh');
    // Only the locking read: no snapshot, no UPDATE, no link or event writes.
    expect(texts(sql)).toHaveLength(1);
    expect(texts(sql)[0]).toContain('FOR UPDATE');
    // Nothing changed, so nothing is reindexed.
    expect(deferSearchSync).not.toHaveBeenCalled();
  });

  it('a no-op body with a stale updatedAt still answers 409', async () => {
    const sql = createMockSql([[{ ...unchangedSession, fresh: false }], [{ exists: 1 }]]);
    const response = await updateDocument(
      sql,
      USER_ID,
      { id: DOC_ID, title: 'Notes', updatedAt: '2000-01-01T00:00:00.000Z' },
      deps(),
    );
    expect(response.status).toBe(409);
    expect(texts(sql).some((t) => t.includes('UPDATE documents'))).toBe(false);
  });

  it('an unchanged title saved with changed tags is not a content write', async () => {
    const sql = createMockSql([[{ ...unchangedSession, session_ended: true }], [saved]]);
    const response = await updateDocument(
      sql,
      USER_ID,
      { id: DOC_ID, title: 'Notes', tags: ['home'] },
      deps(),
    );
    expect(response.status).toBe(200);
    expect(texts(sql).some((t) => t.includes('document_versions'))).toBe(false);
    expect(sql.calls[1].text).toBe('SET(tags)');
    expect(updateCall(sql).values).toContain(false);
  });

  it('records source ai from the body and rejects source connector from the body with 400', async () => {
    const sql = createMockSql([[previousRow()], [{ id: VERSION_ID }], [], [saved]]);
    const response = await updateDocument(
      sql,
      USER_ID,
      { id: DOC_ID, blocks: [{ type: 'paragraph', data: { text: 'AI' } }], source: 'ai' },
      deps(),
    );
    expect(response.status).toBe(200);
    expect(texts(sql)[1]).toContain('INSERT INTO document_versions');
    const set = sql.mock.calls.find((/** @type {any[]} */ call) => !Array.isArray(call[0]))[0];
    expect(set.content_source).toBe('ai');

    const refused = createMockSql();
    const bad = await updateDocument(
      refused,
      USER_ID,
      { id: DOC_ID, title: 'x', source: 'connector' },
      deps(),
    );
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "source must be 'you' or 'ai'" });
    expect(refused).not.toHaveBeenCalled();
  });

  it('a connector write (internal caller) snapshots even inside a session', async () => {
    const sql = createMockSql([[previousRow()], [{ id: VERSION_ID }], [], [saved]]);
    const response = await runAsInternalCaller({ userId: USER_ID, email: 'a@b.c' }, () =>
      updateDocument(sql, USER_ID, { id: DOC_ID, title: 'Renamed', source: 'ai' }, deps()),
    );
    expect(response.status).toBe(200);
    expect(texts(sql)[1]).toContain('INSERT INTO document_versions');
    const set = sql.mock.calls.find((/** @type {any[]} */ call) => !Array.isArray(call[0]))[0];
    expect(set.content_source).toBe('connector');
  });

  it('a you save right after an AI write keeps the AI result as its own version', async () => {
    const sql = createMockSql([
      [previousRow({ content_source: 'ai' })],
      [{ id: VERSION_ID }],
      [],
      [saved],
    ]);
    await updateDocument(sql, USER_ID, { id: DOC_ID, title: 'Renamed' }, deps());
    expect(texts(sql)[1]).toContain('INSERT INTO document_versions');
  });

  it('restore (options.source) snapshots and records source restore', async () => {
    const sql = createMockSql([[previousRow()], [{ id: VERSION_ID }], [], [saved]]);
    const response = await updateDocument(
      sql,
      USER_ID,
      { id: DOC_ID, title: 'Renamed', source: 'nonsense' },
      deps(),
      {},
      { source: 'restore' },
    );
    expect(response.status).toBe(200);
    const set = sql.mock.calls.find((/** @type {any[]} */ call) => !Array.isArray(call[0]))[0];
    expect(set.content_source).toBe('restore');
  });

  it('a new document records who created it', async () => {
    const created = { id: DOC_ID, title: '', blocks: [] };
    const sql = createMockSql([[{ id: USER_ID }], [created]]);
    await createDocument(sql, USER_ID, { kind: 'document' }, deps());
    expect(sql.calls[1].text).toContain('content_source');
    expect(sql.calls[1].values).toContain('you');

    const viaConnector = createMockSql([[{ id: USER_ID }], [created]]);
    await runAsInternalCaller({ userId: USER_ID, email: 'a@b.c' }, () =>
      createDocument(viaConnector, USER_ID, { kind: 'document' }, deps()),
    );
    expect(viaConnector.calls[1].values).toContain('connector');
  });
});

describe('DELETE /documents', () => {
  it('deletes an owned document', async () => {
    const sql = createMockSql([[{ id: DOC_ID }]]);
    const response = await deleteDocument(sql, USER_ID, { kind: 'document', id: DOC_ID });

    expect(response.status).toBe(200);
    expect(sql.calls[0].text).toContain('DELETE FROM documents');
  });

  it('deletes an owned folder', async () => {
    const sql = createMockSql([[{ id: FOLDER_ID }]]);
    const response = await deleteDocument(sql, USER_ID, { kind: 'folder', id: FOLDER_ID });

    expect(response.status).toBe(200);
    expect(sql.calls[0].text).toContain('DELETE FROM document_folders');
  });

  it('404s an id the caller does not own', async () => {
    const sql = createMockSql([[]]);
    const response = await deleteDocument(sql, USER_ID, { kind: 'document', id: DOC_ID });
    expect(response.status).toBe(404);
  });

  it('deletes an owned template', async () => {
    const sql = createMockSql([[{ id: TEMPLATE_ID }]]);
    const response = await deleteDocument(sql, USER_ID, { kind: 'template', id: TEMPLATE_ID });

    expect(response.status).toBe(200);
    expect(sql.calls[0].text).toContain('DELETE FROM document_templates');
  });

  it('rejects a non-uuid id without touching the database', async () => {
    const sql = createMockSql();
    const response = await deleteDocument(sql, USER_ID, { id: 'not-a-uuid' });
    expect(response.status).toBe(400);
    expect(sql).not.toHaveBeenCalled();
  });
});

describe('normalizeBlocks', () => {
  it('accepts an array of objects', () => {
    expect(normalizeBlocks([{ type: 'paragraph' }])).toEqual([{ type: 'paragraph' }]);
  });

  it('rejects non-arrays and arrays holding non-objects', () => {
    expect(normalizeBlocks('nope')).toBeNull();
    expect(normalizeBlocks([{ ok: 1 }, 'nope'])).toBeNull();
    expect(normalizeBlocks([null])).toBeNull();
  });

  it('rejects a payload over the size cap', () => {
    const oversized = [{ type: 'image', data: { url: 'x'.repeat(MAX_BLOCKS_BYTES) } }];
    expect(normalizeBlocks(oversized)).toBeNull();
  });
});

describe('cleanEmoji', () => {
  it('bounds emoji like other text', () => {
    expect(cleanEmoji(' 🚀 ')).toBe('🚀');
    expect(cleanEmoji('x'.repeat(40))).toBe('x'.repeat(16));
    expect(cleanEmoji('')).toBe('');
    expect(cleanEmoji(null)).toBeNull();
  });

  it('accepts ms: followed by a lowercase icon name', () => {
    expect(cleanEmoji('ms:rocket_launch')).toBe('ms:rocket_launch');
    expect(cleanEmoji(' ms:looks_3 ')).toBe('ms:looks_3');
    expect(cleanEmoji(`ms:${'a'.repeat(64)}`)).toBe(`ms:${'a'.repeat(64)}`);
  });

  it('rejects malformed or oversized ms: values instead of truncating them', () => {
    expect(cleanEmoji('ms:')).toBeNull();
    expect(cleanEmoji('ms:Rocket')).toBeNull();
    expect(cleanEmoji('ms:rocket launch')).toBeNull();
    expect(cleanEmoji('ms:<script>')).toBeNull();
    expect(cleanEmoji(`ms:${'a'.repeat(65)}`)).toBeNull();
  });
});

describe('cleanText', () => {
  it('trims and bounds strings, and rejects non-strings', () => {
    expect(cleanText('  hi  ', 10)).toBe('hi');
    expect(cleanText('abcdef', 3)).toBe('abc');
    expect(cleanText(42, 10)).toBeNull();
  });
});
