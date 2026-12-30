import { describe, expect, it, vi } from 'vitest';
import { runAsInternalCaller } from '../../../../shared/internal-identity.js';
import {
  VERSION_SOURCES,
  captureDocumentVersion,
  getDocumentVersions,
  nameDocumentVersion,
  pruneDocumentVersions,
  renameDocumentVersion,
  resolveWriteSource,
  restoreDocumentVersion,
  shouldCaptureVersion,
} from '../../src/documents/documentVersions.js';
import { createMockSql } from '../helpers.js';

const USER_ID = '55555555-5555-4555-8555-555555555555';
const DOC_ID = '33333333-3333-4333-8333-333333333333';
const VERSION_ID = '77777777-7777-4777-8777-777777777777';

describe('shouldCaptureVersion', () => {
  it('captures for ai, connector and restore whatever the gap', () => {
    for (const source of ['ai', 'connector', 'restore'])
      expect(shouldCaptureVersion({ source, previousSource: 'you', sessionEnded: false })).toBe(
        true,
      );
  });

  it('captures a you write after a different writer, or after a 10-minute gap, and not otherwise', () => {
    expect(shouldCaptureVersion({ source: 'you', previousSource: 'ai', sessionEnded: false })).toBe(
      true,
    );
    expect(shouldCaptureVersion({ source: 'you', previousSource: 'you', sessionEnded: true })).toBe(
      true,
    );
    expect(
      shouldCaptureVersion({ source: 'you', previousSource: 'you', sessionEnded: false }),
    ).toBe(false);
  });
});

describe('resolveWriteSource', () => {
  it('resolves the source: internal caller → connector, body ai → ai, default you, junk → null', () => {
    expect(VERSION_SOURCES).toEqual(['you', 'ai', 'connector', 'restore']);
    expect(resolveWriteSource({})).toBe('you');
    expect(resolveWriteSource({ source: 'you' })).toBe('you');
    expect(resolveWriteSource({ source: 'ai' })).toBe('ai');
    expect(resolveWriteSource({ source: 'connector' })).toBeNull();
    expect(resolveWriteSource({ source: 'restore' })).toBeNull();
    expect(resolveWriteSource({ source: null })).toBeNull();
    expect(
      runAsInternalCaller({ userId: USER_ID, email: 'a@b.c' }, () =>
        resolveWriteSource({ source: 'ai' }),
      ),
    ).toBe('connector');
  });
});

describe('captureDocumentVersion', () => {
  it('copies the row in one INSERT … SELECT scoped to the owner, then prunes', async () => {
    const sql = createMockSql([[{ id: VERSION_ID }], []]);
    const captured = await captureDocumentVersion(sql, USER_ID, DOC_ID);

    expect(captured).toEqual({ id: VERSION_ID });
    expect(sql.calls).toHaveLength(2);
    const [insert, prune] = sql.calls;
    expect(insert.text).toContain('INSERT INTO document_versions');
    expect(insert.text).toContain('FROM documents d');
    expect(insert.text).toContain('COALESCE(d.content_updated_at, d.updated_at)');
    expect(insert.text).toContain('d.content_source');
    expect(insert.text).toContain('NOT EXISTS');
    expect(insert.values).toEqual(expect.arrayContaining([USER_ID, DOC_ID, false]));
    expect(prune.text).toContain('DELETE FROM document_versions');
    expect(prune.values).toContain(DOC_ID);
  });

  it('does not prune when nothing was inserted', async () => {
    const sql = createMockSql([[]]);
    expect(await captureDocumentVersion(sql, USER_ID, DOC_ID)).toBeNull();
    expect(sql.calls).toHaveLength(1);
  });

  it('passes the name and drops the guards when forced', async () => {
    const sql = createMockSql([[{ id: VERSION_ID, name: 'Before rewrite' }], []]);
    await captureDocumentVersion(sql, USER_ID, DOC_ID, { name: 'Before rewrite', force: true });
    expect(sql.calls[0].values).toEqual(expect.arrayContaining(['Before rewrite', true]));
  });
});

