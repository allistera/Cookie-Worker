import { describe, expect, it } from 'vitest';
import { runAsInternalCaller } from '../../../shared/internal-identity.js';
import {
  VERSION_SOURCES,
  captureDocumentVersion,
  pruneDocumentVersions,
  resolveWriteSource,
  shouldCaptureVersion,
} from '../src/documentVersions.js';
import { createMockSql } from './helpers.js';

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
