import { describe, expect, test, vi } from 'vitest';

import {
  deleteRecycleBinItems,
  listRecycleBin,
  purgeExpiredRecycleBin,
  RECYCLE_BIN_RETENTION_DAYS,
  restoreRecycleBinItem,
} from '../src/recycleBin.js';

const USER = '11111111-1111-4111-8111-111111111111';
const ITEM_ID = '22222222-2222-4222-8222-222222222222';
const ORIG_ID = '33333333-3333-4333-8333-333333333333';
const SUB_ID = '44444444-4444-4444-8444-444444444444';
const FOLDER_ID = '55555555-5555-4555-8555-555555555555';
const CAL_ID = '66666666-6666-4666-8666-666666666666';

/** @param {any[][]} responses */
function createMockSql(responses) {
  let index = 0;
  /** @type {{text: string, values: unknown[]}[]} */
  const calls = [];
  /** @type {any} */
  const sql = (/** @type {TemplateStringsArray} */ strings, ...values) => {
    const text = strings.join('?');
    calls.push({ text, values });
    return Promise.resolve(responses[index++] ?? []);
  };
  sql.json = (/** @type {unknown} */ value) => ({ __json: value });
  sql.begin = async (/** @type {(tx: any) => Promise<any>} */ fn) => fn(sql);
  sql.calls = calls;
  return sql;
}

describe('listRecycleBin', () => {
  test('merges deleted emails and snapshots newest first with per-type counts', async () => {
    const sql = createMockSql([
      [{ count: 1 }],
      [
        { type: 'document', count: 1 },
        { type: 'task', count: 2 },
      ],
      [
        {
          id: ORIG_ID,
          subject: 'Invoice',
          fromName: 'Alice',
          fromAddress: 'alice@example.com',
          isSent: false,
          isArchived: false,
          scheduledFor: null,
          expiredAt: null,
          deletedAt: '2026-12-28T10:00:00.000Z',
          expiresAt: '2027-01-27T10:00:00.000Z',
        },
      ],
      [
        {
          id: ITEM_ID,
          type: 'document',
          originalId: SUB_ID,
          title: 'Q4 Notes',
          subtitle: 'Work',
          deletedAt: '2026-12-29T08:00:00.000Z',
          expiresAt: '2027-01-28T08:00:00.000Z',
        },
      ],
    ]);

    const response = await listRecycleBin(sql, USER, new URL('https://tasks.example/recycle-bin'));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.retentionDays).toBe(RECYCLE_BIN_RETENTION_DAYS);
    expect(body.counts).toEqual({
      all: 4,
      email: 1,
      document: 1,
      file: 0,
      task: 2,
      event: 0,
      project: 0,
    });
    expect(body.items.map((item) => item.type)).toEqual(['document', 'email']);
    expect(body.items[1]).toMatchObject({
      id: ORIG_ID,
      title: 'Invoice',
      subtitle: 'Alice · Inbox',
    });
  });

  test('rejects an unsupported type filter', async () => {
    const response = await listRecycleBin(
      createMockSql([]),
      USER,
      new URL('https://tasks.example/recycle-bin?type=notes'),
    );
    expect(response.status).toBe(400);
  });
});