describe('pruneDocumentVersions', () => {
  it('keeps named versions and ranks the older ones per UTC day', async () => {
    const sql = createMockSql([[]]);
    await pruneDocumentVersions(sql, DOC_ID);
    const [{ text }] = sql.calls;
    expect(text).toContain("PARTITION BY (edited_at AT TIME ZONE 'UTC')::date");
    expect(text).toContain('v.name IS NULL');
    expect(text).toContain("interval '30 days'");
    expect(text).toContain("interval '1 year'");
  });
});

/** @param {string} query */
const url = (query) => new URL(`https://cookie-web-tasks.example/documents/versions${query}`);
const versionRow = {
  id: VERSION_ID,
  document_id: DOC_ID,
  title: 'Notes',
  emoji: '🔹',
  color: null,
  source: 'you',
  name: null,
  edited_at: '2026-12-20T10:00:00.000Z',
};
/** @param {any} sql */
const texts = (sql) => sql.calls.map((/** @type {any} */ call) => call.text);

describe('GET /documents/versions', () => {
  it("lists a document's versions newest first without blocks", async () => {
    const sql = createMockSql([[{ owned: true, versions: [versionRow] }]]);
    const response = await getDocumentVersions(sql, USER_ID, url(`?document=${DOC_ID}`));

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.versions).toEqual([versionRow]);
    expect(body.versions[0]).not.toHaveProperty('blocks');
    expect(sql.calls).toHaveLength(1);
    const [call] = sql.calls;
    expect(call.values).toEqual(expect.arrayContaining([DOC_ID, USER_ID]));
    expect(call.text).toContain('ORDER BY v.edited_at DESC, v.id DESC');
    expect(call.text).toContain('LIMIT 1000');
    expect(call.text).not.toContain('v.blocks');
  });

  it("answers 404 for another user's document and another user's version id", async () => {
    const sql = createMockSql([[]]);
    const response = await getDocumentVersions(sql, USER_ID, url(`?document=${DOC_ID}`));
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Document not found' });
    expect(sql.calls).toHaveLength(1);
    expect(sql.calls[0].values).toContain(USER_ID);

    const one = createMockSql([[]]);
    const missing = await getDocumentVersions(one, USER_ID, url(`?id=${VERSION_ID}`));
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: 'Version not found' });
    expect(one.calls[0].text).toContain('v.user_id = ?');
    expect(one.calls[0].values).toEqual([VERSION_ID, USER_ID]);
  });

  it('returns one version with blocks and tabs', async () => {
    const blocks = [{ type: 'paragraph', data: { text: 'Hi' } }];
    const tabs = [{ id: 't1', parentId: null, title: 'Tab 1', blocks }];
    const sql = createMockSql([[{ ...versionRow, blocks, tabs }]]);
    const response = await getDocumentVersions(sql, USER_ID, url(`?id=${VERSION_ID}`));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.version.blocks).toEqual(blocks);
    expect(body.version.tabs).toEqual(tabs);
    expect(sql.calls[0].text).toContain('v.blocks, v.tabs');
  });

  it('400 for neither, both, or a non-uuid param', async () => {
    for (const query of ['', `?document=${DOC_ID}&id=${VERSION_ID}`, '?document=nope', '?id=1']) {
      const sql = createMockSql();
      const response = await getDocumentVersions(sql, USER_ID, url(query));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'Pass document or id' });
      expect(sql).not.toHaveBeenCalled();
    }
  });
});

