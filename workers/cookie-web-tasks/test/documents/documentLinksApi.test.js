import { describe, expect, it } from 'vitest';
import {
  getDocumentMentions,
  getDocumentOutgoingLinks,
} from '../../src/documents/documentLinksApi.js';
import { createMockSql } from '../helpers.js';

const USER_ID = '55555555-5555-4555-8555-555555555555';
const DOC = '33333333-3333-4333-8333-333333333333';
const EV = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const urlOf = (/** @type {string} */ qs) => new URL(`https://w.test/documents/links?${qs}`);

describe('getDocumentMentions', () => {
  it('returns the owner-scoped documents, newest first, capped at 50', async () => {
    const sql = createMockSql([
      [{ documentId: DOC, title: 'A', emoji: '📄', updatedAt: '2026-12-20T10:00:00.000Z' }],
    ]);
    const res = await getDocumentMentions(sql, USER_ID, urlOf('type=task&id=t1'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      mentions: [
        { documentId: DOC, title: 'A', emoji: '📄', updatedAt: '2026-12-20T10:00:00.000Z' },
      ],
    });
    const call = sql.calls[0];
    expect(call.text).toContain('l.user_id =');
    expect(call.text).toContain('d.user_id =');
    expect(call.text).toMatch(/ORDER BY d\.updated_at DESC/);
    expect(call.text).toContain('LIMIT ?');
    expect(call.values).toEqual([USER_ID, USER_ID, 'task', 't1', 50]);
  });

  it('matches an event on the exact occurrence id', async () => {
    const sql = createMockSql([[]]);
    await getDocumentMentions(
      sql,
      USER_ID,
      urlOf(`type=event&id=${encodeURIComponent(`${EV}:2026-12-21`)}`),
    );
    expect(sql.calls[0].values).toContain(`${EV}:2026-12-21`);
    expect(sql.calls[0].text).toContain('l.target_id =');
  });

  it('lowercases document and email ids', async () => {
    const sql = createMockSql([[]]);
    await getDocumentMentions(sql, USER_ID, urlOf(`type=document&id=${DOC.toUpperCase()}`));
    expect(sql.calls[0].values).toContain(DOC);
  });

  it.each([
    'type=bogus&id=x',
    'id=x',
    'type=task',
    'type=task&id=',
    'type=document&id=nope',
    'type=email&id=nope',
  ])('rejects %s with 400', async (qs) => {
    const sql = createMockSql();
    const res = await getDocumentMentions(sql, USER_ID, urlOf(qs));
    expect(res.status).toBe(400);
    expect(sql.calls).toHaveLength(0);
  });
});

describe('getDocumentOutgoingLinks', () => {
  const row = (
    /** @type {any} */ type,
    /** @type {string} */ id,
    /** @type {string | null} */ date = null,
  ) => ({
    type,
    id,
    date,
  });

  it('404s for a document the user does not own', async () => {
    const sql = createMockSql([[]]);
    const res = await getDocumentOutgoingLinks(sql, USER_ID, urlOf(`document=${DOC}`));
    expect(res.status).toBe(404);
    expect(sql.calls[0].values).toEqual([DOC, USER_ID]);
  });

  it('400s for a document id that is not a uuid', async () => {
    const sql = createMockSql();
    const res = await getDocumentOutgoingLinks(sql, USER_ID, urlOf('document=nope'));
    expect(res.status).toBe(400);
    expect(sql.calls).toHaveLength(0);
  });

  it('returns an empty list without existence queries when there are no links', async () => {
    const sql = createMockSql([[{ id: DOC }], []]);
    const res = await getDocumentOutgoingLinks(
      sql,
      USER_ID,
      urlOf(`document=${DOC.toUpperCase()}`),
    );
    expect(await res.json()).toEqual({ links: [] });
    expect(sql.calls).toHaveLength(2);
  });

  it('reports existence per type and the task project', async () => {
    const doc2 = '11111111-1111-4111-8111-111111111111';
    const doc3 = '22222222-2222-4222-8222-222222222222';
    const mail = '44444444-4444-4444-8444-444444444444';
    const mail2 = '66666666-6666-4666-8666-666666666666';
    const task = '77777777-7777-4777-8777-777777777777';
    const task2 = '88888888-8888-4888-8888-888888888888';
    const proj = '99999999-9999-4999-8999-999999999999';
    const ev2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const links = [
      row('document', doc2),
      row('document', doc3),
      row('email', mail),
      row('email', mail2),
      row('task', task),
      row('task', task2),
      row('task', 'legacy-id'),
      row('event', `${EV}:2026-12-21`, '2026-12-21'),
      row('event', ev2, '2026-12-22'),
      row('event', 'google:abc', '2026-12-23'),
      row('event', 'google:abc@2026-12-24', '2026-12-24'),
    ];
    const sql = createMockSql([
      [{ id: DOC }],
      links,
      [
        { type: 'document', id: doc2, projectId: null },
        { type: 'email', id: mail, projectId: null },
        { type: 'task', id: task, projectId: proj },
        { type: 'task', id: task2, projectId: null },
        { type: 'event', id: EV, projectId: null },
      ],
    ]);
    const res = await getDocumentOutgoingLinks(sql, USER_ID, urlOf(`document=${DOC}`));
    expect(res.status).toBe(200);
    const { links: out } = await res.json();
    expect(out).toEqual([
      { type: 'document', id: doc2, date: null, exists: true, projectId: null },
      { type: 'document', id: doc3, date: null, exists: false, projectId: null },
      { type: 'email', id: mail, date: null, exists: true, projectId: null },
      { type: 'email', id: mail2, date: null, exists: false, projectId: null },
      { type: 'task', id: task, date: null, exists: true, projectId: proj },
      { type: 'task', id: task2, date: null, exists: true, projectId: null },
      { type: 'task', id: 'legacy-id', date: null, exists: false, projectId: null },
      { type: 'event', id: `${EV}:2026-12-21`, date: '2026-12-21', exists: true, projectId: null },
      { type: 'event', id: ev2, date: '2026-12-22', exists: false, projectId: null },
      { type: 'event', id: 'google:abc', date: '2026-12-23', exists: true, projectId: null },
      {
        type: 'event',
        id: 'google:abc@2026-12-24',
        date: '2026-12-24',
        exists: true,
        projectId: null,
      },
    ]);
    // All target types are checked in a single UNION ALL query scoped to the user.
    expect(sql.calls).toHaveLength(3);
    expect(sql.calls[2].values).toContain(USER_ID);
    expect(sql.calls[2].values).toContainEqual([EV, ev2]);
    expect(sql.calls[2].values).toContainEqual([task, task2]);
  });
});
