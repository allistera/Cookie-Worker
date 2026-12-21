// Task trees and list order against the migrated schema: the moves, reparents
// and re-arrangements whose correctness lives in SQL (recursive descendant
// walks, the cycle guard, position dealing, the per-owner advisory lock)
// rather than in anything a mock SQL client can check.
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { insertUser } from '../../../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../../../test/database/index.js';
import {
  createTaskItem,
  createTaskTree,
  deleteTaskItem,
  getTaskItems,
  reorderTaskItems,
  updateTaskItem,
} from '../../src/tasks/taskItems.js';
import { expectContract } from '../../../../shared/test/contracts.js';

const USER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const MISSING = '99999999-9999-4999-8999-999999999999';
/** No Meilisearch, no R2: the best-effort syncs skip themselves. */
const ENV = {};

/** @param {Response} response */
async function body(response) {
  return /** @type {any} */ (await response.json());
}

describe.skipIf(!hasTestDatabase())('task trees and ordering on PostgreSQL', () => {
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;
  const connect = () => postgres(db.url, { max: 1, connection: { statement_timeout: 10000 } });
  beforeAll(async () => {
    db = await createMigratedDatabase('task tree');
    sql = connect();
  });
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });
  beforeEach(async () => {
    await sql`TRUNCATE users CASCADE`;
    for (const id of [USER, OTHER]) await insertUser(sql, { id });
  });

  /** @param {string} name @param {string} [userId] */
  async function project(name, userId = USER) {
    const [row] = await sql`INSERT INTO task_projects (user_id, name)
      VALUES (${userId}, ${name}) RETURNING id`;
    return String(row.id);
  }

  /** @param {Record<string, any>} fields @param {string} [userId] */
  async function task(fields, userId = USER) {
    const response = await createTaskItem(sql, userId, fields, ENV);
    expect(response.status).toBe(201);
    return expectContract('taskItems.create', await body(response)).item;
  }

  /** @param {string} id */
  async function row(id) {
    const [found] = await sql`SELECT id, project_id AS "projectId", parent_id AS "parentId",
      position, today_position AS "todayPosition" FROM task_items WHERE id = ${id}`;
    return found;
  }

  /** @param {string} query */
  async function listed(query) {
    const response = await getTaskItems(sql, USER, new URL(`https://x/task-items?${query}`));
    return expectContract('taskItems.list', await body(response)).items.map(
      (/** @type {any} */ item) => item.content,
    );
  }

  describe('createTaskTree', () => {
    it('saves the parent and its children together, the children in the parent project', async () => {
      const response = await createTaskTree(
        sql,
        USER,
        {
          content: 'Plan trip',
          description: null,
          dueDate: '2026-12-24',
          subtasks: [{ content: 'Book train' }, { content: 'Pack' }],
        },
        ENV,
      );
      expect(response.status).toBe(201);
      const { item, subtasks } = await body(response);
      expect(item.dueDate).toBe('2026-12-24');
      expect(subtasks.map((/** @type {any} */ child) => child.parentId)).toEqual([
        item.id,
        item.id,
      ]);
      // Children carry no date of their own and live in the parent's list
      // (the Inbox here), after it in creation order.
      const children = await sql`SELECT content, due_date, project_id FROM task_items
        WHERE parent_id = ${item.id} ORDER BY position, created_at`;
      expect(children.map((child) => [child.content, child.due_date, child.project_id])).toEqual([
        ['Book train', null, null],
        ['Pack', null, null],
      ]);
    });

    it('rolls the whole tree back when one child cannot be saved', async () => {
      await expect(
        createTaskTree(
          sql,
          USER,
          { content: 'Parent', subtasks: [{ content: 'Fine' }, { content: '   ' }] },
          ENV,
        ),
      ).rejects.toThrow('Could not save generated task');
      expect(await sql`SELECT id FROM task_items`).toHaveLength(0);
    });
  });

  describe('moving and reparenting', () => {
    it('moves every descendant, at any depth, with a parent that changes project', async () => {
      const work = await project('Work');
      const home = await project('Home');
      const parent = await task({ content: 'Parent', projectId: work });
      const child = await task({ content: 'Child', parentId: parent.id });
      const grandchild = await task({ content: 'Grandchild', parentId: child.id });
      const bystander = await task({ content: 'Bystander', projectId: work });

      const response = await updateTaskItem(sql, USER, { id: parent.id, projectId: home }, ENV);
      expect(response.status).toBe(200);

      for (const id of [parent.id, child.id, grandchild.id]) {
        expect((await row(id)).projectId).toBe(home);
      }
      expect((await row(bystander.id)).projectId).toBe(work);
    });

    it('moves a tree to the Inbox (a NULL project) and back', async () => {
      const work = await project('Work');
      const parent = await task({ content: 'Parent', projectId: work });
      const child = await task({ content: 'Child', parentId: parent.id });

      await updateTaskItem(sql, USER, { id: parent.id, projectId: null }, ENV);
      expect((await row(child.id)).projectId).toBeNull();
      expect(await listed('project=inbox')).toEqual(['Parent', 'Child']);

      await updateTaskItem(sql, USER, { id: parent.id, projectId: work }, ENV);
      expect((await row(child.id)).projectId).toBe(work);
      expect(await listed('project=inbox')).toEqual([]);
    });

    it('refuses to move a sub-task out of its parent project on its own', async () => {
      const work = await project('Work');
      const home = await project('Home');
      const parent = await task({ content: 'Parent', projectId: work });
      const child = await task({ content: 'Child', parentId: parent.id });

      const response = await updateTaskItem(sql, USER, { id: child.id, projectId: home }, ENV);
      expect(response.status).toBe(400);
      expect((await row(child.id)).projectId).toBe(work);
    });

    it('takes the new parent project when a task is reparented across projects', async () => {
      const work = await project('Work');
      const home = await project('Home');
      const newParent = await task({ content: 'Home parent', projectId: home });
      const moving = await task({ content: 'Moving', projectId: work });
      const movingChild = await task({ content: 'Moving child', parentId: moving.id });

      const response = await updateTaskItem(
        sql,
        USER,
        { id: moving.id, parentId: newParent.id },
        ENV,
      );
      expect(response.status).toBe(200);
      expect(await row(moving.id)).toMatchObject({ parentId: newParent.id, projectId: home });
      expect((await row(movingChild.id)).projectId).toBe(home);
    });

    it('refuses a reparent that would make a task its own descendant, at any depth', async () => {
      const top = await task({ content: 'Top' });
      const middle = await task({ content: 'Middle', parentId: top.id });
      const bottom = await task({ content: 'Bottom', parentId: middle.id });

      const ontoGrandchild = await updateTaskItem(
        sql,
        USER,
        { id: top.id, parentId: bottom.id },
        ENV,
      );
      expect(ontoGrandchild.status).toBe(400);
      const ontoItself = await updateTaskItem(sql, USER, { id: top.id, parentId: top.id }, ENV);
      expect(ontoItself.status).toBe(400);
      expect((await row(top.id)).parentId).toBeNull();
    });

    it('refuses a parent owned by someone else, or that does not exist, or a divider', async () => {
      const mine = await task({ content: 'Mine' });
      const theirs = await task({ content: 'Theirs' }, OTHER);
      const divider = await task({ kind: 'divider' });

      for (const parentId of [theirs.id, MISSING]) {
        const response = await updateTaskItem(sql, USER, { id: mine.id, parentId }, ENV);
        expect(response.status).toBe(404);
      }
      const ontoDivider = await updateTaskItem(
        sql,
        USER,
        { id: mine.id, parentId: divider.id },
        ENV,
      );
      expect(ontoDivider.status).toBe(400);
      expect((await row(mine.id)).parentId).toBeNull();
    });

    it('cannot complete both halves of a two-task cycle when the reparents race', async () => {
      const a = await task({ content: 'A' });
      const b = await task({ content: 'B' });
      const other = connect();
      try {
        const results = await Promise.all([
          updateTaskItem(sql, USER, { id: a.id, parentId: b.id }, ENV),
          updateTaskItem(other, USER, { id: b.id, parentId: a.id }, ENV),
        ]);
        // The owner's advisory lock runs them one after the other, so the
        // second sees the first's parent and its cycle check refuses it.
        expect(results.map((response) => response.status).sort()).toEqual([200, 400]);
        const rows = await sql`SELECT id FROM task_items WHERE parent_id IS NULL`;
        expect(rows).toHaveLength(1);
      } finally {
        await other.end();
      }
    });

    it('puts a sub-task created during a project move in the parent final project', async () => {
      const work = await project('Work');
      const home = await project('Home');
      const parent = await task({ content: 'Parent', projectId: work });
      const holder = connect();
      const mover = connect();
      const inserter = connect();
      const waiting = async () =>
        (
          await sql`SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'`
        )[0].n;
      // Hold the owner lock so the move and the insert queue behind it in a
      // known order: the move first, then the child insert. The gate opens in
      // finally too, so a failed poll cannot leave the holder waiting.
      const gate = Promise.withResolvers();
      try {
        const locked = Promise.withResolvers();
        const held = holder.begin(async (tx) => {
          await tx`SELECT pg_advisory_xact_lock(hashtextextended(${USER}, 1))`;
          locked.resolve(undefined);
          await gate.promise;
        });
        await locked.promise;
        const move = updateTaskItem(mover, USER, { id: parent.id, projectId: home }, ENV);
        await expect.poll(waiting, { timeout: 10_000 }).toBe(1);
        const insert = createTaskItem(inserter, USER, {
          content: 'Late child',
          parentId: parent.id,
        });
        await expect.poll(waiting, { timeout: 10_000 }).toBe(2);
        gate.resolve(undefined);
        await held;
        expect((await move).status).toBe(200);
        const created = await body(await insert);
        expect(created.item.projectId).toBe(home);
      } finally {
        gate.resolve(undefined);
        await Promise.all([holder.end(), mover.end(), inserter.end()]);
      }
      const rows = await sql`SELECT DISTINCT project_id FROM task_items`;
      expect(rows.map((found) => found.project_id)).toEqual([home]);
    });

    it('deletes a task together with its whole subtree and nothing else', async () => {
      const parent = await task({ content: 'Parent' });
      const child = await task({ content: 'Child', parentId: parent.id });
      await task({ content: 'Grandchild', parentId: child.id });
      const sibling = await task({ content: 'Sibling' });

      expect((await deleteTaskItem(sql, USER, { id: parent.id }, ENV)).status).toBe(200);
      const left = await sql`SELECT id FROM task_items`;
      expect(left.map((found) => found.id)).toEqual([sibling.id]);
      // Somebody else's id is a 404, not a delete.
      expect((await deleteTaskItem(sql, OTHER, { id: sibling.id }, ENV)).status).toBe(404);
    });
  });

  describe('reorderTaskItems', () => {
    it('deals the rows their existing positions in the new order, splitting ties', async () => {
      const first = await task({ content: 'First' });
      const second = await task({ content: 'Second' });
      const third = await task({ content: 'Third' });
      // An earlier renumbering left two rows sharing a position.
      await sql`UPDATE task_items SET position = 3 WHERE id IN (${first.id}, ${second.id})`;
      await sql`UPDATE task_items SET position = 5 WHERE id = ${third.id}`;

      const response = await reorderTaskItems(sql, USER, {
        ids: [third.id, second.id, first.id],
      });
      const { items } = await body(response);
      expect(items).toHaveLength(3);

      const positions = Object.fromEntries(
        (await sql`SELECT id, position FROM task_items`).map((found) => [found.id, found.position]),
      );
      expect(positions[third.id]).toBe(3);
      expect(positions[second.id]).toBeCloseTo(3.001, 6);
      expect(positions[first.id]).toBe(5);
      expect(await listed('project=inbox')).toEqual(['Third', 'Second', 'First']);
    });

    it('leaves rows outside the reordered set where they were', async () => {
      const a = await task({ content: 'A' });
      const b = await task({ content: 'B' });
      const c = await task({ content: 'C' });
      await sql`UPDATE task_items SET position = CASE id
        WHEN ${a.id}::uuid THEN 1 WHEN ${b.id}::uuid THEN 2 ELSE 3 END`;

      await reorderTaskItems(sql, USER, { ids: [b.id, a.id] });
      expect((await row(c.id)).position).toBe(3);
      expect(await listed('project=inbox')).toEqual(['B', 'A', 'C']);
    });

    it("ignores another owner's ids and never moves their rows", async () => {
      const mine = await task({ content: 'Mine' });
      const theirs = await task({ content: 'Theirs' }, OTHER);
      const before = (await row(theirs.id)).position;

      const { items } = await body(
        await reorderTaskItems(sql, USER, { ids: [theirs.id, mine.id] }),
      );
      expect(items.map((/** @type {any} */ item) => item.id)).toEqual([mine.id]);
      expect((await row(theirs.id)).position).toBe(before);

      const none = await body(await reorderTaskItems(sql, USER, { ids: [MISSING] }));
      expect(none.items).toEqual([]);
    });

    it("numbers one Today day 1..n across projects without touching each project's order", async () => {
      const work = await project('Work');
      const home = await project('Home');
      const w1 = await task({ content: 'W1', projectId: work, dueDate: '2026-12-20' });
      const w2 = await task({ content: 'W2', projectId: work, dueDate: '2026-12-20' });
      const h1 = await task({ content: 'H1', projectId: home, dueDate: '2026-12-20' });
      const positions = await sql`SELECT id, position FROM task_items ORDER BY id`;

      await reorderTaskItems(sql, USER, { ids: [h1.id, w2.id, w1.id], view: 'today' });

      const today = await sql`SELECT id, today_position FROM task_items`;
      expect(Object.fromEntries(today.map((found) => [found.id, found.today_position]))).toEqual({
        [h1.id]: 1,
        [w2.id]: 2,
        [w1.id]: 3,
      });
      expect(await sql`SELECT id, position FROM task_items ORDER BY id`).toEqual(positions);
      expect(await listed('project=today&date=2026-12-20')).toEqual(['H1', 'W2', 'W1']);
      expect(await listed(`project=${work}`)).toEqual(['W1', 'W2']);
    });

    it('orders Today by date first, then by Today rank, with unranked rows after ranked ones', async () => {
      await task({ content: 'Overdue', dueDate: '2026-12-18' });
      const ranked = await task({ content: 'Ranked', dueDate: '2026-12-20' });
      await task({ content: 'Unranked', dueDate: '2026-12-20' });
      await task({ content: 'Tomorrow', dueDate: '2026-12-21' });
      await reorderTaskItems(sql, USER, { ids: [ranked.id], view: 'today' });

      expect(await listed('project=today&date=2026-12-20')).toEqual([
        'Overdue',
        'Ranked',
        'Unranked',
      ]);
    });

    it('slots a paged Today re-arrangement after the ranks other pages hold', async () => {
      const ranked = await task({ content: 'Ranked', dueDate: '2026-12-20' });
      const a = await task({ content: 'A', dueDate: '2026-12-20' });
      const b = await task({ content: 'B', dueDate: '2026-12-20' });
      await sql`UPDATE task_items SET today_position = 7 WHERE id = ${ranked.id}`;

      await reorderTaskItems(sql, USER, { ids: [b.id, a.id], view: 'today', paged: true });

      expect((await row(ranked.id)).todayPosition).toBe(7);
      const [rb, ra] = [await row(b.id), await row(a.id)];
      expect(rb.todayPosition).toBeGreaterThan(7);
      expect(ra.todayPosition).toBeGreaterThan(rb.todayPosition);
    });

    it('clears a Today rank when the task moves to another day', async () => {
      const item = await task({ content: 'Moves', dueDate: '2026-12-20' });
      await reorderTaskItems(sql, USER, { ids: [item.id], view: 'today' });
      expect((await row(item.id)).todayPosition).toBe(1);

      await updateTaskItem(sql, USER, { id: item.id, dueDate: '2026-12-22' }, ENV);
      expect((await row(item.id)).todayPosition).toBeNull();
    });
  });

  describe('a divider placed after an anchor', () => {
    it('lands right after the anchor, renumbering the list around it', async () => {
      const a = await task({ content: 'A' });
      const b = await task({ content: 'B' });
      const c = await task({ content: 'C' });
      // Ties as an old renumbering leaves them: the list still has one order
      // (position, created_at, id), and the divider goes after B in it.
      await sql`UPDATE task_items SET position = 1`;

      const response = await createTaskItem(
        sql,
        USER,
        { kind: 'divider', content: 'Later', afterId: b.id },
        ENV,
      );
      expect(response.status).toBe(201);
      const rows = await sql`SELECT COALESCE(NULLIF(content, ''), kind) AS label, position
        FROM task_items ORDER BY position`;
      expect(rows.map((found) => found.label)).toEqual(['A', 'B', 'Later', 'C']);
      expect(rows.map((found) => found.position)).toEqual([1, 2, 3, 4]);
      expect((await row(c.id)).position).toBe(4);
      expect((await row(a.id)).position).toBe(1);
    });

    it('refuses an anchor in another list or that is a sub-task, and creates nothing', async () => {
      const work = await project('Work');
      const elsewhere = await task({ content: 'Elsewhere', projectId: work });
      const parent = await task({ content: 'Parent' });
      const child = await task({ content: 'Child', parentId: parent.id });

      for (const afterId of [elsewhere.id, child.id]) {
        const response = await createTaskItem(sql, USER, { kind: 'divider', afterId }, ENV);
        expect(response.status).toBe(404);
      }
      expect(await sql`SELECT id FROM task_items WHERE kind = 'divider'`).toHaveLength(0);
    });
  });
});
