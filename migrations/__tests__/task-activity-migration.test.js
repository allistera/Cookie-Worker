import { readFile } from 'node:fs/promises';
import process from 'node:process';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  addTaskDependency,
  getTaskDependencies,
  removeTaskDependency,
} from '../../workers/cookie-web-tasks/src/taskDependencies.js';
import {
  parseTaskFilterQuery,
  taskQuerySql,
} from '../../workers/cookie-web-tasks/src/taskFilterQuery.js';
import { getTaskDetail } from '../../workers/cookie-web-tasks/src/taskPages.js';

const databaseUrl = process.env.TASK_ACTIVITY_TEST_DATABASE_URL;
if (process.env.CI && !databaseUrl)
  throw new Error('CI must provide the task activity test database');
if (databaseUrl) {
  const url = new URL(databaseUrl);
  if (
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    url.pathname !== '/cookie_task_activity_test'
  )
    throw new Error(
      'Task activity tests require the isolated localhost cookie_task_activity_test database',
    );
}
const USER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

describe.skipIf(!databaseUrl)('0097 task activity on PostgreSQL', () => {
  let sql;
  let backfill;
  beforeAll(async () => {
    sql = postgres(databaseUrl, { max: 1 });
    await sql.unsafe(`
      CREATE ROLE anon; CREATE ROLE authenticated;
      CREATE TABLE public.users (id uuid PRIMARY KEY);
      CREATE TABLE public.task_projects (id uuid PRIMARY KEY, user_id uuid REFERENCES users(id) ON DELETE CASCADE);
      CREATE TABLE public.task_items (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        project_id uuid REFERENCES task_projects(id) ON DELETE CASCADE,
        parent_id uuid REFERENCES task_items(id) ON DELETE CASCADE,
        kind text NOT NULL DEFAULT 'task', content text NOT NULL, description text,
        due_date date, due_time time, time_zone text, labels text[] DEFAULT '{}',
        priority smallint DEFAULT 4, recurrence text, position double precision, today_position double precision,
        completed_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(), search_indexed_at timestamptz
      );
    `);
    await sql`INSERT INTO users VALUES (${USER})`;
    await sql`INSERT INTO task_items (user_id, content, created_at, completed_at)
      VALUES (${USER}, 'Earlier task', '2026-01-01T10:00:00Z', '2026-01-02T10:00:00Z')`;
    const migration = await readFile(new URL('../0097_task_activity.sql', import.meta.url), 'utf8');
    await sql.begin((tx) => tx.unsafe(migration.replace(/^(BEGIN|COMMIT);[ \t]*$/gm, '')));
    const durationMigration = await readFile(
      new URL('../0098_task_duration.sql', import.meta.url),
      'utf8',
    );
    await sql.begin((tx) => tx.unsafe(durationMigration.replace(/^(BEGIN|COMMIT);[ \t]*$/gm, '')));
    const positionMigration = await readFile(
      new URL('../0117_task_activity_ignore_position.sql', import.meta.url),
      'utf8',
    );
    await sql.begin((tx) => tx.unsafe(positionMigration.replace(/^(BEGIN|COMMIT);[ \t]*$/gm, '')));
    backfill = await sql`SELECT action, occurred_at FROM task_activity ORDER BY occurred_at`;
    const dependencies = await readFile(
      new URL('../0133_task_dependencies.sql', import.meta.url),
      'utf8',
    );
    await sql.begin((tx) => tx.unsafe(dependencies.replace(/^(BEGIN|COMMIT);[ \t]*$/gm, '')));
    await sql.unsafe(`CREATE TABLE public.documents (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, title text NOT NULL DEFAULT '')`);
    const sourceDocument = await readFile(
      new URL('../0134_task_source_document.sql', import.meta.url),
      'utf8',
    );
    await sql.begin((tx) => tx.unsafe(sourceDocument.replace(/^(BEGIN|COMMIT);[ \t]*$/gm, '')));
  });
  beforeEach(async () => {
    await sql`TRUNCATE users CASCADE`;
    await sql`INSERT INTO users VALUES (${USER}), (${OTHER})`;
  });
  afterAll(async () => {
    await sql?.end();
  });

  async function task(extra = {}) {
    const [row] =
      await sql`INSERT INTO task_items ${sql({ user_id: USER, content: 'Write notes', ...extra })} RETURNING id`;
    return row.id;
  }
  async function actions(id) {
    return sql`SELECT action, changes FROM task_activity WHERE task_id = ${id} ORDER BY occurred_at, id`;
  }

  it('stores estimates independently of dates and records changes and clearing', async () => {
    const id = await task({ duration_minutes: 45 });
    await sql`UPDATE task_items SET duration_minutes = 90 WHERE id = ${id}`;
    await sql`UPDATE task_items SET content = 'New title' WHERE id = ${id}`;
    const [row] = await sql`SELECT duration_minutes FROM task_items WHERE id = ${id}`;
    expect(row.duration_minutes).toBe(90);
    await sql`UPDATE task_items SET duration_minutes = NULL WHERE id = ${id}`;
    const history = await actions(id);
    expect(history[1].changes.duration_minutes).toEqual({ before: 45, after: 90 });
    expect(history[3].changes.duration_minutes).toEqual({ before: 90, after: null });
  });

  it.each([0, -1, 1441])('rejects an out-of-range estimate %s', async (duration) => {
    await expect(task({ duration_minutes: duration })).rejects.toThrow('violates check constraint');
  });

  it('rejects estimates on dividers', async () => {
    await expect(task({ kind: 'divider', duration_minutes: 30 })).rejects.toThrow(
      'violates check constraint',
    );
  });

  it('backfills only known creation and completion timestamps', () => {
    expect(backfill.map((row) => [row.action, row.occurred_at.toISOString()])).toEqual([
      ['created', '2026-01-01T10:00:00.000Z'],
      ['completed', '2026-01-02T10:00:00.000Z'],
    ]);
  });

  it('records edits, completion, reopening and deletion atomically without losing history', async () => {
    const id = await task();
    await sql`UPDATE task_items SET content = 'Ship notes', description = 'Reviewed' WHERE id = ${id}`;
    await sql`UPDATE task_items SET completed_at = now() WHERE id = ${id}`;
    await sql`UPDATE task_items SET completed_at = now(), updated_at = now() WHERE id = ${id}`;
    await sql`UPDATE task_items SET completed_at = NULL WHERE id = ${id}`;
    await sql`DELETE FROM task_items WHERE id = ${id}`;
    const history = await actions(id);
    expect(history.map((row) => row.action)).toEqual([
      'created',
      'edited',
      'completed',
      'reopened',
      'deleted',
    ]);
    expect(history[1].changes.content).toEqual({ before: 'Write notes', after: 'Ship notes' });
    expect(history[1].changes.description).toEqual({ before: null, after: 'Reviewed' });
  });

  it('ignores no-op writes, search indexing and dividers', async () => {
    const id = await task();
    await task({ kind: 'divider' });
    await sql`UPDATE task_items SET content = content, updated_at = now(), search_indexed_at = now()`;
    expect(await actions(id)).toHaveLength(1);
    expect(await sql`SELECT id FROM task_activity`).toHaveLength(1);
  });

  it('records no event for reordering, and leaves position out of other edits', async () => {
    const id = await task({ position: 1 });
    await sql`UPDATE task_items SET position = 2, today_position = 5 WHERE id = ${id}`;
    await sql`UPDATE task_items SET position = 3, content = 'Moved and renamed' WHERE id = ${id}`;
    const history = await actions(id);
    expect(history.map((row) => row.action)).toEqual(['created', 'edited']);
    expect(Object.keys(history[1].changes)).toEqual(['content']);
  });

  it('records each recurring occurrence without marking the next occurrence complete', async () => {
    const id = await task({ recurrence: 'every day', due_date: '2026-10-16' });
    await sql`UPDATE task_items SET due_date = '2026-10-17', last_occurrence_completed_at = clock_timestamp() WHERE id = ${id}`;
    await sql`UPDATE task_items SET due_date = '2026-10-18', last_occurrence_completed_at = clock_timestamp() WHERE id = ${id}`;
    expect((await actions(id)).filter((row) => row.action === 'completed')).toHaveLength(2);
    const [row] = await sql`SELECT completed_at FROM task_items WHERE id = ${id}`;
    expect(row.completed_at).toBeNull();
  });

  it('uses the changed occurrence stamp even when a prior completed stamp remains', async () => {
    const id = await task({ completed_at: '2026-10-15T10:00:00Z' });
    await sql`UPDATE task_items SET last_occurrence_completed_at = '2026-10-16T10:00:00Z' WHERE id = ${id}`;
    const rows =
      await sql`SELECT occurred_at FROM task_activity WHERE task_id = ${id} AND action = 'completed' ORDER BY occurred_at`;
    expect(rows.map((row) => row.occurred_at.toISOString())).toEqual([
      '2026-10-15T10:00:00.000Z',
      '2026-10-16T10:00:00.000Z',
    ]);
  });

  it('retains parent and child deletion events, but erases everything on account deletion', async () => {
    const parent = await task();
    const child = await task({ parent_id: parent });
    await sql`DELETE FROM task_items WHERE id = ${parent}`;
    expect((await actions(child)).map((row) => row.action)).toEqual(['created', 'deleted']);
    await task();
    await sql`DELETE FROM users WHERE id = ${USER}`;
    expect(await sql`SELECT id FROM task_activity`).toHaveLength(0);
  });

  it('rolls back events together with a failed task transaction', async () => {
    const id = await task();
    await expect(
      sql.begin(async (tx) => {
        await tx`UPDATE task_items SET completed_at = now() WHERE id = ${id}`;
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect((await actions(id)).map((row) => row.action)).toEqual(['created']);
  });

  it('keeps history and goals server-only and enforces goal bounds', async () => {
    const rows =
      await sql`SELECT relrowsecurity FROM pg_class WHERE oid IN ('task_activity'::regclass, 'task_completion_goals'::regclass)`;
    expect(rows.every((row) => row.relrowsecurity)).toBe(true);
    const [access] =
      await sql`SELECT has_table_privilege('anon', 'task_activity', 'SELECT') AS anon,
      has_table_privilege('authenticated', 'task_completion_goals', 'UPDATE') AS authenticated`;
    expect(access).toEqual({ anon: false, authenticated: false });
    await expect(
      sql`INSERT INTO task_completion_goals (user_id, daily) VALUES (${USER}, -1)`,
    ).rejects.toThrow(/check constraint/);
  });

  describe('0134 task source document', () => {
    const detail = async (id) => {
      const url = new URL(`https://x/task-items?view=detail&id=${id}`);
      return (await (await getTaskDetail(sql, USER, url)).json()).item;
    };
    const note = async (user, title) =>
      (await sql`INSERT INTO documents (user_id, title) VALUES (${user}, ${title}) RETURNING id`)[0]
        .id;

    it('names the notes a task came from, and no others', async () => {
      const notes = await note(USER, 'Kick-off');
      const fromNotes = await task({ content: 'Send the contract', source_document_id: notes });
      const plain = await task({ content: 'Water the plants' });
      expect((await detail(fromNotes)).sourceDocument).toEqual({ id: notes, title: 'Kick-off' });
      expect((await detail(plain)).sourceDocument).toBeNull();
    });

    it('never shows the title of another account’s document', async () => {
      const theirs = await note(OTHER, 'Private');
      const id = await task({ source_document_id: theirs });
      expect((await detail(id)).sourceDocument).toBeNull();
    });

    it('keeps the task, without the link, when the notes are deleted', async () => {
      const notes = await note(USER, 'Kick-off');
      const id = await task({ source_document_id: notes });
      await sql`DELETE FROM documents WHERE id = ${notes}`;
      const [row] = await sql`SELECT source_document_id FROM task_items WHERE id = ${id}`;
      expect(row.source_document_id).toBeNull();
      expect((await detail(id)).sourceDocument).toBeNull();
    });
  });

  describe('0133 task dependencies', () => {
    const post = (taskId, blockerId, user = USER) =>
      addTaskDependency(sql, user, { taskId, blockerId });
    const link = async (taskId, blockerId) =>
      expect((await post(taskId, blockerId)).status).toBe(201);
    const row = async (id) => {
      const url = new URL(`https://x/task-items?view=detail&id=${id}`);
      return (await (await getTaskDetail(sql, USER, url)).json()).item;
    };
    const history = (id) =>
      sql`SELECT changes FROM task_activity WHERE task_id = ${id} AND action = 'edited' ORDER BY occurred_at, id`.then(
        (rows) => rows.map((entry) => entry.changes),
      );
    const dependencies = async (id) =>
      (
        await getTaskDependencies(sql, USER, new URL(`https://x/task-dependencies?task=${id}`))
      ).json();

    it('blocks a task until what it waits on is done, and again if that is reopened', async () => {
      const lease = await task({ content: 'Sign the lease' });
      const keys = await task({ content: 'Collect the keys' });
      await link(keys, lease);
      expect((await row(keys)).blockedBy).toEqual([{ id: lease, content: 'Sign the lease' }]);
      expect((await row(keys)).isBlocking).toBe(false);
      expect((await row(lease)).isBlocking).toBe(true);
      expect((await row(lease)).blockedBy).toEqual([]);

      await sql`UPDATE task_items SET completed_at = now() WHERE id = ${lease}`;
      expect((await row(keys)).blockedBy).toEqual([]);
      const listed = await dependencies(keys);
      expect(listed.blockedBy).toEqual([
        expect.objectContaining({
          id: lease,
          content: 'Sign the lease',
          completedAt: expect.any(String),
        }),
      ]);
      expect((await dependencies(lease)).blocking).toEqual([expect.objectContaining({ id: keys })]);

      await sql`UPDATE task_items SET completed_at = NULL WHERE id = ${lease}`;
      expect((await row(keys)).blockedBy).toHaveLength(1);
    });

    it('writes the link, its removal and the unblocking into the waiting task’s history', async () => {
      const first = await task({ content: 'First' });
      const second = await task({ content: 'Second' });
      const waiting = await task({ content: 'Waiting' });
      await link(waiting, first);
      await link(waiting, second);
      await sql`UPDATE task_items SET completed_at = now() WHERE id = ${first}`;
      // Still waiting on Second, so not yet unblocked.
      expect(await history(waiting)).toEqual([
        { blocked_by: { before: null, after: 'First' } },
        { blocked_by: { before: null, after: 'Second' } },
      ]);
      await sql`UPDATE task_items SET completed_at = now() WHERE id = ${second}`;
      expect((await history(waiting)).at(-1)).toEqual({
        unblocked_by: { before: null, after: 'Second' },
      });
      expect(
        (await removeTaskDependency(sql, USER, { taskId: waiting, blockerId: first })).status,
      ).toBe(200);
      expect((await history(waiting)).at(-1)).toEqual({
        blocked_by: { before: 'First', after: null },
      });
      // Gone already: still a success, and nothing more is written.
      expect(
        (await removeTaskDependency(sql, USER, { taskId: waiting, blockerId: first })).status,
      ).toBe(200);
      expect(await history(waiting)).toHaveLength(4);
    });

    it('lets a task go when the repeating task it waits on is completed for the day', async () => {
      const weekly = await task({
        content: 'Weekly review',
        recurrence: 'every week',
        due_date: '2026-12-18',
      });
      const waiting = await task({ content: 'Send the summary' });
      await link(waiting, weekly);
      await sql`UPDATE task_items SET due_date = '2026-12-25', last_occurrence_completed_at = now() WHERE id = ${weekly}`;
      expect((await row(waiting)).blockedBy).toEqual([]);
      expect((await dependencies(waiting)).blockedBy).toEqual([]);
      expect((await history(waiting)).at(-1)).toEqual({
        blocked_by: { before: 'Weekly review', after: null },
      });
    });

    it('removes the link with either task, without writing history for a task that is gone', async () => {
      const blocker = await task({ content: 'Blocker' });
      const waiting = await task({ content: 'Waiting' });
      await link(waiting, blocker);
      await sql`DELETE FROM task_items WHERE id = ${blocker}`;
      expect((await row(waiting)).blockedBy).toEqual([]);
      expect((await history(waiting)).at(-1)).toEqual({
        blocked_by: { before: 'A deleted task', after: null },
      });
      const other = await task({ content: 'Other' });
      await link(waiting, other);
      await sql`DELETE FROM task_items WHERE id = ${waiting}`;
      expect(await sql`SELECT 1 FROM task_dependencies`).toHaveLength(0);
      expect(
        await sql`SELECT action FROM task_activity WHERE task_id = ${waiting} ORDER BY occurred_at DESC, id DESC LIMIT 1`,
      ).toEqual([{ action: 'deleted' }]);
      // Deleting the account takes everything with it.
      const again = await task({ content: 'Again' });
      await link(again, other);
      await sql`DELETE FROM users WHERE id = ${USER}`;
      expect(await sql`SELECT 1 FROM task_dependencies`).toHaveLength(0);
    });

    it('refuses links that could never be satisfied', async () => {
      const a = await task({ content: 'A' });
      const b = await task({ content: 'B' });
      const c = await task({ content: 'C' });
      const child = await task({ content: 'Child of A', parent_id: a });
      const grandchild = await task({ content: 'Grandchild of A', parent_id: child });
      const done = await task({ content: 'Done', completed_at: new Date() });
      const divider = await task({ content: '', kind: 'divider' });
      const [theirs] =
        await sql`INSERT INTO task_items ${sql({ user_id: OTHER, content: 'Theirs' })} RETURNING id`;
      const refused = async (taskId, blockerId, status, words) => {
        const response = await post(taskId, blockerId);
        expect(response.status).toBe(status);
        expect((await response.json()).error).toMatch(words);
      };
      await refused(a, a, 400, /itself/);
      await refused(a, child, 400, /parent or sub-task/);
      await refused(child, a, 400, /parent or sub-task/);
      await refused(grandchild, a, 400, /parent or sub-task/);
      await refused(a, done, 400, /already completed/);
      await refused(a, divider, 404, /not found/i);
      await refused(a, theirs.id, 404, /not found/i);
      await refused(theirs.id, a, 404, /not found/i);
      await refused('nope', a, 400, /task ids/);
      // A waits on B waits on C: C cannot wait on A, directly or not.
      await link(a, b);
      await link(b, c);
      await refused(b, a, 409, /waiting on this one/);
      await refused(c, a, 409, /waiting on this one/);
      // Asking twice is not an error and makes one link.
      expect((await post(a, b)).status).toBe(200);
      expect(await sql`SELECT 1 FROM task_dependencies WHERE task_id = ${a}`).toHaveLength(1);
      // A done task can still be given something to wait on... but not be waited on.
      expect((await post(done, a)).status).toBe(201);
    });

    it('caps how many tasks one task can wait on', async () => {
      const waiting = await task({ content: 'Waiting' });
      for (let index = 0; index < 20; index += 1) {
        await link(waiting, await task({ content: `Blocker ${index}` }));
      }
      const response = await post(waiting, await task({ content: 'One too many' }));
      expect(response.status).toBe(400);
      expect((await response.json()).error).toMatch(/at most 20/);
    });

    it('offers open tasks to wait on, matching the words as typed', async () => {
      const waiting = await task({ content: 'Collect the keys' });
      const lease = await task({ content: 'Sign the lease' });
      const linked = await task({ content: 'Lease review' });
      await task({ content: 'Lease archive', completed_at: new Date() });
      await task({ content: '100% done_now' });
      await sql`INSERT INTO task_items ${sql({ user_id: OTHER, content: 'Their lease' })}`;
      await link(waiting, linked);
      const search = async (text) =>
        (
          await (
            await getTaskDependencies(
              sql,
              USER,
              new URL(
                `https://x/task-dependencies?${new URLSearchParams({ task: waiting, search: text })}`,
              ),
            )
          ).json()
        ).tasks.map((found) => found.content);
      expect(await search('LEASE')).toEqual(['Sign the lease']);
      expect(await search('%')).toEqual(['100% done_now']);
      expect(await search('_')).toEqual(['100% done_now']);
      expect(await search('keys')).toEqual([]);
      expect((await search('')).sort()).toEqual(
        ['100% done_now', 'Lease review', 'Sign the lease']
          .sort()
          .filter((name) => name !== 'Lease review'),
      );
      expect(lease).toBeTruthy();
      // Its own parent and sub-tasks could never be linked, and a sub-task of
      // a finished task is not in any list to be found again.
      const parent = await task({ content: 'Move house' });
      await sql`UPDATE task_items SET parent_id = ${parent} WHERE id = ${waiting}`;
      const child = await task({ content: 'Label the house keys', parent_id: waiting });
      await task({ content: 'Buy house key tags', parent_id: child });
      const grandparent = await task({ content: 'New house year' });
      await sql`UPDATE task_items SET parent_id = ${grandparent} WHERE id = ${parent}`;
      const finished = await task({ content: 'Old plan', completed_at: new Date() });
      await task({ content: 'House viewing', parent_id: finished });
      await task({ content: 'House insurance' });
      expect(await search('house')).toEqual(['House insurance']);
    });

    it('finds blocked and blocking tasks with a filter', async () => {
      const lease = await task({ content: 'Sign the lease' });
      const keys = await task({ content: 'Collect the keys' });
      await task({ content: 'Unrelated' });
      await link(keys, lease);
      const matching = (term) =>
        sql`SELECT t.content FROM task_items t WHERE t.user_id = ${USER} AND ${taskQuerySql(sql, /** @type {any} */ (parseTaskFilterQuery(term)).ast, '2026-12-18', [])}`.then(
          (rows) => rows.map((found) => found.content),
        );
      expect(await matching('blocked')).toEqual(['Collect the keys']);
      expect(await matching('blocking')).toEqual(['Sign the lease']);
      expect((await matching('!blocked & !blocking')).sort()).toEqual(['Unrelated']);
      await sql`UPDATE task_items SET completed_at = now() WHERE id = ${lease}`;
      expect(await matching('blocked')).toEqual([]);
      expect(await matching('blocking')).toEqual([]);
    });
  });
});