describe('POST /documents/versions (name the current state)', () => {
  it('names the current state: 201, inserts with the name', async () => {
    const named = { ...versionRow, name: 'Before rewrite' };
    // FOR UPDATE, no identical unnamed latest to name, INSERT, prune.
    const sql = createMockSql([[{ id: DOC_ID }], [], [named], []]);
    const response = await nameDocumentVersion(sql, USER_ID, {
      document: DOC_ID,
      name: '  Before rewrite ',
    });

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ version: named });
    expect(texts(sql)[0]).toContain('FOR UPDATE');
    const insert = sql.calls[2];
    expect(insert.text).toContain('INSERT INTO document_versions');
    expect(insert.values).toContain('Before rewrite');
    expect(insert.values).toContain(true); // forced: no identical/blank guard
  });

  it('names the latest identical unnamed version instead of inserting', async () => {
    const named = { ...versionRow, name: 'Before rewrite' };
    const sql = createMockSql([[{ id: DOC_ID }], [named]]);
    const response = await nameDocumentVersion(sql, USER_ID, {
      document: DOC_ID,
      name: 'Before rewrite',
    });
    expect(response.status).toBe(201);
    expect(texts(sql)).toContainEqual(expect.stringContaining('UPDATE document_versions'));
    expect(texts(sql).some((/** @type {string} */ t) => t.includes('INSERT'))).toBe(false);
    expect(sql.calls[1].text).toContain('v.name IS NULL');
    expect(sql.calls[1].text).toContain('AND v.tabs = d.tabs');
    expect(sql.calls[1].values).toEqual(
      expect.arrayContaining(['Before rewrite', DOC_ID, USER_ID]),
    );
  });

  it("answers 404 for another user's document", async () => {
    const sql = createMockSql([[]]);
    const response = await nameDocumentVersion(sql, USER_ID, { document: DOC_ID, name: 'x' });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Document not found' });
    expect(sql.calls).toHaveLength(1);

    const bad = createMockSql();
    expect((await nameDocumentVersion(bad, USER_ID, { document: 'nope', name: 'x' })).status).toBe(
      404,
    );
    expect(bad).not.toHaveBeenCalled();
  });

  it('rejects an empty, blank, missing or 101-character name with 400', async () => {
    for (const name of ['', '   ', undefined, null, 42, 'x'.repeat(101), '😀'.repeat(101)]) {
      const sql = createMockSql();
      const response = await nameDocumentVersion(sql, USER_ID, { document: DOC_ID, name });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: 'A name of 1 to 100 characters is required',
      });
      expect(sql).not.toHaveBeenCalled();
    }
  });
});

describe('version names', () => {
  it('counts code points like the database, so 100 emoji are a valid name', async () => {
    const name = '😀'.repeat(100);
    const sql = createMockSql([[{ ...versionRow, name }]]);
    const response = await renameDocumentVersion(sql, USER_ID, { id: VERSION_ID, name });
    expect(response.status).toBe(200);
    expect(sql.calls[0].values[0]).toBe(name);
  });
});

describe('PATCH /documents/versions (rename)', () => {
  it('renames a version scoped to the owner', async () => {
    const renamed = { ...versionRow, name: 'New name' };
    const sql = createMockSql([[renamed]]);
    const response = await renameDocumentVersion(sql, USER_ID, {
      id: VERSION_ID,
      name: 'New name',
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ version: renamed });
    expect(sql.calls[0].values).toEqual(['New name', VERSION_ID, USER_ID]);
    expect(sql.calls[0].text).not.toContain('blocks');
  });

  it('clears a name with null or an empty string', async () => {
    for (const name of [null, '', '  ']) {
      const sql = createMockSql([[versionRow]]);
      const response = await renameDocumentVersion(sql, USER_ID, { id: VERSION_ID, name });
      expect(response.status).toBe(200);
      expect(sql.calls[0].values[0]).toBeNull();
    }
  });

  it('rejects a 101-character, missing or non-string name with 400', async () => {
    for (const body of [
      { id: VERSION_ID, name: 'x'.repeat(101) },
      { id: VERSION_ID },
      { id: VERSION_ID, name: 7 },
    ]) {
      const sql = createMockSql();
      const response = await renameDocumentVersion(sql, USER_ID, body);
      expect(response.status).toBe(400);
      expect(sql).not.toHaveBeenCalled();
    }
  });

  it("answers 404 for another user's version and for a non-uuid id", async () => {
    const sql = createMockSql([[]]);
    const response = await renameDocumentVersion(sql, USER_ID, { id: VERSION_ID, name: 'x' });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Version not found' });

    const bad = createMockSql();
    expect((await renameDocumentVersion(bad, USER_ID, { id: 'nope', name: 'x' })).status).toBe(404);
    expect(bad).not.toHaveBeenCalled();
  });
});

