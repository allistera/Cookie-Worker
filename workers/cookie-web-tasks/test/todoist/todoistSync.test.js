import { describe, expect, it, vi } from 'vitest';
import { TodoistApiError, TodoistAuthError } from '../../src/todoist/todoistApi.js';
import {
  COMPLETED_LOOKBACK_MS,
  SECTION_PREFIX,
  describeSyncFailure,
  indexSyncedTasks,
  mapDue,
  mapLabels,
  mapPriority,
  planSync,
  syncConnection,
} from '../../src/todoist/todoistSync.js';
import { createMockSql } from '../helpers.js';

const USER_ID = '11111111-1111-1111-1111-111111111111';
const ZONE = 'Europe/London';

/** @param {unknown} body */
function jsonResponse(body) {
  return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
}

describe('mapPriority', () => {
  it("inverts Todoist's scale so 4 (urgent) becomes Cookie's 1", () => {
    expect(mapPriority(4)).toBe(1);
    expect(mapPriority(3)).toBe(2);
    expect(mapPriority(1)).toBe(4);
    expect(mapPriority(undefined)).toBe(4);
    expect(mapPriority(99)).toBe(1);
  });
});

describe('mapLabels', () => {
  it('normalises names the way Cookie writes them and drops what it cannot hold', () => {
    expect(mapLabels(['Home', '@Work', 'two words', 'bad#name', 'Home', 42, ''])).toEqual([
      'home',
      'work',
      'two_words',
      'badname',
    ]);
    expect(mapLabels(undefined)).toEqual([]);
    expect(mapLabels(Array.from({ length: 30 }, (_, i) => `l${i}`))).toHaveLength(20);
  });
});

describe('mapDue', () => {
  it('maps a date-only due date', () => {
    expect(mapDue({ date: '2026-10-20', string: 'Oct 20', is_recurring: false }, ZONE)).toEqual({
      dueDate: '2026-10-20',
      dueTime: null,
      timeZone: null,
      recurrence: null,
    });
  });

  it('keeps a floating time in the task zone, falling back to the account zone', () => {
    expect(mapDue({ date: '2026-10-20T14:30:00', timezone: 'Europe/Paris' }, ZONE)).toEqual({
      dueDate: '2026-10-20',
      dueTime: '14:30',
      timeZone: 'Europe/Paris',
      recurrence: null,
    });
    expect(mapDue({ date: '2026-10-20T09:05:00' }, ZONE)).toMatchObject({
      dueTime: '09:05',
      timeZone: ZONE,
    });
  });

  it('shows an instant on the day and time of the task zone', () => {
    // 23:30 UTC on the 20th is 01:30 on the 21st in Paris (CEST, UTC+2).
    expect(mapDue({ date: '2026-07-20T23:30:00Z', timezone: 'Europe/Paris' }, ZONE)).toMatchObject({
      dueDate: '2026-07-21',
      dueTime: '01:30',
      timeZone: 'Europe/Paris',
    });
    expect(mapDue({ datetime: '2026-07-20T23:30:00Z' }, 'America/New_York')).toMatchObject({
      dueDate: '2026-07-20',
      dueTime: '19:30',
      timeZone: 'America/New_York',
    });
  });

  it('keeps a repeat rule Cookie can phrase and drops one it cannot', () => {
    expect(
      mapDue({ date: '2026-10-20', string: 'every Monday', is_recurring: true }, ZONE),
    ).toMatchObject({ recurrence: 'every monday' });
    expect(
      mapDue({ date: '2026-10-20', string: 'every 3 days', is_recurring: true }, ZONE),
    ).toMatchObject({ recurrence: 'every 3 days' });
    expect(
      mapDue({ date: '2026-10-20', string: 'every workday at 9am', is_recurring: true }, ZONE),
    ).toMatchObject({ recurrence: null });
    // Not recurring: the wording is ignored even if it would parse.
    expect(
      mapDue({ date: '2026-10-20', string: 'every Monday', is_recurring: false }, ZONE),
    ).toMatchObject({ recurrence: null });
  });

  it('treats an unusable value as no due date', () => {
    expect(mapDue(null, ZONE).dueDate).toBeNull();
    expect(mapDue({ date: '2026-02-31' }, ZONE).dueDate).toBeNull();
    expect(mapDue({ date: 'soon' }, ZONE).dueDate).toBeNull();
  });
});

