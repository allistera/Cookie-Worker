// What comes back from the Recycle Bin, on real Postgres: a restore must return
// what the delete took, not only the row itself.
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { insertMessage, insertThread, insertUser } from '../../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../../test/database/index.js';
import { deleteEvent } from '../../cookie-web-calendar/src/calendarEvents.js';
import { deleteDocument } from '../src/documents/documents.js';
import { restoreDocumentVersion } from '../src/documents/documentVersions.js';
import { processObjectCleanup } from '../src/files/objectCleanup.js';
import {
  deleteRecycleBinItems,
  listRecycleBin,
  purgeExpiredRecycleBin,
  restoreRecycleBinItem,
} from '../src/recycleBin.js';
import { deleteProject } from '../src/tasks/projects.js';
import { deleteTaskItem } from '../src/tasks/taskItems.js';

const OWNER = crypto.randomUUID();
const KEY = `${OWNER}/plan`;

describe.skipIf(!hasTestDatabase())('restoring from the recycle bin', () => {
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;
  beforeAll(async () => {
    db = await createMigratedDatabase('recycle bin restore');
    sql = postgres(db.url, { max: 2, onnotice: () => undefined });
  });
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });
  beforeEach(async () => {
    await sql`TRUNCATE users, object_cleanup_jobs, document_images CASCADE`;
    await insertUser(sql, { id: OWNER });
  });

  /** @param {Record<string, any>} fields @returns {Promise<string>} */
  async function task(fields) {
    const [row] =
      await sql`INSERT INTO task_items ${sql({ user_id: OWNER, content: 'Task', ...fields })} RETURNING id`;
    return row.id;
  }
  /** @param {Record<string, any>} fields @returns {Promise<string>} */
  async function project(fields) {
    const [row] =
      await sql`INSERT INTO task_projects ${sql({ user_id: OWNER, name: 'Project', ...fields })} RETURNING id`;
    return row.id;
  }
  /** @param {string} taskId @param {string} body @param {string} [key] */
  const comment = (taskId, body, key) =>
    sql`INSERT INTO task_comments ${sql({
      task_id: taskId,
      user_id: OWNER,
      body,
      ...(key && {
        file_name: 'plan.pdf',
        mime_type: 'application/pdf',
        size_bytes: 4,
        object_key: key,
      }),
    })}`;
  /** @param {string} taskId @param {string} blockerId */
  const block = (taskId, blockerId) =>
    sql`INSERT INTO task_dependencies (user_id, task_id, blocker_id) VALUES (${OWNER}, ${taskId}, ${blockerId})`;
  const links = async () =>
    (await sql`SELECT task_id, blocker_id FROM task_dependencies`)
      .map((row) => `${row.task_id}>${row.blocker_id}`)
      .sort();
  /** @param {Date | null} tasksSyncedAt */
  const connectTodoist = (tasksSyncedAt) =>
    sql`INSERT INTO todoist_connections ${sql({
      user_id: OWNER,
      api_token_encrypted: 'x',
      last_synced_at: tasksSyncedAt,
      tasks_synced_at: tasksSyncedAt,
    })}`;
  /** @param {Record<string, any>} fields @returns {Promise<string>} */
  async function event(fields) {
    const [row] = await sql`INSERT INTO calendar_events ${sql({
      user_id: OWNER,
      title: 'Ferry',
      event_date: '2026-04-05',
      start_time: '10:15',
      duration_minutes: 45,
      ...fields,
    })} RETURNING id`;
    return row.id;
  }
  const calendar = async () =>
    (
      await sql`INSERT INTO calendars (user_id, name, color) VALUES (${OWNER}, 'Home', '#aabbcc') RETURNING id`
    )[0].id;
  const bucket = () => ({ FILES: /** @type {any} */ ({ delete: vi.fn(async () => undefined) }) });
  /** @param {string} type */
  async function restore(type) {
    const [entry] = await sql`SELECT id FROM recycle_bin WHERE item_type = ${type}`;
    const response = await restoreRecycleBinItem(sql, OWNER, { type, id: entry.id }, {});
    expect(response.status).toBe(200);
    expect(await sql`SELECT 1 FROM recycle_bin`).toHaveLength(0);
    return (await response.json()).restored;
  }
  const future = () => new Date(Date.now() + 60_000);
  const past = () => new Date(Date.now() - 60_000);

  describe('tasks', () => {
    it('brings back comments and dependencies, sub-tasks included', async () => {
      const root = await task({ content: 'Launch' });
      const child = await task({ parent_id: root, content: 'Write notes' });
      const [before, after] = [await task({ content: 'Before' }), await task({ content: 'After' })];
      await comment(root, 'Ask Sam');
      await comment(child, 'Draft done');
      await block(root, before);
      await block(after, child);
      const comments = await sql`SELECT * FROM task_comments ORDER BY id`;
      const linked = await links();

      await deleteTaskItem(sql, OWNER, { id: root }, {});
      expect(await links()).toEqual([]);
      await restore('task');

      expect(await sql`SELECT * FROM task_comments ORDER BY id`).toEqual(comments);
      expect(await links()).toEqual(linked);
    });

    it('keeps an attached file while the task is in the bin, and after it returns', async () => {
      const root = await task({});
      await comment(root, '', KEY);
      const env = bucket();

      await deleteTaskItem(sql, OWNER, { id: root }, env);
      await processObjectCleanup(sql, env);
      await restore('task');
      await processObjectCleanup(sql, env);

      expect(env.FILES.delete).not.toHaveBeenCalled();
      expect((await sql`SELECT object_key FROM task_comments`)[0].object_key).toBe(KEY);
    });

    it('removes the attached file once the task is deleted for good', async () => {
      const root = await task({});
      await comment(root, '', KEY);
      const env = bucket();
      await deleteTaskItem(sql, OWNER, { id: root }, env);
      await processObjectCleanup(sql, env);

      await deleteRecycleBinItems(sql, OWNER, { empty: true }, env);
      await processObjectCleanup(sql, env);
      expect(env.FILES.delete).toHaveBeenCalledExactlyOnceWith(KEY);
    });

    it('leaves out a dependency that would now close a loop, or whose other task is gone', async () => {
      const [a, b, c, gone] = [await task({}), await task({}), await task({}), await task({})];
      await block(a, b);
      await block(b, c);
      await block(b, gone);
      await deleteTaskItem(sql, OWNER, { id: b }, {});
      await block(c, a);
      await sql`DELETE FROM task_items WHERE id = ${gone}`;

      await restore('task');
      const now = await links();
      expect(now).toContain(`${c}>${a}`);
      expect(now).toHaveLength(2);
    });

    it('restores an entry saved before comments were kept', async () => {
      const id = crypto.randomUUID();
      const old = {
        task: { id, content: 'Old', kind: 'task', priority: 2, position: 1 },
        subtasks: [],
      };
      await sql`INSERT INTO recycle_bin (user_id, item_type, original_id, title, payload)
        VALUES (${OWNER}, 'task', ${id}, 'Old', ${sql.json(old)})`;
      expect((await restore('task')).id).toBe(id);
      expect((await sql`SELECT content, priority FROM task_items`)[0]).toEqual({
        content: 'Old',
        priority: 2,
      });
    });
  });

  describe('tasks mirrored from Todoist', () => {
    it('keeps the link when no sync has run since, so the next one finds it', async () => {
      await connectTodoist(past());
      const id = await task({ todoist_id: 't1', todoist_pending: 'close' });
      await deleteTaskItem(sql, OWNER, { id }, {});
      await restore('task');
      expect(await sql`SELECT id, todoist_id, todoist_pending FROM task_items`).toEqual([
        { id, todoist_id: 't1', todoist_pending: 'close' },
      ]);
    });

    it('returns to the copy the sync made, with its comments and Cookie sub-tasks', async () => {
      await connectTodoist(past());
      const id = await task({ todoist_id: 't1', content: 'Call', duration_minutes: 25 });
      await task({ parent_id: id, content: 'Find number' });
      await comment(id, 'Before noon');
      await deleteTaskItem(sql, OWNER, { id }, {});
      const home = await project({ name: 'Home' });
      const copy = await task({ todoist_id: 't1', content: 'Call', project_id: home });
      await comment(copy, 'Newer');

      const restored = await restore('task');

      expect(restored.id).toBe(copy);
      expect(restored.destination).toBe(`/tasks?project=${home}&task=${copy}`);
      expect(
        await sql`SELECT content, parent_id, project_id, duration_minutes FROM task_items ORDER BY content`,
      ).toEqual([
        { content: 'Call', parent_id: null, project_id: home, duration_minutes: 25 },
        { content: 'Find number', parent_id: copy, project_id: home, duration_minutes: null },
      ]);
      const bodies =
        await sql`SELECT body FROM task_comments WHERE task_id = ${copy} ORDER BY body`;
      expect(bodies.map((row) => row.body)).toEqual(['Before noon', 'Newer']);
    });

    it('unlinks one Todoist no longer has, which the next sync would delete', async () => {
      const id = await task({ todoist_id: 't1' });
      await deleteTaskItem(sql, OWNER, { id }, {});
      await connectTodoist(future());
      await restore('task');
      expect(await sql`SELECT id, todoist_id FROM task_items`).toEqual([{ id, todoist_id: null }]);
    });

    it('unlinks one when Todoist is not connected', async () => {
      const id = await task({ todoist_id: 't1' });
      await deleteTaskItem(sql, OWNER, { id }, {});
      await restore('task');
      expect((await sql`SELECT todoist_id FROM task_items`)[0].todoist_id).toBeNull();
    });
  });

  describe('projects', () => {
    it('goes to the bin with everything in it, and comes back whole', async () => {
      const work = await project({ name: 'Work', description: 'All of it', is_favorite: true });
      const api = await project({ name: 'API', parent_id: work });
      const other = await project({ name: 'Other' });
      const outside = await task({ project_id: other, content: 'Outside' });
      const root = await task({ project_id: work, content: 'Plan', labels: ['deep'] });
      const child = await task({ project_id: work, parent_id: root, content: 'Step' });
      await task({ project_id: api, kind: 'divider', content: 'Later' });
      const done = await task({ project_id: api, content: 'Done', completed_at: new Date() });
      await comment(child, 'See file', KEY);
      await block(outside, root);
      await block(root, done);
      const snapshot = async () => ({
        projects: await sql`SELECT * FROM task_projects ORDER BY id`,
        tasks:
          await sql`SELECT id, project_id, parent_id, kind, content, labels, completed_at, created_at FROM task_items ORDER BY id`,
        comments: await sql`SELECT * FROM task_comments`,
        links: await links(),
      });
      const before = await snapshot();
      const env = bucket();

      const response = await deleteProject(sql, OWNER, { id: work }, env);
      expect(response.status).toBe(200);
      await processObjectCleanup(sql, env);
      expect(env.FILES.delete).not.toHaveBeenCalled();
      expect(await sql`SELECT id FROM task_projects`).toEqual([{ id: other }]);
      const list = await listRecycleBin(sql, OWNER, new URL('https://x.test/?type=project'));
      const body = await list.json();
      expect(body.counts).toMatchObject({ all: 1, project: 1 });
      expect(body.items[0]).toMatchObject({ type: 'project', title: 'Work', subtitle: '3 tasks' });

      const restored = await restore('project');
      expect(restored).toMatchObject({
        id: work,
        type: 'project',
        title: 'Work',
        destination: `/tasks?project=${work}`,
        fallback: null,
      });
      expect(await snapshot()).toEqual(before);
    });

    it('returns to the top level when its parent project is gone', async () => {
      const parent = await project({ name: 'Parent' });
      const id = await project({ parent_id: parent });
      await deleteProject(sql, OWNER, { id }, {});
      await sql`DELETE FROM task_projects WHERE id = ${parent}`;
      expect((await restore('project')).fallback).toContain('top level');
      expect((await sql`SELECT parent_id FROM task_projects`)[0].parent_id).toBeNull();
    });

    it('returns to the copies the Todoist sync made', async () => {
      await connectTodoist(past());
      const id = await project({ name: 'Home', todoist_id: 'p1' });
      await task({ project_id: id, todoist_id: 't1', content: 'Mirror' });
      await task({ project_id: id, content: 'Mine' });
      await deleteProject(sql, OWNER, { id }, {});
      const copy = await project({ name: 'Home', todoist_id: 'p1' });
      await task({ project_id: copy, todoist_id: 't1', content: 'Mirror' });

      expect((await restore('project')).id).toBe(copy);
      expect(await sql`SELECT id FROM task_projects`).toEqual([{ id: copy }]);
      expect(await sql`SELECT content, project_id FROM task_items ORDER BY content`).toEqual([
        { content: 'Mine', project_id: copy },
        { content: 'Mirror', project_id: copy },
      ]);
    });

    it('does not touch another owner project', async () => {
      const id = await project({});
      const response = await deleteProject(sql, crypto.randomUUID(), { id }, {});
      expect(response.status).toBe(404);
      expect(await sql`SELECT 1 FROM recycle_bin`).toHaveLength(0);
      expect(await sql`SELECT 1 FROM task_projects`).toHaveLength(1);
    });
  });

  it('gives a restored document its search text back', async () => {
    const [document] = await sql`
      INSERT INTO documents ${sql({
        user_id: OWNER,
        title: 'Trip',
        blocks: sql.json([{ type: 'paragraph', data: { text: 'Book the ferry' } }]),
        content_text: 'Trip Book the ferry',
      })} RETURNING id`;
    await deleteDocument(sql, OWNER, { id: document.id }, {});
    await restore('document');
    expect((await sql`SELECT content_text FROM documents`)[0].content_text).toContain(
      'Book the ferry',
    );
  });

  // Each of these links is unique, so a restore cannot take it back from a row
  // that was given it while the entry was in the bin.
  describe('a link something else has taken since', () => {
    it('leaves a commitment with the task made from it later', async () => {
      const messageId = await insertMessage(sql, {
        user_id: OWNER,
        thread_id: await insertThread(sql, { user_id: OWNER }),
      });
      const [commitment] = await sql`
        INSERT INTO commitments (user_id, message_id, quote)
        VALUES (${OWNER}, ${messageId}, 'I will call') RETURNING id`;
      const first = await task({ source_commitment_id: commitment.id });
      await deleteTaskItem(sql, OWNER, { id: first }, {});
      const second = await task({ source_commitment_id: commitment.id });

      expect((await restore('task')).id).toBe(first);
      expect(
        await sql`SELECT id FROM task_items WHERE source_commitment_id = ${commitment.id}`,
      ).toEqual([{ id: second }]);
    });

    it('leaves a line of a document with the event made from it later', async () => {
      const [document] =
        await sql`INSERT INTO documents (user_id, title) VALUES (${OWNER}, 'Day') RETURNING id`;
      const line = {
        calendar: await calendar(),
        source_document_id: document.id,
        source_block_id: 'b1',
      };
      const first = await event(line);
      await deleteEvent(sql, OWNER, { id: first });
      const second = await event(line);

      expect((await restore('event')).id).toBe(first);
      expect(
        await sql`SELECT id, source_document_id, source_block_id FROM calendar_events ORDER BY source_block_id`,
      ).toEqual([
        { id: second, source_document_id: document.id, source_block_id: 'b1' },
        { id: first, source_document_id: null, source_block_id: null },
      ]);
    });

    it('leaves an invitation with the entry it was added as again', async () => {
      const [invitation] = await sql`INSERT INTO calendar_invitations ${sql({
        user_id: OWNER,
        uid: 'ferry@example.com',
        organizer_address: 'ferry@example.com',
        title: 'Ferry',
        start_at: past(),
        end_at: future(),
      })} RETURNING id`;
      const entry = { calendar: await calendar(), invitation_id: invitation.id };
      const first = await event(entry);
      await deleteEvent(sql, OWNER, { id: first });
      const second = await event(entry);

      expect((await restore('event')).id).toBe(first);
      expect(
        await sql`SELECT id FROM calendar_events WHERE invitation_id = ${invitation.id}`,
      ).toEqual([{ id: second }]);
    });
  });

  describe('what was made from a document', () => {
    const document = async () =>
      (await sql`INSERT INTO documents (user_id, title) VALUES (${OWNER}, 'Day') RETURNING id`)[0]
        .id;
    const sources = async () => ({
      tasks: await sql`SELECT id, source_document_id FROM task_items ORDER BY id`,
      events:
        await sql`SELECT id, source_document_id, source_block_id FROM calendar_events ORDER BY id`,
    });

    it('is linked to it again, and nothing else is', async () => {
      const [id, other] = [await document(), await document()];
      const home = await calendar();
      await task({ source_document_id: id });
      await task({ source_document_id: other });
      await task({});
      await event({ calendar: home, source_document_id: id, source_block_id: 'b1' });
      await event({ calendar: home, source_document_id: id, source_block_id: 'b2' });
      await event({ calendar: home, source_document_id: other, source_block_id: 'b1' });
      await event({ calendar: home });
      const before = await sources();

      await deleteDocument(sql, OWNER, { id }, {});
      expect(await sources()).not.toEqual(before);
      await restore('document');

      expect(await sources()).toEqual(before);
    });

    it('is linked again after its own trip through the bin while the document was there', async () => {
      const id = await document();
      const line = { source_document_id: id, source_block_id: 'b1' };
      const [taskId, eventId] = [
        await task({ source_document_id: id }),
        await event({ calendar: await calendar(), ...line }),
      ];
      await deleteDocument(sql, OWNER, { id }, {});
      await deleteTaskItem(sql, OWNER, { id: taskId }, {});
      await deleteEvent(sql, OWNER, { id: eventId });
      for (const type of ['task', 'event', 'document']) {
        const [entry] = await sql`SELECT id FROM recycle_bin WHERE item_type = ${type}`;
        const response = await restoreRecycleBinItem(sql, OWNER, { type, id: entry.id }, {});
        expect(response.status).toBe(200);
      }
      expect(await sources()).toEqual({
        tasks: [{ id: taskId, source_document_id: id }],
        events: [{ id: eventId, ...line }],
      });
    });

    it('stays deleted if it was deleted while the document was in the bin', async () => {
      const id = await document();
      const taskId = await task({ source_document_id: id });
      await deleteDocument(sql, OWNER, { id }, {});
      await sql`DELETE FROM task_items WHERE id = ${taskId}`;
      await restore('document');
      expect(await sources()).toEqual({ tasks: [], events: [] });
    });

    it('does not stop a document deleted before its links were kept', async () => {
      const id = await document();
      await deleteDocument(sql, OWNER, { id }, {});
      await sql`UPDATE recycle_bin SET payload = payload - 'linked_tasks' - 'linked_events'`;
      expect((await restore('document')).id).toBe(id);
    });
  });

  describe('document versions', () => {
    const picture = `https://x.private.blob.vercel-storage.com/documents/${OWNER}/a.png`;
    /** @returns {Promise<string>} */
    async function documentWithVersions() {
      const [document] = await sql`
        INSERT INTO documents ${sql({ user_id: OWNER, title: 'Trip' })} RETURNING id`;
      for (const [name, url] of [
        ['Before the rewrite', picture],
        [null, ''],
      ]) {
        await sql`INSERT INTO document_versions ${sql({
          user_id: OWNER,
          document_id: document.id,
          title: 'Old trip',
          emoji: '',
          blocks: sql.json([{ type: 'image', data: { file: { url } } }]),
          source: 'you',
          name,
          edited_at: past(),
        })}`;
      }
      return document.id;
    }
    const versions = () => sql`SELECT * FROM document_versions ORDER BY id`;
    const picturesInUse = () =>
      sql`SELECT pathname FROM document_images WHERE unreferenced_at IS NULL`;

    it('come back with the document, names and pictures included', async () => {
      const id = await documentWithVersions();
      const before = await versions();
      expect(await picturesInUse()).toHaveLength(1);

      await deleteDocument(sql, OWNER, { id }, {});
      expect(await sql`SELECT 1 FROM documents`).toHaveLength(0);
      expect(await picturesInUse()).toHaveLength(1);
      await restore('document');

      expect(await versions()).toEqual(before);
      expect(await picturesInUse()).toHaveLength(1);
    });

    it('go when the document is deleted for good', async () => {
      const id = await documentWithVersions();
      await deleteDocument(sql, OWNER, { id }, {});
      expect(await versions()).toHaveLength(2);
      const [entry] = await sql`SELECT id FROM recycle_bin`;
      await deleteRecycleBinItems(sql, OWNER, { type: 'document', id: entry.id }, {});
      expect(await versions()).toHaveLength(0);
      expect(await picturesInUse()).toHaveLength(0);
    });

    it('cannot be restored on their own while the document is in the bin', async () => {
      const id = await documentWithVersions();
      await deleteDocument(sql, OWNER, { id }, {});
      const [version] = await versions();
      const response = await restoreDocumentVersion(
        sql,
        OWNER,
        { id: version.id },
        /** @type {any} */ ({}),
        {},
      );
      expect(response.status).toBe(404);
      expect((await response.json()).error).toBe('Version not found');
    });
  });

  describe('mail', () => {
    /** @param {Record<string, any>} [fields] */
    const deletedMail = async (fields = {}) =>
      insertMessage(sql, {
        user_id: OWNER,
        thread_id: await insertThread(sql, { user_id: OWNER }),
        is_deleted: true,
        deleted_at: new Date(Date.now() - 31 * 86_400_000),
        ...fields,
      });
    const searchable = { MEILISEARCH_URL: 'https://search.test', MEILISEARCH_API_KEY: 'k' };

    it('keeps a restored email that Email Expiry had deleted', async () => {
      const [expired, byHand] = [
        await deletedMail({ expired_at: new Date() }),
        await deletedMail(),
      ];
      for (const id of [expired, byHand]) {
        await restoreRecycleBinItem(sql, OWNER, { type: 'email', id });
      }
      const kept = await sql`SELECT id FROM messages WHERE is_kept AND NOT is_deleted`;
      expect(kept).toEqual([{ id: expired }]);
    });

    it.each([
      [
        'alone',
        (id, deps) => deleteRecycleBinItems(sql, OWNER, { type: 'email', id }, searchable, deps),
      ],
      [
        'with the bin',
        (_id, deps) => deleteRecycleBinItems(sql, OWNER, { empty: true }, searchable, deps),
      ],
      ['by the purge', (_id, deps) => purgeExpiredRecycleBin(sql, searchable, deps)],
    ])('takes an email deleted for good %s out of search', async (_how, remove) => {
      const id = await deletedMail();
      const deleteDocuments = vi.fn(async () => ({}));
      await remove(id, { deleteDocuments });
      expect(deleteDocuments).toHaveBeenCalledExactlyOnceWith(
        searchable,
        expect.objectContaining({ name: 'messages' }),
        [id],
      );
      expect(await sql`SELECT 1 FROM messages`).toHaveLength(0);
    });

    it('deletes nothing, and says so, when search cannot be reached', async () => {
      const id = await deletedMail();
      await sql`INSERT INTO recycle_bin (user_id, item_type, original_id, title, payload)
        VALUES (${OWNER}, 'event', ${crypto.randomUUID()}, 'E', '{}')`;
      const deps = { deleteDocuments: vi.fn(async () => Promise.reject(new Error('down'))) };
      for (const body of [{ type: 'email', id }, { empty: true }]) {
        const response = await deleteRecycleBinItems(sql, OWNER, body, searchable, deps);
        expect(response.status).toBe(503);
      }
      await expect(purgeExpiredRecycleBin(sql, searchable, deps)).rejects.toThrow('down');
      expect(await sql`SELECT 1 FROM messages`).toHaveLength(1);
      expect(await sql`SELECT 1 FROM recycle_bin`).toHaveLength(1);
    });
  });
});
