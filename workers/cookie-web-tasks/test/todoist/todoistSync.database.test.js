// applySync against the migrated schema: the upserts keyed on the partial
// unique index (user_id, todoist_id), the "leave an unchanged mirror alone"
// WHERE clauses, the vanished-project subtree guard and the delete cascade.
// Each run plans a Todoist snapshot with the real planSync and applies it
// under the owner's task lock, as syncConnection does.
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { insertUser } from '../../../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../../../test/database/index.js';
import { updateTaskItem } from '../../src/tasks/taskItems.js';
import { applySync, loadMirroredProjects, planSync } from '../../src/todoist/todoistSync.js';

const USER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

/** @returns {{projects: any[], sections: any[], tasks: any[], completed: any[]}} */
function snapshot() {
  return {
    projects: [
      { id: 'inbox', name: 'Inbox', inbox_project: true },
      { id: 'p-work', name: 'Work', child_order: 1 },
      { id: 'p-sub', name: 'Clients', parent_id: 'p-work', child_order: 1 },
      { id: 'p-home', name: 'Home', child_order: 2 },
    ],
    sections: [{ id: 's-later', project_id: 'p-work', name: 'Later', section_order: 1 }],
    tasks: [
      { id: 't-inbox', content: 'Inbox task', project_id: 'inbox', child_order: 1 },
      {
        id: 't-report',
        content: 'Write report',
        project_id: 'p-work',
        child_order: 1,
        priority: 4,
        labels: ['Deep Work'],
        due: { date: '2026-12-21' },
      },
      { id: 't-outline', content: 'Outline', project_id: 'p-work', parent_id: 't-report' },
      { id: 't-draft', content: 'Draft', project_id: 'p-work', parent_id: 't-outline' },
      {
        id: 't-someday',
        content: 'Someday',
        project_id: 'p-work',
        section_id: 's-later',
        child_order: 2,
      },
      { id: 't-client', content: 'Call client', project_id: 'p-sub', child_order: 1 },
      { id: 't-garden', content: 'Garden', project_id: 'p-home', child_order: 1 },
    ],
    completed: [],
  };
}