const SNAPSHOT = {
  projects: [
    { id: 'inbox', name: 'Inbox', inbox_project: true, child_order: 0 },
    { id: 'work', name: 'Work', parent_id: null, child_order: 2, description: 'Day job' },
    { id: 'reports', name: 'Reports', parent_id: 'work', child_order: 1 },
    { id: 'old', name: 'Old', parent_id: null, is_archived: true },
    { id: 'gone', name: 'Gone', parent_id: null, is_deleted: true },
  ],
  sections: [
    { id: 's2', name: 'Later', project_id: 'work', section_order: 2 },
    { id: 's1', name: 'Next up', project_id: 'work', section_order: 1 },
    { id: 's3', name: 'Archived', project_id: 'work', is_archived: true },
    { id: 's4', name: 'Elsewhere', project_id: 'unknown' },
    { id: 's5', name: 'Inbox section', project_id: 'inbox', section_order: 1 },
  ],
  tasks: [
    {
      id: 't1',
      content: 'Write the report',
      description: '',
      project_id: 'work',
      section_id: 's1',
      parent_id: null,
      labels: ['Work', 'Urgent'],
      priority: 4,
      child_order: 2,
      due: { date: '2026-10-20', string: 'Oct 20', is_recurring: false },
    },
    {
      id: 't1a',
      content: 'Gather numbers',
      project_id: 'work',
      section_id: 's1',
      parent_id: 't1',
      priority: 1,
      child_order: 1,
    },
    {
      id: 't2',
      content: 'Loose end',
      project_id: 'work',
      section_id: null,
      parent_id: null,
      priority: 2,
      child_order: 5,
    },
    {
      id: 't3',
      content: 'Buy milk',
      project_id: 'inbox',
      parent_id: null,
      priority: 1,
      child_order: 1,
    },
    { id: 't4', content: 'Orphan', project_id: 'unknown', parent_id: null, priority: 1 },
    { id: 't5', content: 'Done already', project_id: 'work', parent_id: null, checked: true },
    {
      id: 't6',
      content: 'Child of the void',
      project_id: 'work',
      parent_id: 'missing',
      priority: 1,
      child_order: 9,
    },
  ],
  completed: [
    { id: 'c1', completed_at: '2026-10-14T09:00:00Z' },
    { id: 'c2', completed_at: 'not a date' },
  ],
};