describe('restoreRecycleBinItem', () => {
  test('restores a soft-deleted email and clears search_indexed_at', async () => {
    const sql = createMockSql([
      [{ id: ORIG_ID, subject: 'Welcome', isArchived: false, isSent: false }],
    ]);
    const response = await restoreRecycleBinItem(sql, USER, { type: 'email', id: ORIG_ID });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      restored: {
        id: ORIG_ID,
        type: 'email',
        title: 'Welcome',
        destination: `/inbox?open=${ORIG_ID}`,
        fallback: null,
      },
    });
    expect(sql.calls[0].text).toContain('SET is_deleted = false, search_indexed_at = NULL');
  });

  test('restores a document to Documents root when its original folder was deleted', async () => {
    const sql = createMockSql([
      [
        {
          id: ITEM_ID,
          originalId: ORIG_ID,
          title: 'Plan',
          payload: { title: 'Plan', folder_id: FOLDER_ID, blocks: [], tags: ['work'] },
        },
      ],
      [], // folder check: deleted
      [], // availableId check: free
      [], // INSERT INTO documents
      [], // DELETE FROM recycle_bin
    ]);
    const response = await restoreRecycleBinItem(sql, USER, { type: 'document', id: ITEM_ID }, {});
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.restored).toMatchObject({
      id: ORIG_ID,
      type: 'document',
      destination: `/documents/${ORIG_ID}`,
    });
    expect(body.restored.fallback).toContain('Documents root');
    // Deleted before every document had a tab: it comes back with one.
    const insert = sql.calls.find((call) => call.text.includes('INSERT INTO documents'));
    expect(insert?.values).toContainEqual({
      __json: [{ id: 'main', parentId: null, title: 'Tab 1', blocks: [] }],
    });
  });

  test('restores document tabs and rebuilds document_links across all tabs', async () => {
    const linkedDocId = '77777777-7777-4777-8777-777777777777';
    const tabs = [
      {
        id: 't1',
        parentId: null,
        title: 'Overview',
        blocks: [{ type: 'paragraph', data: { text: 'Main' } }],
      },
      {
        id: 't2',
        parentId: null,
        title: 'Notes',
        blocks: [
          {
            type: 'paragraph',
            data: { text: `See <a href="/documents/${linkedDocId}">linked</a>` },
          },
        ],
      },
    ];
    const sql = createMockSql([
      [
        {
          id: ITEM_ID,
          originalId: ORIG_ID,
          title: 'Tabbed Plan',
          payload: {
            title: 'Tabbed Plan',
            folder_id: null,
            blocks: tabs[0].blocks,
            tabs,
            tags: [],
          },
        },
      ],
      [], // availableId check: free
      [], // INSERT INTO documents
      [], // INSERT INTO document_links
      [], // DELETE FROM recycle_bin
    ]);
    sql.array = (/** @type {unknown[]} */ values) => ({ __array: values });
    const response = await restoreRecycleBinItem(sql, USER, { type: 'document', id: ITEM_ID }, {});
    expect(response.status).toBe(200);
    const insertDoc = sql.calls.find((c) => c.text.includes('INSERT INTO documents'));
    expect(insertDoc.text).toContain('blocks, tabs, tags');
    expect(insertDoc.values).toContainEqual({ __json: tabs });
    const insertLinks = sql.calls.find((c) => c.text.includes('INSERT INTO document_links'));
    expect(insertLinks).toBeDefined();
    expect(insertLinks.values).toContainEqual({ __array: [linkedDocId] });
  });

  test('restores an uploaded file with its intact R2 object_key', async () => {
    const sql = createMockSql([
      [
        {
          id: ITEM_ID,
          originalId: ORIG_ID,
          title: 'Receipt.pdf',
          objectKey: `${USER}/abc`,
          payload: {
            name: 'Receipt.pdf',
            mime_type: 'application/pdf',
            size_bytes: 1200,
            object_key: `${USER}/abc`,
            folder_id: FOLDER_ID,
          },
        },
      ],
      [{ id: FOLDER_ID }], // folder exists
      [], // availableId check
      [], // INSERT INTO document_files
      [], // DELETE FROM recycle_bin
    ]);
    const response = await restoreRecycleBinItem(sql, USER, { type: 'file', id: ITEM_ID });
    expect(response.status).toBe(200);
    expect((await response.json()).restored).toEqual({
      id: ORIG_ID,
      type: 'file',
      title: 'Receipt.pdf',
      destination: `/documents?folder=${FOLDER_ID}`,
      fallback: null,
    });
  });

  test('restores a task with its captured sub-tasks and falls back to Inbox when its project is gone', async () => {
    const sql = createMockSql([
      [], // advisory lock
      [
        {
          id: ITEM_ID,
          originalId: ORIG_ID,
          title: 'Ship release',
          payload: {
            task: { id: ORIG_ID, content: 'Ship release', project_id: FOLDER_ID, priority: 2 },
            subtasks: [{ id: SUB_ID, parent_id: ORIG_ID, content: 'Write notes', priority: 4 }],
          },
        },
      ],
      [], // project missing
      // Nothing else is found, so each task returns under its own id.
    ]);
    const response = await restoreRecycleBinItem(sql, USER, { type: 'task', id: ITEM_ID }, {});
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.restored).toMatchObject({
      id: ORIG_ID,
      type: 'task',
      destination: `/tasks?project=inbox&task=${ORIG_ID}`,
    });
    expect(body.restored.fallback).toContain('Tasks Inbox');
    const insert = sql.calls.find((c) => c.text.includes('INSERT INTO task_items'));
    expect(insert.values[1].__json).toMatchObject([
      { id: ORIG_ID, parent_id: null, project_id: null },
      { id: SUB_ID, parent_id: ORIG_ID, project_id: null },
    ]);
  });

  test('restores a calendar event to the primary native calendar when its original calendar is gone', async () => {
    const sql = createMockSql([
      [
        {
          id: ITEM_ID,
          originalId: ORIG_ID,
          title: 'Dentist',
          payload: {
            title: 'Dentist',
            event_date: '2026-12-30',
            start_time: '10:00',
            duration_minutes: 45,
            calendar: FOLDER_ID,
          },
        },
      ],
      [], // original calendar missing
      [{ id: CAL_ID }], // primary native calendar
      [], // availableId
      [], // INSERT INTO calendar_events
      [], // DELETE FROM recycle_bin
    ]);
    const response = await restoreRecycleBinItem(sql, USER, { type: 'event', id: ITEM_ID });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.restored).toMatchObject({
      id: ORIG_ID,
      type: 'event',
      destination: `/calendar?date=2026-12-30&event=${ORIG_ID}`,
    });
    expect(body.restored.fallback).toContain('primary calendar');
  });

  test('rejects invalid type or id and 404s missing items', async () => {
    expect(
      (await restoreRecycleBinItem(createMockSql([]), USER, { type: 'bad', id: ITEM_ID })).status,
    ).toBe(400);
    expect(
      (await restoreRecycleBinItem(createMockSql([[]]), USER, { type: 'email', id: ORIG_ID }))
        .status,
    ).toBe(404);
  });
});