describe('POST /documents/versions/restore', () => {
  const OTHER_DOC = '88888888-8888-4888-8888-888888888888';
  const blocks = [
    { id: 'b1', type: 'paragraph', data: { text: `See <a href="/documents/${OTHER_DOC}">x</a>` } },
  ];
  const version = {
    document_id: DOC_ID,
    title: 'Old title',
    emoji: '📄',
    color: '#1a73e8',
    blocks,
  };
  const deps = {
    env: {},
    hybridSearch: vi.fn(async () => {
      throw new Error('not used');
    }),
  };
  const saved = {
    id: DOC_ID,
    folder_id: null,
    title: 'Old title',
    emoji: '📄',
    starred: false,
    tags: [],
    color: '#1a73e8',
    properties: [],
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-20T12:00:00.000Z',
  };
  const current = {
    title: 'New title',
    folder_id: null,
    blocks: [],
    content_source: 'you',
    session_ended: false,
  };
  const restoreQueue = () =>
    createMockSql([[version], [current], [{ id: VERSION_ID }], [], [saved], []]);
  /** @param {any} sql */
  const updateCall = (sql) =>
    sql.calls.find((/** @type {any} */ call) => call.text.includes('UPDATE documents'));

  it('restore snapshots the current state, then writes title, emoji, colour and blocks with source restore', async () => {
    const sql = restoreQueue();
    const response = await restoreDocumentVersion(sql, USER_ID, { id: VERSION_ID }, deps, {});

    expect(response.status).toBe(200);
    const t = texts(sql);
    expect(t[0]).toContain('FROM document_versions v');
    expect(sql.calls[0].values).toEqual([VERSION_ID, USER_ID]);
    expect(t[1]).toContain('FOR UPDATE');
    expect(t[2]).toContain('INSERT INTO document_versions'); // pre-restore snapshot, no gap needed
    expect(t.indexOf(updateCall(sql).text)).toBeGreaterThan(2);
    const set = sql.mock.calls.find((/** @type {any[]} */ call) => !Array.isArray(call[0]))[0];
    expect(set).toMatchObject({
      title: 'Old title',
      emoji: '📄',
      color: '#1a73e8',
      content_source: 'restore',
    });
    expect(set.blocks).toEqual({ __json: blocks });
    expect(set.content_text).toContain('Old title');
    expect(t.some((/** @type {string} */ text) => text.includes('document_links'))).toBe(true); // replaceDocumentLinks ran
  });

  it('returns the restored document with its blocks', async () => {
    const sql = restoreQueue();
    const response = await restoreDocumentVersion(sql, USER_ID, { id: VERSION_ID }, deps, {});
    const body = await response.json();
    expect(body.document).toEqual({ ...saved, blocks });
  });

  it("404 for another user's version and for a missing id; 400 for a non-uuid", async () => {
    const sql = createMockSql([[]]);
    const response = await restoreDocumentVersion(sql, USER_ID, { id: VERSION_ID }, deps, {});
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Version not found' });
    expect(sql.calls).toHaveLength(1);
    expect(sql.calls[0].text).toContain('v.user_id = ?');

    for (const body of [{ id: 'nope' }, {}]) {
      const bad = createMockSql();
      expect((await restoreDocumentVersion(bad, USER_ID, body, deps, {})).status).toBe(400);
      expect(bad).not.toHaveBeenCalled();
    }
  });

  it('does not send an updatedAt guard', async () => {
    const sql = restoreQueue();
    await restoreDocumentVersion(
      sql,
      USER_ID,
      { id: VERSION_ID, updatedAt: '2026-12-20T12:00:00.000Z' },
      deps,
      {},
    );
    const call = updateCall(sql);
    expect(call.values).toContain(null); // expectedUpdatedAt
    expect(call.values).not.toContain('2026-12-20T12:00:00.000Z');
  });

  it('passes a failure of the update path through', async () => {
    // The document vanished between reading the version and locking the row.
    const sql = createMockSql([[version], []]);
    const response = await restoreDocumentVersion(sql, USER_ID, { id: VERSION_ID }, deps, {});
    expect(response.status).toBe(404);
  });
});
