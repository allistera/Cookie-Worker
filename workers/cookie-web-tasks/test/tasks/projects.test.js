import { describe, expect, it, vi } from 'vitest';
import {
  createProject,
  deleteProject,
  getProjects,
  reorderProjects,
  updateProject,
} from '../../src/tasks/projects.js';
import { createMockSql } from '../helpers.js';

const USER_ID = '99999999-9999-9999-9999-999999999999';
const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const PARENT_ID = '22222222-2222-4222-8222-222222222222';

describe('GET /projects', () => {
  it('returns the caller rows as a flat list', async () => {
    const sql = createMockSql([
      [{ id: PROJECT_ID, parentId: null, name: 'Work', createdAt: 't0', taskCount: 12 }],
    ]);

    const response = await getProjects(sql, USER_ID);

    expect(response.status).toBe(200);
    expect((await response.json()).projects).toEqual([
      { id: PROJECT_ID, parentId: null, name: 'Work', createdAt: 't0', taskCount: 12 },
    ]);
    expect(sql.calls[0].text).toContain('FROM task_projects');
    expect(sql.calls[0].values).toEqual([USER_ID, USER_ID]);
    expect(sql.calls[0].text).toContain('LEFT JOIN (');
    expect(sql.calls[0].text).toContain('GROUP BY project_id');
    expect(sql.calls[0].text).toContain("AND kind = 'task'");
    expect(sql.calls[0].text).toContain('AND parent_id IS NULL');
    expect(sql.calls[0].text).toContain('AND completed_at IS NULL');
    expect(sql.calls[0].text).toContain('tc.project_id = p.id');
  });
});

describe('POST /projects', () => {
  it('creates a root project', async () => {
    const sql = createMockSql([
      [{ id: PROJECT_ID, parentId: null, name: 'Work', createdAt: 't0' }],
    ]);

    const response = await createProject(sql, USER_ID, { name: 'Work' });

    expect(response.status).toBe(201);
    expect((await response.json()).project.name).toBe('Work');
  });

  it('rejects a blank name', async () => {
    const sql = createMockSql([]);
    const response = await createProject(sql, USER_ID, { name: '   ' });
    expect(response.status).toBe(400);
  });

  // An unknown parent means the tree would gain an unreachable node.
  it('404s a parentId the caller does not own', async () => {
    const sql = createMockSql([[]]);
    const response = await createProject(sql, USER_ID, { name: 'Sub', parentId: PARENT_ID });
    expect(response.status).toBe(404);
  });
});

describe('PATCH /projects', () => {
  it.each([0, 5])('renames a project and returns its %i unfinished tasks', async (taskCount) => {
    const sql = createMockSql([
      [{ id: PROJECT_ID }],
      [{ id: PROJECT_ID, parentId: null, name: 'Renamed', createdAt: 't0', taskCount }],
    ]);

    const response = await updateProject(sql, USER_ID, { id: PROJECT_ID, name: 'Renamed' });

    expect(response.status).toBe(200);
    expect((await response.json()).project).toEqual({
      id: PROJECT_ID,
      parentId: null,
      name: 'Renamed',
      createdAt: 't0',
      taskCount,
    });
    const update = sql.calls.find((call) => call.text.includes('UPDATE task_projects'));
    expect(update.text).toContain('count(*)::int FROM task_items t');
    expect(update.text).toContain('t.user_id = p.user_id AND t.project_id = p.id');
    expect(update.text).toContain("t.kind = 'task' AND t.parent_id IS NULL");
    expect(update.text).toContain('t.completed_at IS NULL');
  });

  it('404s an id the caller does not own', async () => {
    const sql = createMockSql([[]]);
    const response = await updateProject(sql, USER_ID, { id: PROJECT_ID, name: 'Stolen' });
    expect(response.status).toBe(404);
  });

  // Re-parenting onto your own descendant severs the subtree from the root:
  // invisible in the sidebar, still in the table.
  it('rejects a move that would make a project its own descendant', async () => {
    const sql = createMockSql([
      [{ id: PROJECT_ID }], // the project being moved exists
      [{ id: PARENT_ID }], // the proposed parent exists
      [{ ok: 1 }], // ancestry walk finds the project above the parent
    ]);

    const response = await updateProject(sql, USER_ID, {
      id: PROJECT_ID,
      parentId: PARENT_ID,
    });

    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain('own descendant');
    // The guard must run before any write.
    expect(sql.calls.some((call) => call.text.includes('UPDATE task_projects'))).toBe(false);
  });

  it('checks for a cycle and reparents under one per-owner lock', async () => {
    const sql = createMockSql([
      [{ id: PROJECT_ID }], // the project being moved exists
      [{ id: PARENT_ID }], // the proposed parent exists
      [], // ancestry walk finds no cycle
      [{ id: PROJECT_ID, parentId: PARENT_ID, name: 'Work', createdAt: 't0' }],
    ]);

    const response = await updateProject(sql, USER_ID, {
      id: PROJECT_ID,
      parentId: PARENT_ID,
    });

    expect(response.status).toBe(200);
    expect(sql.begin).toHaveBeenCalledTimes(1);
    expect(sql.controlCalls).toHaveLength(1);
    expect(sql.controlCalls[0].text).toContain('pg_advisory_xact_lock');
    expect(sql.controlCalls[0].values).toEqual([USER_ID]);
    expect(sql.calls[2].text).toContain('WITH RECURSIVE ancestry');
    expect(sql.calls[3].text).toContain('UPDATE task_projects');
  });

  it('allows a move to the root with parentId null', async () => {
    const sql = createMockSql([
      [{ id: PROJECT_ID }],
      [{ id: PROJECT_ID, parentId: null, name: 'Work', createdAt: 't0' }],
    ]);

    const response = await updateProject(sql, USER_ID, { id: PROJECT_ID, parentId: null });

    expect(response.status).toBe(200);
    expect((await response.json()).project.parentId).toBeNull();
  });
});