describe('deleteRecycleBinItems and purgeExpiredRecycleBin', () => {
  test('permanently deletes a single file and removes its R2 object', async () => {
    const env = { FILES: /** @type {any} */ ({ delete: vi.fn(async () => {}) }) };
    const sql = createMockSql([[{ id: ITEM_ID, objectKey: `${USER}/abc` }]]);
    const response = await deleteRecycleBinItems(sql, USER, { type: 'file', id: ITEM_ID }, env);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ deleted: 1 });
    expect(env.FILES.delete).toHaveBeenCalledWith(`${USER}/abc`);
  });

  test('empties the whole recycle bin across messages and snapshots', async () => {
    const env = { FILES: /** @type {any} */ ({ delete: vi.fn(async () => {}) }) };
    const sql = createMockSql([
      [], // the condition on scheduled emails, a fragment
      [{ id: ORIG_ID }],
      [
        { id: ITEM_ID, objectKey: null },
        { id: SUB_ID, objectKey: `${USER}/f1` },
      ],
    ]);
    const response = await deleteRecycleBinItems(sql, USER, { empty: true }, env);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ deleted: 3 });
    expect(env.FILES.delete).toHaveBeenCalledExactlyOnceWith(`${USER}/f1`);
  });

  test('purges expired snapshots and 30-day-old deleted messages in the hourly cron', async () => {
    const env = { FILES: /** @type {any} */ ({ delete: vi.fn(async () => {}) }) };
    const sql = createMockSql([
      [{ id: ITEM_ID, objectKey: `${USER}/expired-file` }],
      [], // the condition on scheduled emails, a fragment
      [{ id: ORIG_ID }, { id: SUB_ID }],
    ]);
    const result = await purgeExpiredRecycleBin(sql, env);
    expect(result).toEqual({ snapshots: 1, emails: 2 });
    expect(env.FILES.delete).toHaveBeenCalledExactlyOnceWith(`${USER}/expired-file`);
  });

  test('batches R2 object deletes into a single array call when multiple files expire', async () => {
    const env = { FILES: /** @type {any} */ ({ delete: vi.fn(async () => {}) }) };
    const sql = createMockSql([
      [
        { id: ITEM_ID, objectKey: `${USER}/expired-1` },
        { id: SUB_ID, objectKey: `${USER}/expired-2` },
      ],
      [],
    ]);
    const result = await purgeExpiredRecycleBin(sql, env);
    expect(result).toEqual({ snapshots: 2, emails: 0 });
    expect(env.FILES.delete).toHaveBeenCalledExactlyOnceWith([
      `${USER}/expired-1`,
      `${USER}/expired-2`,
    ]);
  });
});
