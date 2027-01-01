// The tasks Worker's task-item and document responses, built from real rows,
// against the API contracts in shared/contracts.
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { insertMessage, insertThread, insertUser } from '../../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../../test/database/index.js';
import { expectContract, expectContractResponse } from '../../../shared/test/contracts.js';
import { createTaskItem, getTaskItems, updateTaskItem } from '../src/tasks/taskItems.js';
import { getRelatedDocuments } from '../src/documents/relatedDocuments.js';
import { createDocument, getDocuments, updateDocument } from '../src/documents/documents.js';
import {
  getDocumentVersions,
  nameDocumentVersion,
  renameDocumentVersion,
  restoreDocumentVersion,
} from '../src/documents/documentVersions.js';
import {
  getDocumentMentions,
  getDocumentOutgoingLinks,
} from '../src/documents/documentLinksApi.js';

const USER = crypto.randomUUID();
/** No Meilisearch: the best-effort syncs skip themselves. */
const ENV = {};
const DEPS = /** @type {any} */ ({ env: ENV });

/** @param {string} path */
const url = (path) => new URL(`https://tasks.example${path}`);

describe.skipIf(!hasTestDatabase())('tasks Worker contracts on PostgreSQL', () => {
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;

  beforeAll(async () => {
    db = await createMigratedDatabase('tasks contracts');
    sql = postgres(db.url, { max: 1, onnotice: () => undefined });
    await insertUser(sql, { id: USER });
  });
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });

  /** @param {Record<string, unknown>} fields */
  async function createTask(fields) {
    const body = expectContract('taskItems.create.request', fields);
    const response = await createTaskItem(sql, USER, body, ENV);
    expect(response.status).toBe(201);
    return (await expectContractResponse('taskItems.create', response)).item;
  }

  /** @param {Record<string, unknown>} fields */
  async function createDoc(fields) {
    const response = await createDocument(sql, USER, { kind: 'document', ...fields }, DEPS, ENV);
    expect(response.status).toBe(201);
    return (await expectContractResponse('documents.create', response)).document;
  }

  it('task items: create, update, and the list, page, detail and calendar views', async () => {
    const [project] = await sql`
      INSERT INTO task_projects (user_id, name) VALUES (${USER}, 'Home') RETURNING id`;
    const notes = await createDoc({ title: 'Meeting notes' });
    const parent = await createTask({
      content: 'Plan the trip',
      description: 'Trains and hotels',
      projectId: project.id,
      dueDate: '2026-03-02',
      dueTime: '09:30',
      timeZone: 'Europe/London',
      labels: ['travel'],
      priority: 1,
      sourceDocumentId: notes.id,
    });
    expect(parent.sourceDocument).toMatchObject({ id: notes.id });
    const child = await createTask({ content: 'Book trains', parentId: parent.id });
    const blocker = await createTask({ content: 'Ask for leave', projectId: project.id });
    await sql`INSERT INTO task_dependencies (user_id, task_id, blocker_id)
      VALUES (${USER}, ${parent.id}, ${blocker.id})`;
    await createTask({
      content: 'Water plants',
      recurrence: 'every 3 days',
      today: '2026-03-01',
    });
    await createTask({ kind: 'divider', content: 'Later', projectId: project.id });

    const update = expectContract('taskItems.update.request', { id: child.id, completed: true });
    const updated = await updateTaskItem(sql, USER, update, ENV);
    expect(updated.status).toBe(200);
    await expectContractResponse('taskItems.update', updated);

    const list = await expectContractResponse(
      'taskItems.list',
      await getTaskItems(sql, USER, url(`/task-items?project=${project.id}`)),
    );
    expect(list.items.find((/** @type {any} */ item) => item.id === parent.id).blockedBy).toEqual([
      { id: blocker.id, content: 'Ask for leave' },
    ]);
    await expectContractResponse(
      'taskItems.list',
      await getTaskItems(sql, USER, url('/task-items?project=today&date=2026-03-05')),
    );
    await expectContractResponse(
      'taskItems.page',
      await getTaskItems(sql, USER, url(`/task-items?view=page&project=${project.id}`)),
    );
    const detail = await expectContractResponse(
      'taskItems.detail',
      await getTaskItems(sql, USER, url(`/task-items?view=detail&id=${parent.id}`)),
    );
    expect(detail.counts).toEqual({ total: 1, done: 1 });
    await expectContractResponse(
      'taskItems.calendar',
      await getTaskItems(
        sql,
        USER,
        url('/task-items?view=calendar&from=2026-03-01&to=2026-03-31&completed=1'),
      ),
    );
  });

  it('a task made from a commitment links back to its email and completes it', async () => {
    const thread = await insertThread(sql, { user_id: USER });
    const message = await insertMessage(sql, { user_id: USER, thread_id: thread, subject: 'Deck' });
    const [commitment] = await sql`
      INSERT INTO commitments (user_id, message_id, quote, due_on)
      VALUES (${USER}, ${message}, 'I will send the deck', '2026-03-04') RETURNING id`;
    const task = await createTask({
      content: 'I will send the deck',
      dueDate: '2026-03-04',
      sourceCommitmentId: commitment.id,
    });
    const link = { id: commitment.id, messageId: message, subject: 'Deck' };
    expect(task.sourceCommitment).toEqual(link);
    const detail = await expectContractResponse(
      'taskItems.detail',
      await getTaskItems(sql, USER, url(`/task-items?view=detail&id=${task.id}`)),
    );
    expect(detail.item.sourceCommitment).toEqual(link);
    const again = await createTaskItem(
      sql,
      USER,
      { content: 'Again', sourceCommitmentId: commitment.id },
      ENV,
    );
    expect(again.status).toBe(409);
    const done = await updateTaskItem(sql, USER, { id: task.id, completed: true }, ENV);
    expect(done.status).toBe(200);
    const [row] = await sql`SELECT status FROM commitments WHERE id = ${commitment.id}`;
    expect(row.status).toBe('completed');
  });

  it('suggests only unconnected notes owned by this user, even for stale index hits', async () => {
    const other = await insertUser(sql);
    const [foreign] = await sql`
      INSERT INTO documents (user_id, title, tags)
      VALUES (${other}, 'Another owner', ARRAY['observatory']) RETURNING id`;
    const common = await createDoc({ title: 'Source material' });
    const saved = async (title, text, tags = []) => {
      const doc = await createDoc({ title });
      const blocks = [{ type: 'paragraph', data: { text } }];
      const update = await updateDocument(sql, USER, { id: doc.id, blocks, tags }, DEPS, ENV);
      expect(update.status).toBe(200);
      return doc;
    };
    const link = (id) => `<a href="/documents/${id}">Read</a>`;
    const source = await saved('Lunar camera', link(common.id), ['observatory']);
    const reverse = await saved('Incoming', link(source.id), ['observatory']);
    const reference = await saved('Shares a reference', link(common.id));
    const tagged = await saved('Telescope', 'Optics', ['observatory']);
    const terms = await saved('Settings', 'Camera for lunar imaging');
    const semantic = await createDoc({ title: 'Night photography' });
    await createDoc({ title: 'Dinner' });
    const path = url(`/documents/related?document=${source.id}`);
    const client = {
      index: () => ({
        searchSimilarDocuments: async () => ({
          hits: [foreign, common, reverse, source, semantic].map(({ id }) => ({ id })),
        }),
      }),
    };
    const response = await getRelatedDocuments(
      sql,
      USER,
      path,
      {
        MEILISEARCH_URL: 'https://search.example',
        MEILISEARCH_API_KEY: 'test',
      },
      client,
    );
    const { suggestions } = await expectContractResponse('documents.related', response);
    expect(suggestions).toHaveLength(4);
    expect(suggestions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ documentId: reference.id, sharedTarget: 'document' }),
        expect.objectContaining({ documentId: tagged.id, sharedTags: ['observatory'] }),
        expect.objectContaining({ documentId: terms.id, sharedTerms: ['lunar', 'camera'] }),
        expect.objectContaining({ documentId: semantic.id }),
      ]),
    );
    expect((await getRelatedDocuments(sql, other, path, ENV)).status).toBe(404);
    const fallback = await getRelatedDocuments(sql, USER, path, ENV);
    expect((await expectContractResponse('documents.related', fallback)).suggestions).toHaveLength(
      3,
    );
  });

  it('documents: workspace, one document, page, meta, update, versions and links', async () => {
    const [folder] = await sql`
      INSERT INTO document_folders (user_id, title) VALUES (${USER}, 'Work') RETURNING id`;
    const target = await createDoc({ title: 'Linked' });
    const document = await createDoc({ title: 'Plan', folderId: folder.id });

    const blocks = [
      { id: 'b1', type: 'paragraph', data: { text: 'Hello' } },
      {
        id: 'b2',
        type: 'paragraph',
        data: { text: `See <a href="/documents/${target.id}">x</a>` },
      },
    ];
    const update = expectContract('documents.update.request', {
      id: document.id,
      title: 'Plan for March',
      blocks,
      tags: ['work'],
      properties: [{ id: 'status', name: 'Status', type: 'text', value: 'Draft' }],
      color: '#1a73e8',
      starred: true,
      updatedAt: document.updated_at,
      source: 'ai',
    });
    const updated = await updateDocument(sql, USER, update, DEPS, ENV);
    expect(updated.status).toBe(200);
    await expectContractResponse('documents.update', updated);

    const get = (/** @type {string} */ path) => getDocuments(sql, USER, url(path), DEPS);
    await expectContractResponse('documents.workspace', await get('/documents'));
    const one = await expectContractResponse(
      'documents.get',
      await get(`/documents?id=${document.id}`),
    );
    expect(one.document.blocks.length).toBeGreaterThan(0);
    // Blocks sent alone, as the iOS app does, fill the tab it was created with.
    expect(one.document.tabs).toEqual([
      { id: 'main', parentId: null, title: 'Tab 1', blocks: one.document.blocks },
    ]);
    await expectContractResponse('documents.page', await get('/documents?view=page'));
    // Search hydrates Meilisearch's hits from Postgres; the hits are stubbed.
    const searched = await getDocuments(sql, USER, url('/documents?q=plan'), {
      ...DEPS,
      hybridSearch: async () => [{ id: document.id }, { id: target.id }],
    });
    const found = await expectContractResponse('documents.search', searched);
    expect(found.documents).toHaveLength(2);
    const meta = await expectContractResponse('documents.meta', await get('/documents?view=meta'));
    await expectContractResponse(
      'documents.meta',
      await get(`/documents?view=meta&version=${meta.version}`),
    );

    const named = await nameDocumentVersion(sql, USER, { document: document.id, name: 'Kickoff' });
    expect(named.status).toBe(201);
    const { version } = await expectContractResponse('documents.versions.name', named);
    const versions = await expectContractResponse(
      'documents.versions.list',
      await getDocumentVersions(sql, USER, url(`/documents/versions?document=${document.id}`)),
    );
    expect(versions.versions).toEqual([expect.objectContaining({ id: version.id })]);
    await expectContractResponse(
      'documents.versions.get',
      await getDocumentVersions(sql, USER, url(`/documents/versions?id=${version.id}`)),
    );
    await expectContractResponse(
      'documents.versions.rename',
      await renameDocumentVersion(sql, USER, { id: version.id, name: null }),
    );
    await expectContractResponse(
      'documents.versions.restore',
      await restoreDocumentVersion(sql, USER, { id: version.id }, DEPS, ENV),
    );

    const mentions = await expectContractResponse(
      'documents.links.mentions',
      await getDocumentMentions(sql, USER, url(`/documents/links?type=document&id=${target.id}`)),
    );
    const outgoing = await expectContractResponse(
      'documents.links.outgoing',
      await getDocumentOutgoingLinks(sql, USER, url(`/documents/links?document=${document.id}`)),
    );
    expect(mentions.mentions).toEqual([expect.objectContaining({ documentId: document.id })]);
    expect(outgoing.links).toEqual([expect.objectContaining({ id: target.id, exists: true })]);
  });

  it('documents: an edit to a second tab moves the workspace version', async () => {
    const document = await createDoc({ title: 'Tabbed' });
    const get = (/** @type {string} */ path) => getDocuments(sql, USER, url(path), DEPS);
    /** @param {any[]} second */
    const save = async (second) => {
      const body = expectContract('documents.update.request', {
        id: document.id,
        tabs: [
          { id: 'main', parentId: null, title: 'Tab 1', blocks: [] },
          { id: 'more', parentId: null, title: 'Tab 2', blocks: second },
        ],
      });
      expect((await updateDocument(sql, USER, body, DEPS, ENV)).status).toBe(200);
    };
    await save([]);
    const { version } = await (await get('/documents?view=meta')).json();

    // The first tab, and so `blocks`, stays as it was. Other browser tabs
    // revalidate their list against this version.
    const written = [{ id: 'b1', type: 'paragraph', data: { text: 'Only here' } }];
    await save(written);

    const meta = await (await get(`/documents?view=meta&version=${version}`)).json();
    expect(meta.unchanged).toBeUndefined();
    const one = await expectContractResponse(
      'documents.get',
      await get(`/documents?id=${document.id}`),
    );
    expect(one.document.tabs[1].blocks).toEqual(written);
    expect(one.document.blocks).toEqual([]);
  });
});
