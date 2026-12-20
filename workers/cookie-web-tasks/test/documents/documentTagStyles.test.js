import { describe, expect, it } from 'vitest';
import { updateTagStyle } from '../../src/documents/documentTagStyles.js';
import { createMockSql } from '../helpers.js';

const USER_ID = '55555555-5555-4555-8555-555555555555';

/** @param {any} sql @param {string} fragment */
const callWith = (sql, fragment) =>
  sql.calls.find((/** @type {{text: string}} */ call) => call.text.includes(fragment));

describe('PATCH /documents kind: tag', () => {
  it('gives an unstyled tag a colour', async () => {
    const sql = createMockSql([[], [{ name: 'project', icon: null, color: '#1a73e8' }]]);
    const response = await updateTagStyle(sql, USER_ID, { name: '#Project', color: '#1A73E8' });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      tag: { name: 'project', icon: null, color: '#1a73e8' },
    });
    expect(callWith(sql, 'INSERT INTO document_tag_styles').values).toEqual([
      USER_ID,
      'project',
      null,
      '#1a73e8',
    ]);
  });

  it('leaves the stored colour alone when only the icon is sent', async () => {
    const sql = createMockSql([
      [{ icon: null, color: '#1a73e8' }],
      [{ name: 'project', icon: 'ms:star', color: '#1a73e8' }],
    ]);
    const response = await updateTagStyle(sql, USER_ID, { name: 'project', icon: 'ms:star' });

    expect((await response.json()).tag).toEqual({
      name: 'project',
      icon: 'ms:star',
      color: '#1a73e8',
    });
    expect(callWith(sql, 'INSERT INTO document_tag_styles').values).toEqual([
      USER_ID,
      'project',
      'ms:star',
      '#1a73e8',
    ]);
  });

  it('leaves the stored icon alone when only the colour is sent', async () => {
    const sql = createMockSql([
      [{ icon: '⭐', color: null }],
      [{ name: 'project', icon: '⭐', color: '#e5484d' }],
    ]);
    await updateTagStyle(sql, USER_ID, { name: 'project', color: '#e5484d' });

    expect(callWith(sql, 'INSERT INTO document_tag_styles').values).toEqual([
      USER_ID,
      'project',
      '⭐',
      '#e5484d',
    ]);
  });

  it('removes the style when clearing the last thing it held', async () => {
    const sql = createMockSql([[{ icon: 'ms:star', color: null }], []]);
    const response = await updateTagStyle(sql, USER_ID, { name: 'project', icon: null });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ tag: { name: 'project', icon: null, color: null } });
    expect(callWith(sql, 'DELETE FROM document_tag_styles').values).toEqual([USER_ID, 'project']);
    expect(callWith(sql, 'INSERT INTO document_tag_styles')).toBeUndefined();
  });

  it('removes the style when both are cleared at once', async () => {
    const sql = createMockSql([[{ icon: 'ms:star', color: '#1a73e8' }], []]);
    const response = await updateTagStyle(sql, USER_ID, {
      name: 'project',
      icon: null,
      color: null,
    });

    expect((await response.json()).tag).toEqual({ name: 'project', icon: null, color: null });
    expect(callWith(sql, 'DELETE FROM document_tag_styles')).toBeDefined();
  });

  // Two halves of a style can be saved at almost the same moment (an icon,
  // then a colour). A row lock cannot serialise them when the tag has no row
  // yet, so the transaction takes a lock on the user and tag themselves.
  it('serialises saves of one tag, even before the tag has a row', async () => {
    const sql = createMockSql([[], [{ name: 'project', icon: null, color: '#1a73e8' }]]);
    await updateTagStyle(sql, USER_ID, { name: '#Project', color: '#1a73e8' });

    expect(sql.begin).toHaveBeenCalledOnce();
    expect(sql.controlCalls).toHaveLength(1);
    expect(sql.controlCalls[0].text).toContain('pg_advisory_xact_lock');
    expect(sql.controlCalls[0].values).toEqual([`document-tag-style:${USER_ID}:project`]);
    // Taken first: the read that the write is computed from comes after it.
    expect(sql.mock.calls[0][0].join('')).toContain('pg_advisory_xact_lock');
    expect(sql.calls[0].text).toContain('SELECT icon, color FROM document_tag_styles');
    expect(sql.calls[0].values).toEqual([USER_ID, 'project']);
  });

  it('rejects a name that is not a tag', async () => {
    for (const name of ['two words', '#', '', undefined, 7]) {
      const sql = createMockSql();
      const response = await updateTagStyle(sql, USER_ID, { name, color: '#1a73e8' });
      expect(response.status).toBe(400);
      expect((await response.json()).error).toBe('name must be a valid document tag');
      expect(sql).not.toHaveBeenCalled();
    }
  });

  it('rejects an icon that is neither an emoji, a symbol nor null', async () => {
    for (const icon of ['ms:Rocket-Launch', '', '   ', 7]) {
      const sql = createMockSql();
      const response = await updateTagStyle(sql, USER_ID, { name: 'project', icon });
      expect(response.status).toBe(400);
      expect((await response.json()).error).toBe(
        'icon must be an emoji, an ms:<icon_name> icon or null',
      );
      expect(sql).not.toHaveBeenCalled();
    }
  });

  it('rejects a colour that is not a hex colour', async () => {
    const sql = createMockSql();
    const response = await updateTagStyle(sql, USER_ID, { name: 'project', color: 'red' });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe(
      'color must be a hex colour such as #1a73e8 or null',
    );
    expect(sql).not.toHaveBeenCalled();
  });

  it('rejects a request that changes nothing', async () => {
    const sql = createMockSql();
    const response = await updateTagStyle(sql, USER_ID, { name: 'project' });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe('Nothing to update');
    expect(sql).not.toHaveBeenCalled();
  });

  it('scopes every statement to the caller', async () => {
    const sql = createMockSql([[{ icon: 'ms:star', color: null }], []]);
    await updateTagStyle(sql, USER_ID, { name: 'project', icon: null });
    const upsert = createMockSql([[], [{ name: 'project', icon: '⭐', color: null }]]);
    await updateTagStyle(upsert, USER_ID, { name: 'project', icon: '⭐' });

    for (const call of [...sql.calls, ...upsert.calls]) {
      expect(call.text).toContain('user_id');
      expect(call.values[0]).toBe(USER_ID);
    }
  });
});