describe('planSync', () => {
  const plan = planSync(SNAPSHOT, { timeZone: ZONE });

  it('keeps live projects parents-first and leaves the Inbox, archived and deleted out', () => {
    expect(plan.projects.map((project) => project.todoistId)).toEqual(['work', 'reports']);
    expect(plan.projects[0]).toMatchObject({
      name: 'Work',
      parentTodoistId: null,
      description: 'Day job',
      depth: 0,
    });
    expect(plan.projects[1]).toMatchObject({ parentTodoistId: 'work', depth: 1 });
  });

  it('turns sections into dividers in Todoist order, in the Inbox too', () => {
    expect(plan.sections).toEqual([
      // Inbox: no unsectioned roots there... t3 is unsectioned, so the
      // divider follows it.
      {
        todoistId: `${SECTION_PREFIX}s5`,
        content: 'Inbox section',
        projectTodoistId: null,
        position: 2,
      },
      {
        todoistId: `${SECTION_PREFIX}s1`,
        content: 'Next up',
        projectTodoistId: 'work',
        position: 3,
      },
      { todoistId: `${SECTION_PREFIX}s2`, content: 'Later', projectTodoistId: 'work', position: 5 },
    ]);
  });

  it('orders a project as unsectioned tasks, then each section and its tasks', () => {
    const byId = new Map(plan.tasks.map((task) => [task.todoistId, task]));
    expect(byId.get('t2')).toMatchObject({ projectTodoistId: 'work', position: 1 });
    // 'Child of the void' has an unknown parent, so it is a top-level task.
    expect(byId.get('t6')).toMatchObject({ parentTodoistId: null, position: 2, depth: 0 });
    expect(byId.get('t1')).toMatchObject({ position: 4, depth: 0 });
    expect(byId.get('t3')).toMatchObject({ projectTodoistId: null, position: 1 });
  });

  it('sends a task in a project it does not know to the Inbox, after the Inbox rows', () => {
    const orphan = plan.tasks.find((task) => task.todoistId === 't4');
    // The Inbox holds t3 (1) and its section divider (2); the orphan follows.
    expect(orphan).toMatchObject({ projectTodoistId: null, position: 3, depth: 0 });
    // Its section lives in the unknown project, so no divider comes with it.
    expect(plan.sections.map((section) => section.todoistId)).not.toContain(`${SECTION_PREFIX}s4`);
  });

  it('maps task fields and places a sub-task among its siblings', () => {
    const report = plan.tasks.find((task) => task.todoistId === 't1');
    expect(report).toMatchObject({
      content: 'Write the report',
      description: null,
      labels: ['work', 'urgent'],
      priority: 1,
      dueDate: '2026-10-20',
      dueTime: null,
      timeZone: null,
      recurrence: null,
    });
    const child = plan.tasks.find((task) => task.todoistId === 't1a');
    expect(child).toMatchObject({ parentTodoistId: 't1', position: 1, depth: 1, priority: 4 });
    expect(plan.tasks.at(-1)?.todoistId).toBe('t1a');
    expect(plan.labels).toEqual(['urgent', 'work']);
  });

  it('leaves completed tasks out', () => {
    expect(plan.tasks.map((task) => task.todoistId)).not.toContain('t5');
  });

  it('plans projects only when tasks are switched off', () => {
    const projectsOnly = planSync(SNAPSHOT, { timeZone: ZONE, syncTasks: false });
    expect(projectsOnly.projects.map((project) => project.todoistId)).toEqual(['work', 'reports']);
    expect(projectsOnly).toMatchObject({ sections: [], tasks: [], labels: [] });
    expect(projectsOnly.completed.size).toBe(0);
  });

  it('files tasks under the mirrors Cookie already holds when projects are switched off', () => {
    // Cookie holds a mirror of Work but not of Reports or the unknown
    // project; a task in either of those goes to the Inbox.
    const snapshot = {
      ...SNAPSHOT,
      tasks: [
        ...SNAPSHOT.tasks,
        { id: 't7', content: 'In reports', project_id: 'reports', parent_id: null, child_order: 1 },
      ],
    };
    const tasksOnly = planSync(snapshot, {
      timeZone: ZONE,
      syncProjects: false,
      mirroredProjectIds: ['work', 'inbox'],
    });
    expect(tasksOnly.projects).toEqual([]);
    const byId = new Map(tasksOnly.tasks.map((task) => [task.todoistId, task]));
    expect(byId.get('t1')).toMatchObject({ projectTodoistId: 'work', position: 4 });
    expect(byId.get('t3')).toMatchObject({ projectTodoistId: null, position: 1 });
    // Redirected tasks come after the Inbox's own rows, grouped by origin.
    expect(byId.get('t7')).toMatchObject({ projectTodoistId: null, position: 3 });
    expect(byId.get('t4')).toMatchObject({ projectTodoistId: null, position: 4 });
    expect(tasksOnly.sections.map((section) => section.projectTodoistId)).toEqual([
      null,
      'work',
      'work',
    ]);
  });

  it('keeps only completions with a readable timestamp', () => {
    expect([...plan.completed]).toEqual([['c1', '2026-10-14T09:00:00.000Z']]);
  });
});

