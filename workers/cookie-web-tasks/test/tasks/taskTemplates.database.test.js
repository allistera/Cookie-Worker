import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { insertUser } from '../../../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../../../test/database/index.js';
import {
  applyTaskTemplate,
  captureTaskTemplate,
  deleteTaskTemplate,
  getTaskTemplate,
  listTaskTemplates,
  saveTaskTemplate,
} from '../../src/tasks/taskTemplates.js';

const owner = crypto.randomUUID();
const other = crypto.randomUUID();
const draft = {
  name: '  Launch  ',
  steps: [
    {
      content: 'Draft',
      priority: 2,
      description: 'Brief',
      labels: ['@Team', 'team'],
      dayOffset: 0,
      durationMinutes: 45,
    },
    { content: 'Review', depth: 1, dayOffset: 2 },
    { content: 'Check figures', depth: 2, durationMinutes: null },
    { content: 'Approve', depth: 1 },
    { content: 'Publish', dayOffset: 3 },
  ],
};

/** @param {Response} response */
async function read(response) {
  return /** @type {any} */ (await response.json());
}

describe.skipIf(!hasTestDatabase())('task templates', () => {
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;
  beforeAll(async () => {
    db = await createMigratedDatabase('task templates');
    sql = postgres(db.url, { max: 2, onnotice: () => undefined });
  });
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });
  beforeEach(async () => {
    await sql`TRUNCATE users CASCADE`;
    for (const id of [owner, other]) await insertUser(sql, { id });
  });

  async function create() {
    const response = await saveTaskTemplate(sql, owner, draft);
    expect(response.status).toBe(201);
    return (await read(response)).template;
  }
  async function project(userId) {
    const [row] =
      await sql`INSERT INTO task_projects(user_id,name) VALUES (${userId}, 'Website') RETURNING id`;
    return row.id;
  }

  it('creates independent ordered groups in a project and Inbox with fresh IDs, dates and registered labels', async () => {
    const { id, revision } = await create();
    const projectId = await project(owner);
    const deferSearchSync = vi.fn();
    const res = await applyTaskTemplate(
      sql,
      owner,
      id,
      { revision, projectId, startDate: '2028-02-28' },
      { deferSearchSync },
    );
    expect(res.status).toBe(201);
    const result = await read(res);
    const rows =
      await sql`SELECT id, parent_id, content, description, priority, labels, duration_minutes, due_date::text AS due, completed_at FROM task_items WHERE project_id=${projectId} ORDER BY position`;
    expect(rows.map((t) => t.content)).toEqual(draft.steps.map((s) => s.content));
    expect(rows.map((t) => t.due)).toEqual(['2028-02-28', '2028-03-01', null, null, '2028-03-02']);
    expect(rows[0]).toMatchObject({
      description: 'Brief',
      labels: ['team'],
      priority: 2,
      duration_minutes: 45,
    });
    expect(rows[2].duration_minutes).toBeNull();
    expect(rows.map((t) => t.parent_id)).toEqual([null, rows[0].id, rows[1].id, rows[0].id, null]);
    expect(result).toEqual({ roots: [rows[0].id, rows[4].id], count: 5 });
    expect(deferSearchSync.mock.calls.map((call) => call[1])).toEqual(
      result.roots.map((id) => 'task:' + id),
    );
    expect(await sql`SELECT name FROM task_labels WHERE user_id=${owner}`).toMatchObject([
      { name: 'team' },
    ]);
    await sql`UPDATE task_items SET content='Finished', completed_at=now() WHERE id=${rows[0].id}`;
    const copy = await applyTaskTemplate(sql, owner, id, { revision, startDate: '2026-03-07' }, {});
    expect(copy.status).toBe(201);
    const inbox =
      await sql`SELECT id,content,due_date::text AS due,completed_at FROM task_items WHERE project_id IS NULL ORDER BY position`;
    expect(inbox).toHaveLength(5);
    expect(inbox[0].id).not.toBe(rows[0].id);
    expect(inbox[0]).toMatchObject({ content: 'Draft', completed_at: null, due: '2026-03-07' });
    expect(inbox[1].due).toBe('2026-03-09');
    expect((await deleteTaskTemplate(sql, owner, id, { revision })).ok).toBe(true);
    expect(await sql`SELECT id FROM task_items`).toHaveLength(10);
  });

  it('captures descendants even when complete, collapses overlapping selections and leaves out old dates and IDs', async () => {
    const { id, revision } = await create();
    const { roots } = await read(
      await applyTaskTemplate(sql, owner, id, { revision, startDate: '2026-03-07' }, {}),
    );
    const [child] =
      await sql`UPDATE task_items SET completed_at=now() WHERE content='Review' RETURNING id`;
    const { steps } = await read(
      await captureTaskTemplate(sql, owner, { ids: [roots[1], child.id, roots[0]] }),
    );
    expect(steps.map((t) => [t.content, t.depth])).toEqual([
      ['Publish', 0],
      ['Draft', 0],
      ['Review', 1],
      ['Check figures', 2],
      ['Approve', 1],
    ]);
    expect(steps[1]).toEqual({
      content: 'Draft',
      depth: 0,
      description: 'Brief',
      priority: 2,
      labels: ['team'],
      dayOffset: null,
      durationMinutes: 45,
    });
    expect(steps[2]).not.toHaveProperty('completedAt');
    expect((await captureTaskTemplate(sql, other, { ids: roots })).status).toBe(404);
    const subtree = await read(await captureTaskTemplate(sql, owner, { ids: [child.id] }));
    expect(subtree.steps.map((s) => s.depth)).toEqual([0, 1]);
  });

  it('isolates templates and destinations by owner and refuses stale revisions', async () => {
    const template = await create();
    const { id, revision } = template;
    expect((await read(await listTaskTemplates(sql, owner))).templates).toEqual([
      { id, revision, name: 'Launch', count: 5 },
    ]);
    expect((await read(await listTaskTemplates(sql, other))).templates).toEqual([]);
    expect((await getTaskTemplate(sql, other, id)).status).toBe(404);
    expect((await applyTaskTemplate(sql, other, id, { revision }, {})).status).toBe(404);
    expect((await deleteTaskTemplate(sql, other, id, { revision })).ok).toBe(false);
    expect((await saveTaskTemplate(sql, other, template, id)).ok).toBe(false);
    expect(
      (await applyTaskTemplate(sql, owner, id, { revision, projectId: await project(other) }, {}))
        .status,
    ).toBe(404);
    const changed = await saveTaskTemplate(
      sql,
      owner,
      { ...template, name: 'New', steps: [{ content: 'Ready' }] },
      id,
    );
    expect((await read(changed)).template.revision).toBe(2);
    expect((await saveTaskTemplate(sql, owner, template, id)).status).toBe(409);
    expect((await deleteTaskTemplate(sql, owner, id, { revision })).status).toBe(409);
    expect((await applyTaskTemplate(sql, owner, id, { revision }, {})).status).toBe(409);
    expect(await sql`SELECT id FROM task_items`).toHaveLength(0);
    expect((await read(await getTaskTemplate(sql, owner, id))).template.name).toBe('New');
    expect((await applyTaskTemplate(sql, owner, id, { revision: 2 }, {})).status).toBe(201);
  });

  it('rolls back the entire group and labels if the last insert fails, without indexing', async () => {
    const { id, revision } = await create();
    const deferSearchSync = vi.fn();
    await sql`ALTER TABLE task_items ADD CONSTRAINT refuse_last CHECK (content <> 'Publish')`;
    try {
      await expect(
        applyTaskTemplate(
          sql,
          owner,
          id,
          { revision, startDate: '2026-03-07' },
          { deferSearchSync },
        ),
      ).rejects.toMatchObject({ code: '23514' });
      expect(await sql`SELECT id FROM task_items`).toHaveLength(0);
      expect(await sql`SELECT name FROM task_labels`).toHaveLength(0);
      expect(deferSearchSync).not.toHaveBeenCalled();
    } finally {
      await sql`ALTER TABLE task_items DROP CONSTRAINT refuse_last`;
    }
  });

  it('rejects invalid dates before writing any tasks or labels', async () => {
    const { id, revision } = await create();
    for (const startDate of [null, '2026-02-29', '9999-12-28', '9999-12-31', '0000-01-01']) {
      expect((await applyTaskTemplate(sql, owner, id, { revision, startDate }, {})).status).toBe(
        400,
      );
    }
    expect(await sql`SELECT id FROM task_items`).toHaveLength(0);
    expect(await sql`SELECT name FROM task_labels`).toHaveLength(0);
  });

  it('preserves order at the limit and never silently truncates a larger selection', async () => {
    const steps = Array.from({ length: 50 }, (_, i) => ({
      content: 'Step ' + i,
      depth: i ? 1 : 0,
    }));
    const { template } = await read(
      await saveTaskTemplate(sql, owner, { name: 'Checklist', steps }),
    );
    const { roots } = await read(
      await applyTaskTemplate(sql, owner, template.id, { revision: 1 }, {}),
    );
    const copied = await read(await captureTaskTemplate(sql, owner, { ids: roots }));
    expect(copied.steps.map((row) => row.content)).toEqual(steps.map((row) => row.content));
    await sql`INSERT INTO task_items (user_id,parent_id,content) VALUES (${owner},${roots[0]},'Extra')`;
    expect((await captureTaskTemplate(sql, owner, { ids: roots })).status).toBe(400);

    // A real task can be nested more deeply than a template.
    let parent = null;
    for (let depth = 0; depth < 6; depth++) {
      const [row] =
        await sql`INSERT INTO task_items (user_id,parent_id,content) VALUES (${owner},${parent},'Nested') RETURNING id`;
      if (!depth) roots[0] = row.id;
      parent = row.id;
    }
    expect((await captureTaskTemplate(sql, owner, { ids: roots })).status).toBe(400);
  });

  it('rejects invalid outlines and metadata', async () => {
    const step = { content: 'A' };
    for (const steps of [
      [],
      [null],
      [{ content: ' ' }],
      [{ content: 'a'.repeat(501) }],
      [{ ...step, depth: 1 }],
      [step, { ...step, depth: 2 }],
      Array(51).fill(step),
      Array.from({ length: 6 }, (_, depth) => ({ ...step, depth })),
      [{ ...step, priority: 5 }],
      [{ ...step, durationMinutes: -1 }],
      [{ ...step, labels: ['bad label'] }],
      [{ ...step, dayOffset: 1.5 }],
      [{ ...step, description: 4 }],
    ]) {
      expect((await saveTaskTemplate(sql, owner, { name: 'Sale', steps })).status).toBe(400);
    }
    expect((await saveTaskTemplate(sql, owner, { name: ' ', steps: [step] })).status).toBe(400);
    expect((await captureTaskTemplate(sql, owner, { ids: [] })).status).toBe(400);
    expect(await sql`SELECT id FROM task_templates`).toHaveLength(0);
  });
});