describe('DELETE /projects', () => {
  // The project's rows, its tasks, the Recycle Bin entry and that entry's files.
  const SAVED = [[{ id: PROJECT_ID, row: { name: 'Work' } }], [], [{ id: 'bin' }], []];

  it('deletes an owned project', async () => {
    // The owner's attachment keys are read first, so the threads of the
    // cascaded tasks can have their objects removed afterwards.
    const sql = createMockSql([[], ...SAVED, [{ id: PROJECT_ID }]]);
    const response = await deleteProject(sql, USER_ID, { id: PROJECT_ID });

    expect(response.status).toBe(200);
    expect((await response.json()).ok).toBe(true);
    expect(sql.calls[0].text).toContain('FROM task_comments');
    expect(sql.calls[3].text).toContain('INSERT INTO recycle_bin');
    expect(sql.calls[5].text).toContain('DELETE FROM task_projects');
  });

  it('removes the attachment objects of the threads that cascaded', async () => {
    const sql = createMockSql([[{ object_key: 'u/gone' }], ...SAVED, [{ id: PROJECT_ID }], []]);
    const FILES = { delete: vi.fn(async () => undefined) };
    const response = await deleteProject(sql, USER_ID, { id: PROJECT_ID }, { FILES });

    expect(response.status).toBe(200);
    expect(FILES.delete).toHaveBeenCalledWith('u/gone');
  });

  it('404s an id the caller does not own', async () => {
    const sql = createMockSql([[]]);
    const response = await deleteProject(sql, USER_ID, { id: PROJECT_ID });
    expect(response.status).toBe(404);
  });

  it('400s a malformed id', async () => {
    const sql = createMockSql([]);
    const response = await deleteProject(sql, USER_ID, { id: 'not-a-uuid' });
    expect(response.status).toBe(400);
  });
});

describe('project descriptions', () => {
  it('returns a description from GET', async () => {
    const sql = createMockSql([[]]);
    await getProjects(sql, USER_ID);
    expect(sql.calls[0].text).toContain('p.description');
  });

  it('updates a description through PATCH', async () => {
    const sql = createMockSql([
      [{ id: PROJECT_ID }],
      [{ id: PROJECT_ID, description: 'What this project is for' }],
    ]);

    const response = await updateProject(sql, USER_ID, {
      id: PROJECT_ID,
      description: 'What this project is for',
    });

    expect(response.status).toBe(200);
    expect((await response.json()).project.description).toBe('What this project is for');
  });

  // Clearing a description is a real edit, not "no change given".
  it('accepts an empty description as a clear', async () => {
    const sql = createMockSql([[{ id: PROJECT_ID }], [{ id: PROJECT_ID, description: null }]]);
    const response = await updateProject(sql, USER_ID, { id: PROJECT_ID, description: '' });
    expect(response.status).toBe(200);
  });
});

describe('project favorites', () => {
  it.each([true, false])('saves isFavorite=%s for the owner', async (isFavorite) => {
    const sql = createMockSql([[{ id: PROJECT_ID }], [{ id: PROJECT_ID, isFavorite }]]);
    const response = await updateProject(sql, USER_ID, { id: PROJECT_ID, isFavorite });
    expect(response.status).toBe(200);
    expect((await response.json()).project.isFavorite).toBe(isFavorite);
    expect(sql.calls[1].text).toContain('is_favorite = CASE');
    expect(sql.calls[1].values).toContain(USER_ID);
    expect(sql.calls[1].values).toContain(isFavorite);
  });
  it.each([null, 1, 'true', {}, []])('rejects a non-boolean favorite: %j', async (isFavorite) => {
    const sql = createMockSql([[{ id: PROJECT_ID }]]);
    const response = await updateProject(sql, USER_ID, { id: PROJECT_ID, isFavorite });
    expect(response.status).toBe(400);
    expect(sql.calls.some((call) => call.text.includes('UPDATE task_projects'))).toBe(false);
  });
  it('cannot favorite another owner project', async () => {
    const sql = createMockSql([[]]);
    const response = await updateProject(sql, USER_ID, { id: PROJECT_ID, isFavorite: true });
    expect(response.status).toBe(404);
  });
});

describe('POST /projects/reorder', () => {
  it('deals existing positions in the requested order', async () => {
    const sql = createMockSql([
      [
        { id: PROJECT_ID, position: 1000 },
        { id: PARENT_ID, position: 2000 },
      ],
      [
        { id: PARENT_ID, position: 1000 },
        { id: PROJECT_ID, position: 2000 },
      ],
    ]);

    const response = await reorderProjects(sql, USER_ID, { ids: [PARENT_ID, PROJECT_ID] });

    expect(response.status).toBe(200);
    expect((await response.json()).projects).toEqual([
      { id: PARENT_ID, position: 1000 },
      { id: PROJECT_ID, position: 2000 },
    ]);
  });

  it('rejects duplicate or invalid ids', async () => {
    const sql = createMockSql([]);
    expect((await reorderProjects(sql, USER_ID, { ids: [PROJECT_ID, PROJECT_ID] })).status).toBe(
      400,
    );
    expect((await reorderProjects(sql, USER_ID, { ids: [] })).status).toBe(400);
    expect((await reorderProjects(sql, USER_ID, { ids: ['nope'] })).status).toBe(400);
  });
});