describe('indexSyncedTasks', () => {
  const env = { MEILISEARCH_URL: 'https://meili.example', MEILISEARCH_API_KEY: 'k' };

  it('drops deleted roots, pushes unindexed mirrors in chunks and stamps them', async () => {
    const rows = Array.from({ length: 60 }, (_, i) => ({
      id: `id-${i}`,
      content: `t${i}`,
      row_version: `${100 + i}`,
      child_versions: '',
    }));
    const sql = createMockSql([rows, [], []]);
    const addDocuments = vi.fn(async () => ({}));
    const deleteDocuments = vi.fn(async () => ({}));

    await indexSyncedTasks(sql, env, USER_ID, ['gone-1'], { addDocuments, deleteDocuments });

    expect(deleteDocuments).toHaveBeenCalledWith(env, expect.anything(), ['gone-1']);
    expect(addDocuments).toHaveBeenCalledTimes(2);
    expect(/** @type {any[]} */ (addDocuments.mock.calls[0])[2]).toHaveLength(50);
    expect(sql.calls[1].text).toContain('SET search_indexed_at = now()');
    // Stamped only where the row (and its sub-task set) is still as read.
    expect(sql.calls[1].text).toContain('t.xmin::text = pushed.row_version');
    expect(sql.calls[1].values[0]).toHaveLength(50);
    expect(sql.calls[1].values[1]).toEqual(rows.slice(0, 50).map((row) => row.row_version));
    expect(sql.calls[2].values[0]).toHaveLength(10);
  });

  it('never throws and does nothing without Meilisearch', async () => {
    const sql = createMockSql();
    await indexSyncedTasks(sql, {}, USER_ID, ['x']);
    expect(sql.calls).toHaveLength(0);

    const failing = createMockSql([[{ id: 'a' }]]);
    const addDocuments = vi.fn(async () => {
      throw new Error('meili down');
    });
    await expect(
      indexSyncedTasks(failing, env, USER_ID, [], { addDocuments }),
    ).resolves.toBeUndefined();
  });
});