describe.skipIf(!hasTestDatabase())('Todoist applySync on PostgreSQL', () => {
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;
  const connect = () => postgres(db.url, { max: 1, connection: { statement_timeout: 10000 } });
  beforeAll(async () => {
    db = await createMigratedDatabase('todoist sync');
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

  /**
   * @param {ReturnType<typeof snapshot>} snap
   * @param {import('postgres').Sql} [client]
   * @param {{syncProjects?: boolean, syncTasks?: boolean}} [switches]
   */
  function sync(snap, client = sql, switches = {}) {
    return client.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${USER}, 1))`;
      // With projects off, the plan files tasks under the mirrors Cookie
      // holds, and applySync reads them itself.
      const mirrored =
        switches.syncProjects === false
          ? [...(await loadMirroredProjects(/** @type {any} */ (tx), USER)).keys()]
          : [];
      const plan = planSync(snap, {
        timeZone: 'Europe/London',
        ...switches,
        mirroredProjectIds: mirrored,
      });
      return applySync(/** @type {any} */ (tx), USER, plan, switches);
    });
  }

  /** @param {string} todoistId */
  async function mirror(todoistId) {
    const [found] = await sql`
      SELECT t.id, t.kind, t.content, t.position, t.priority, t.labels, t.completed_at,
             to_char(t.due_date, 'YYYY-MM-DD') AS due_date, t.todoist_pending,
             p.name AS project, parent.todoist_id AS parent
      FROM task_items t
      LEFT JOIN task_projects p ON p.id = t.project_id
      LEFT JOIN task_items parent ON parent.id = t.parent_id
      WHERE t.user_id = ${USER} AND t.todoist_id = ${todoistId}`;
    return found;
  }

  async function stamps() {
    return sql`SELECT todoist_id, xmin::text AS version, updated_at FROM task_items
      WHERE todoist_id IS NOT NULL ORDER BY todoist_id`;
  }

  it('mirrors projects, sections and a three-level task tree on the first run', async () => {
    const { summary } = await sync(snapshot());
    expect(summary).toMatchObject({ projects: 3, sections: 1, tasks: 7, completed: 0, removed: 0 });

    const projects = await sql`SELECT p.name, parent.name AS parent FROM task_projects p
      LEFT JOIN task_projects parent ON parent.id = p.parent_id ORDER BY p.name`;
    expect(projects).toEqual([
      { name: 'Clients', parent: 'Work' },
      { name: 'Home', parent: null },
      { name: 'Work', parent: null },
    ]);

    expect(await mirror('t-inbox')).toMatchObject({ project: null, parent: null });
    expect(await mirror('t-report')).toMatchObject({
      project: 'Work',
      priority: 1,
      labels: ['deep_work'],
      due_date: '2026-12-21',
      position: 1,
    });
    expect(await mirror('t-outline')).toMatchObject({ project: 'Work', parent: 't-report' });
    expect(await mirror('t-draft')).toMatchObject({ project: 'Work', parent: 't-outline' });
    expect(await mirror('section:s-later')).toMatchObject({
      kind: 'divider',
      content: 'Later',
      position: 2,
    });
    expect(await mirror('t-someday')).toMatchObject({ project: 'Work', position: 3 });
    expect(await sql`SELECT name FROM task_labels WHERE user_id = ${USER}`).toEqual([
      { name: 'deep_work' },
    ]);
  });

  it('rewrites nothing on a second run of the same snapshot', async () => {
    await sync(snapshot());
    const before = await stamps();
    const projectsBefore = await sql`SELECT id, todoist_id FROM task_projects ORDER BY todoist_id`;
    const [{ count: activityBefore }] = await sql`SELECT count(*)::int FROM task_activity`;

    const { summary } = await sync(snapshot());
    expect(summary).toMatchObject({ tasks: 7, removed: 0, completed: 0, skipped: 0 });
    expect(await stamps()).toEqual(before);
    expect(await sql`SELECT id, todoist_id FROM task_projects ORDER BY todoist_id`).toEqual(
      projectsBefore,
    );
    const [{ count: activityAfter }] = await sql`SELECT count(*)::int FROM task_activity`;
    expect(activityAfter).toBe(activityBefore);
  });

  it('updates changed fields in place, keeping each mirror its Cookie id', async () => {
    await sync(snapshot());
    const report = await mirror('t-report');
    const next = snapshot();
    const task = next.tasks.find((row) => row.id === 't-report');
    Object.assign(task, { content: 'Write the report', priority: 1, labels: [], due: null });
    // The sub-task climbs to top level when its parent goes elsewhere.
    next.tasks.find((row) => row.id === 't-draft').parent_id = undefined;

    await sync(next);
    expect(await mirror('t-report')).toMatchObject({
      id: report.id,
      content: 'Write the report',
      priority: 4,
      labels: [],
      due_date: null,
    });
    expect(await mirror('t-draft')).toMatchObject({ parent: null, project: 'Work' });
  });

  it('moves a mirrored tree to another project when Todoist moves it', async () => {
    await sync(snapshot());
    const next = snapshot();
    for (const row of next.tasks) if (row.project_id === 'p-work') row.project_id = 'p-home';
    await sync(next);
    for (const id of ['t-report', 't-outline', 't-draft']) {
      expect((await mirror(id)).project).toBe('Home');
    }
  });

  // A sub-task always lives in its parent's project (migration 0065), so a
  // sub-task written in Cookie under a mirrored task, and its own sub-tasks,
  // move with the parent when Todoist moves it.
  it('moves Cookie-authored sub-tasks, at any depth, with their mirrored parent', async () => {
    await sync(snapshot());
    const parent = await mirror('t-report');
    const [work] = await sql`SELECT id FROM task_projects WHERE todoist_id = 'p-work'`;
    const [child] = await sql`INSERT INTO task_items (user_id, project_id, parent_id, content)
      VALUES (${USER}, ${work.id}, ${parent.id}, 'Cookie child') RETURNING id`;
    await sql`INSERT INTO task_items (user_id, project_id, parent_id, content)
      VALUES (${USER}, ${work.id}, ${child.id}, 'Cookie grandchild')`;
    // Under a mirrored sub-task too.
    const outline = await mirror('t-outline');
    await sql`INSERT INTO task_items (user_id, project_id, parent_id, content)
      VALUES (${USER}, ${work.id}, ${outline.id}, 'Under outline')`;
    const bystander = await sql`INSERT INTO task_items (user_id, project_id, content)
      VALUES (${USER}, ${work.id}, 'Cookie top-level in Work') RETURNING id`;

    const next = snapshot();
    for (const row of next.tasks) if (row.project_id === 'p-work') row.project_id = 'p-home';
    await sync(next);

    const rows = await sql`SELECT t.content, p.todoist_id AS project FROM task_items t
      JOIN task_projects p ON p.id = t.project_id
      WHERE t.todoist_id IS NULL ORDER BY t.content`;
    expect(rows).toEqual([
      { content: 'Cookie child', project: 'p-home' },
      { content: 'Cookie grandchild', project: 'p-home' },
      { content: 'Cookie top-level in Work', project: 'p-work' },
      { content: 'Under outline', project: 'p-home' },
    ]);
    expect(bystander).toHaveLength(1);

    // Nothing moves on a run where nothing changed.
    const before = await sql`SELECT id, xmin::text AS version FROM task_items ORDER BY id`;
    await sync(next);
    expect(await sql`SELECT id, xmin::text AS version FROM task_items ORDER BY id`).toEqual(before);
  });

  it('completes a vanished mirror Todoist lists as completed and deletes the rest', async () => {
    await sync(snapshot());
    const next = snapshot();
    next.tasks = next.tasks.filter((row) => !['t-garden', 't-report'].includes(row.id));
    // t-outline and t-draft stay open in Todoist, now top-level.
    for (const row of next.tasks) if (row.parent_id === 't-report') row.parent_id = undefined;
    next.completed = [{ id: 't-garden', completed_at: '2026-12-19T10:00:00Z' }];

    const { summary } = await sync(next);
    expect(summary).toMatchObject({ completed: 1, removed: 1 });
    expect((await mirror('t-garden')).completed_at).toEqual(new Date('2026-12-19T10:00:00Z'));
    expect(await mirror('t-report')).toBeUndefined();
    expect(await mirror('t-outline')).toMatchObject({ parent: null, project: 'Work' });
    expect(await mirror('t-draft')).toMatchObject({ parent: 't-outline' });
  });

  it('promotes a Cookie-authored sub-task of a deleted mirror instead of cascading it', async () => {
    await sync(snapshot());
    const parent = await mirror('t-garden');
    const [home] = await sql`SELECT id FROM task_projects WHERE todoist_id = 'p-home'`;
    await sql`INSERT INTO task_items (user_id, project_id, parent_id, content)
      VALUES (${USER}, ${home.id}, ${parent.id}, 'Cookie child')`;
    const next = snapshot();
    next.tasks = next.tasks.filter((row) => row.id !== 't-garden');

    const { deletedRootIds } = await sync(next);
    expect(deletedRootIds).toEqual([parent.id]);
    const [child] = await sql`SELECT parent_id, project_id FROM task_items
      WHERE content = 'Cookie child'`;
    expect(child).toEqual({ parent_id: null, project_id: home.id });
  });

  it('never touches Cookie-authored tasks or another owner mirrors', async () => {
    await sql`INSERT INTO task_items (user_id, content) VALUES (${USER}, 'Mine')`;
    await sql`INSERT INTO task_items (user_id, content, todoist_id)
      VALUES (${OTHER}, 'Theirs', 't-report')`;
    await sync(snapshot());
    await sync({ projects: [], sections: [], tasks: [], completed: [] });

    expect(await sql`SELECT content FROM task_items WHERE user_id = ${USER}`).toEqual([
      { content: 'Mine' },
    ]);
    expect(await sql`SELECT content FROM task_items WHERE user_id = ${OTHER}`).toEqual([
      { content: 'Theirs' },
    ]);
  });

  it('deletes a vanished project of mirrors but unlinks one holding a Cookie task', async () => {
    await sync(snapshot());
    const [home] = await sql`SELECT id FROM task_projects WHERE todoist_id = 'p-home'`;
    await sql`INSERT INTO task_items (user_id, project_id, content)
      VALUES (${USER}, ${home.id}, 'Cookie task in Home')`;
    const next = snapshot();
    next.projects = next.projects.filter((row) => !['p-home', 'p-work', 'p-sub'].includes(row.id));
    next.sections = [];
    next.tasks = next.tasks.filter((row) => row.project_id === 'inbox');

    const { summary } = await sync(next);
    // Work (and Clients beneath it) held only mirrors; Home is kept as an
    // ordinary project for the task written in Cookie.
    expect(summary.skipped).toBe(1);
    const projects = await sql`SELECT name, todoist_id FROM task_projects ORDER BY name`;
    expect(projects).toEqual([{ name: 'Home', todoist_id: null }]);
    expect(await sql`SELECT content FROM task_items WHERE project_id = ${home.id}`).toEqual([
      { content: 'Cookie task in Home' },
    ]);
  });

  it('keeps a whole vanished branch when a Cookie task lives in a mirrored sub-project', async () => {
    await sync(snapshot());
    const [clients] = await sql`SELECT id FROM task_projects WHERE todoist_id = 'p-sub'`;
    await sql`INSERT INTO task_items (user_id, project_id, content)
      VALUES (${USER}, ${clients.id}, 'Cookie task in Clients')`;
    const next = snapshot();
    next.projects = next.projects.filter((row) => !['p-work', 'p-sub'].includes(row.id));
    next.sections = [];
    next.tasks = next.tasks.filter((row) => !['p-work', 'p-sub'].includes(row.project_id));

    await sync(next);
    const projects = await sql`SELECT name, todoist_id FROM task_projects ORDER BY name`;
    expect(projects).toEqual([
      { name: 'Clients', todoist_id: null },
      { name: 'Home', todoist_id: 'p-home' },
      { name: 'Work', todoist_id: null },
    ]);
  });

  it('reopens a mirror completed in Cookie that Todoist still lists as open', async () => {
    await sync(snapshot());
    await sql`UPDATE task_items SET completed_at = now() WHERE todoist_id = 't-garden'`;
    await sync(snapshot());
    expect((await mirror('t-garden')).completed_at).toBeNull();
  });

  it('keeps a completion Todoist has not been told about, with its date', async () => {
    await sync(snapshot());
    const report = await mirror('t-report');
    // Completing a mirror in Cookie records the push it owes Todoist.
    const response = await updateTaskItem(sql, USER, { id: report.id, completed: true }, {});
    expect(response.status).toBe(200);
    await sql`UPDATE task_items SET due_date = '2026-12-28' WHERE id = ${report.id}`;
    expect((await mirror('t-report')).todoist_pending).toBe('close');

    // Todoist still lists it open (with its old date), and then not at all.
    await sync(snapshot());
    expect(await mirror('t-report')).toMatchObject({ due_date: '2026-12-28' });
    expect((await mirror('t-report')).completed_at).not.toBeNull();
    const gone = snapshot();
    gone.tasks = gone.tasks.filter((row) => row.id !== 't-report');
    for (const row of gone.tasks) if (row.parent_id === 't-report') row.parent_id = undefined;
    await sync(gone);
    expect(await mirror('t-report')).toBeDefined();
  });

  it('keeps a sub-task under its parent when only the sub-task changed', async () => {
    await sync(snapshot());
    const report = await mirror('t-report');
    const next = snapshot();
    next.tasks.find((row) => row.id === 't-outline').content = 'Outline v2';
    await sync(next);
    expect(await mirror('t-outline')).toMatchObject({ content: 'Outline v2', parent: 't-report' });
    expect((await mirror('t-report')).id).toBe(report.id);
    // The parent's search document carries sub-task titles: it is re-indexed.
    const [parent] = await sql`SELECT search_indexed_at FROM task_items WHERE id = ${report.id}`;
    expect(parent.search_indexed_at).toBeNull();
  });

  it('with projects off, files tasks under the mirrors it has and writes no project', async () => {
    await sync(snapshot());
    // Home goes from Cookie; Todoist still has it and a new project too.
    await sql`DELETE FROM task_projects WHERE todoist_id = 'p-home'`;
    const next = snapshot();
    next.projects.push({ id: 'p-new', name: 'New', child_order: 3 });
    next.tasks.push({ id: 't-new', content: 'In new', project_id: 'p-new', child_order: 1 });
    const projectsBefore = await sql`SELECT id, name, todoist_id FROM task_projects ORDER BY name`;

    await sync(next, sql, { syncProjects: false });
    expect(await sql`SELECT id, name, todoist_id FROM task_projects ORDER BY name`).toEqual(
      projectsBefore,
    );
    expect((await mirror('t-report')).project).toBe('Work');
    // Tasks of projects Cookie holds no mirror of land in the Inbox.
    expect((await mirror('t-garden')).project).toBeNull();
    expect((await mirror('t-new')).project).toBeNull();
  });

  it('with tasks off, touches no task row and unlinks a vanished project holding mirrors', async () => {
    await sync(snapshot());
    const before = await stamps();
    const next = snapshot();
    next.projects = next.projects.filter((row) => row.id !== 'p-home');
    next.tasks = [];

    const { summary } = await sync(next, sql, { syncTasks: false });
    expect(summary).toMatchObject({ tasks: 0, removed: 0, skipped: 1 });
    expect(await stamps()).toEqual(before);
    const [home] = await sql`SELECT todoist_id FROM task_projects WHERE name = 'Home'`;
    expect(home.todoist_id).toBeNull();
  });

  it('keeps a mirror reopened in Cookie open while Todoist still lists it completed', async () => {
    await sync(snapshot());
    const garden = await mirror('t-garden');
    // Completed in Todoist; reopened in Cookie, the reopen not yet sent.
    await sql`UPDATE task_items SET completed_at = NULL, todoist_pending = 'reopen'
      WHERE id = ${garden.id}`;
    const next = snapshot();
    next.tasks = next.tasks.filter((row) => row.id !== 't-garden');
    next.completed = [{ id: 't-garden', completed_at: '2026-12-19T10:00:00Z' }];

    const { summary } = await sync(next);
    expect(summary).toMatchObject({ completed: 0, removed: 0 });
    expect(await mirror('t-garden')).toMatchObject({
      id: garden.id,
      completed_at: null,
      todoist_pending: 'reopen',
    });
  });

  it('deletes the divider of a vanished section and leaves its tasks unsectioned', async () => {
    await sync(snapshot());
    const divider = await mirror('section:s-later');
    const someday = await mirror('t-someday');
    const next = snapshot();
    next.sections = [];
    for (const row of next.tasks) if (row.section_id === 's-later') row.section_id = undefined;

    const { summary, deletedRootIds } = await sync(next);
    expect(summary).toMatchObject({ sections: 0, removed: 1 });
    // A divider is not a search document: nothing to drop from the index.
    expect(deletedRootIds).toEqual([]);
    expect(await mirror('section:s-later')).toBeUndefined();
    expect(await sql`SELECT id FROM task_items WHERE id = ${divider.id}`).toHaveLength(0);
    expect(await mirror('t-someday')).toMatchObject({
      id: someday.id,
      project: 'Work',
      position: 2,
    });
  });

  it('holds one row per Todoist id when two runs of the same snapshot race', async () => {
    const other = connect();
    try {
      await Promise.all([sync(snapshot()), sync(snapshot(), other)]);
    } finally {
      await other.end();
    }
    const [{ count }] = await sql`SELECT count(*)::int FROM task_items WHERE user_id = ${USER}`;
    expect(count).toBe(8);
    const [{ projects }] =
      await sql`SELECT count(*)::int AS projects FROM task_projects WHERE user_id = ${USER}`;
    expect(projects).toBe(3);
  });

  it('refuses a second row with the same Todoist id for one owner', async () => {
    await sync(snapshot());
    await expect(
      sql`INSERT INTO task_items (user_id, content, todoist_id) VALUES (${USER}, 'Dup', 't-report')`,
    ).rejects.toMatchObject({ code: '23505' });
  });
});