describe('syncConnection', () => {
  const connection = { userId: USER_ID, token: 'tok', timeZone: ZONE, tasksSyncedAt: null };

  it('records a failed run with a safe message and rethrows', async () => {
    const sql = createMockSql([[]]);
    const fetchImpl = vi.fn().mockResolvedValue(new Response('{}', { status: 401 }));
    await expect(
      syncConnection(sql, /** @type {any} */ ({}), connection, {
        fetchImpl: /** @type {any} */ (fetchImpl),
      }),
    ).rejects.toBeInstanceOf(TodoistAuthError);
    // Nothing was pending, so the run got as far as reading Todoist.
    expect(sql.calls[0].text).toContain('todoist_pending IS NOT NULL');
    expect(sql.calls[1].text).toContain('UPDATE todoist_connections');
    expect(sql.calls[1].values).toContain('failed');
    expect(sql.calls[1].values).toContain('Todoist rejected the saved token. Enter a new one.');
  });

  it('sends the completions Cookie owes Todoist before it reads Todoist', async () => {
    /** @type {string[]} */
    const requests = [];
    const fetchImpl = vi.fn(async (/** @type {any} */ url, /** @type {any} */ init) => {
      const path = new URL(String(url)).pathname;
      requests.push(`${init.method} ${path}`);
      if (init.method === 'POST') return new Response(null, { status: 204 });
      if (path.endsWith('/by_completion_date'))
        return jsonResponse({ items: [], next_cursor: null });
      return jsonResponse({ results: [], next_cursor: null });
    });
    const sql = createMockSql([
      [
        { id: 'done-row', todoistId: 'td-done', action: 'close' },
        { id: 'undone-row', todoistId: 'td-undone', action: 'reopen' },
      ],
    ]);

    const summary = await syncConnection(sql, /** @type {any} */ ({}), connection, {
      fetchImpl: /** @type {any} */ (fetchImpl),
    });

    expect(requests.slice(0, 3)).toEqual([
      'POST /api/v1/tasks/td-done/close',
      'POST /api/v1/tasks/td-undone/reopen',
      'GET /api/v1/projects',
    ]);
    expect(sql.calls[1].text).toContain('SET todoist_pending = NULL');
    expect(sql.calls[1].values).toEqual([USER_ID, 'done-row', 'close']);
    expect(summary.pushed).toBe(2);
    // The count reaches Settings with the rest of the run's summary.
    const record = sql.calls.find((call) => call.text.includes('UPDATE todoist_connections'));
    expect(record.values).toContainEqual({ __json: expect.objectContaining({ pushed: 2 }) });
  });

  it('fails the run, applying nothing, when a completion cannot be sent', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 503 }));
    const sql = createMockSql([[{ id: 'done-row', todoistId: 'td-done', action: 'close' }]]);

    await expect(
      syncConnection(sql, /** @type {any} */ ({}), connection, {
        fetchImpl: /** @type {any} */ (fetchImpl),
      }),
    ).rejects.toBeInstanceOf(TodoistApiError);

    // One request: the close. Todoist was never read, so nothing was written
    // over the completion it did not receive.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    // Only the push's own transaction ran; the apply never started.
    expect(sql.begin).toHaveBeenCalledTimes(1);
    expect(sql.calls.at(-1).values).toContain('Todoist responded 503.');
  });

  it('applies under the owner lock, records the summary and defers indexing on the request queue', async () => {
    const fetchImpl = vi.fn(async (/** @type {any} */ url) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith('/by_completion_date'))
        return jsonResponse({ items: [], next_cursor: null });
      if (path.endsWith('/tasks')) {
        return jsonResponse({
          results: [{ id: 't', content: 'Hi', project_id: 'p', priority: 1, child_order: 1 }],
          next_cursor: null,
        });
      }
      if (path.endsWith('/projects')) {
        return jsonResponse({
          results: [{ id: 'p', name: 'P', child_order: 1 }],
          next_cursor: null,
        });
      }
      return jsonResponse({ results: [], next_cursor: null });
    });
    const sql = createMockSql([
      [], // completions waiting to be sent to Todoist
      [], // attachment keys, read before the run writes
      [{ id: 'p-row', todoistId: 'p' }],
      [],
      [],
      [],
      [{ id: 't-row', todoistId: 't', parentId: null }],
      [],
      [],
      [], // recordSyncResult
    ]);
    const deferSearchSync = vi.fn();
    const now = new Date('2026-10-15T09:00:00Z');

    const summary = await syncConnection(
      sql,
      /** @type {any} */ ({ deferSearchSync }),
      { ...connection, tasksSyncedAt: new Date('2026-10-14T08:00:00Z') },
      { fetchImpl: /** @type {any} */ (fetchImpl), now: () => now },
    );

    expect(summary).toEqual({
      projects: 1,
      sections: 0,
      tasks: 1,
      completed: 0,
      removed: 0,
      skipped: 0,
      pushed: 0,
    });
    // The push's transaction, then the apply's.
    expect(sql.begin).toHaveBeenCalledTimes(2);
    // With projects on, the mirrored-project read is not needed.
    expect(sql.calls.some((call) => call.text.includes('AS "todoistId" FROM task_projects'))).toBe(
      false,
    );
    // The push lock (key 2), then the owner's task lock (key 1).
    expect(sql.controlCalls.map((call) => call.text)).toEqual([
      expect.stringContaining('pg_advisory_xact_lock'),
      expect.stringContaining('pg_advisory_xact_lock'),
    ]);
    const record = sql.calls.at(-1);
    expect(record.text).toContain('UPDATE todoist_connections');
    expect(record.values).toContain('ok');
    expect(record.values).toContainEqual(now);
    // Both the last-success stamp and the completion cursor move.
    expect(record.values.slice(0, 4)).toEqual([true, now, true, now]);
    expect(deferSearchSync).toHaveBeenCalledWith(expect.any(Function), `todoist:${USER_ID}`);

    // The completed window reaches back an hour before the last run.
    const completedUrl = new URL(
      String(fetchImpl.mock.calls.find(([url]) => String(url).includes('by_completion_date'))?.[0]),
    );
    expect(completedUrl.searchParams.get('since')).toBe('2026-10-14T07:00:00.000Z');
  });

  it('keeps the completed window inside the three months Todoist allows after a long pause', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ results: [], items: [], next_cursor: null }),
    );
    const now = new Date('2026-10-15T09:00:00Z');

    await syncConnection(
      createMockSql([]),
      /** @type {any} */ ({}),
      { ...connection, tasksSyncedAt: new Date('2026-03-01T08:00:00Z') },
      { fetchImpl: /** @type {any} */ (fetchImpl), now: () => now },
    ).catch(() => undefined);

    const completedUrl = new URL(
      String(
        /** @type {any[][]} */ (fetchImpl.mock.calls).find(([url]) =>
          String(url).includes('by_completion_date'),
        )?.[0],
      ),
    );
    const until = completedUrl.searchParams.get('until');
    expect(until).toBe('2026-10-15T10:00:00.000Z');
    // 89 days before the end, not the March cursor.
    expect(completedUrl.searchParams.get('since')).toBe('2026-07-18T10:00:00.000Z');
  });

  it('reads the mirrored projects under the lock when projects are switched off', async () => {
    const fetchImpl = vi.fn(async (/** @type {any} */ url) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith('/by_completion_date'))
        return jsonResponse({ items: [], next_cursor: null });
      if (path.endsWith('/tasks')) {
        return jsonResponse({
          results: [
            { id: 't', content: 'Kept', project_id: 'p', priority: 1, child_order: 1 },
            { id: 'u', content: 'Homeless', project_id: 'q', priority: 1, child_order: 1 },
          ],
          next_cursor: null,
        });
      }
      if (path.endsWith('/projects')) {
        return jsonResponse({
          results: [
            { id: 'p', name: 'P', child_order: 1 },
            { id: 'q', name: 'Q', child_order: 2 },
          ],
          next_cursor: null,
        });
      }
      return jsonResponse({ results: [], next_cursor: null });
    });
    const sql = createMockSql([
      [], // completions waiting to be sent to Todoist
      [{ id: 'p-row', todoistId: 'p' }], // mirrored projects
      [], // attachment keys
      [], // existing mirrors
      [
        { id: 't-row', todoistId: 't', parentId: null },
        { id: 'u-row', todoistId: 'u', parentId: null },
      ],
      [], // recordSyncResult
    ]);

    const summary = await syncConnection(
      sql,
      /** @type {any} */ ({ deferSearchSync: vi.fn() }),
      { ...connection, syncProjects: false },
      { fetchImpl: /** @type {any} */ (fetchImpl) },
    );

    expect(summary).toMatchObject({ projects: 0, tasks: 2, removed: 0 });
    expect(sql.calls[1].text).toContain('FROM task_projects');
    const rows = sql.calls[4].values[1].__json;
    expect(rows.find((/** @type {any} */ row) => row.todoist_id === 't').project_id).toBe('p-row');
    expect(rows.find((/** @type {any} */ row) => row.todoist_id === 'u').project_id).toBeNull();
    expect(sql.calls.some((call) => call.text.includes('INSERT INTO task_projects'))).toBe(false);
  });

  it('leaves the completion cursor where it was when tasks are switched off', async () => {
    const fetchImpl = vi.fn(async (/** @type {any} */ _url) =>
      jsonResponse({ results: [], next_cursor: null }),
    );
    const sql = createMockSql([[], [], []]);
    const now = new Date('2026-10-15T09:00:00Z');
    await syncConnection(
      sql,
      /** @type {any} */ ({}),
      { ...connection, syncTasks: false },
      { fetchImpl: /** @type {any} */ (fetchImpl), now: () => now },
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    // Nothing is sent to Todoist either: what is pending waits for tasks to
    // be switched back on.
    expect(sql.calls.some((call) => call.text.includes('todoist_pending IS NOT NULL'))).toBe(false);
    const record = sql.calls.at(-1);
    expect(record.text).toContain('tasks_synced_at   = CASE WHEN ?::boolean');
    expect(record.values.slice(0, 4)).toEqual([true, now, false, now]);
  });

  it('looks a month back for completions on a first run', async () => {
    const fetchImpl = vi.fn(async (/** @type {any} */ url) =>
      jsonResponse(
        String(url).includes('by_completion_date')
          ? { items: [], next_cursor: null }
          : { results: [], next_cursor: null },
      ),
    );
    const sql = createMockSql([[], [], [], [], []]);
    const now = new Date('2026-10-15T09:00:00Z');
    await syncConnection(sql, /** @type {any} */ ({}), connection, {
      fetchImpl: /** @type {any} */ (fetchImpl),
      now: () => now,
    });
    const completedUrl = new URL(
      String(fetchImpl.mock.calls.find(([url]) => String(url).includes('by_completion_date'))?.[0]),
    );
    expect(completedUrl.searchParams.get('since')).toBe(
      new Date(now.getTime() - COMPLETED_LOOKBACK_MS).toISOString(),
    );
  });
});

describe('describeSyncFailure', () => {
  it('names the kind of failure without echoing anything from the request', () => {
    expect(describeSyncFailure(new TodoistAuthError(401, '/tasks'))).toMatch(
      /rejected the saved token/,
    );
    expect(describeSyncFailure(new TodoistApiError(503, '/tasks'))).toBe('Todoist responded 503.');
    expect(describeSyncFailure(new Error('postgres://user:pw@host'))).toBe(
      'The sync failed. Try again later.',
    );
  });
});
