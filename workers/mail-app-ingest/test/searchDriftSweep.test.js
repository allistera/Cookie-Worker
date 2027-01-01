import { afterEach, describe, expect, it, vi } from 'vitest';

const { captureHandledException, captureSearchHealthIssue } = vi.hoisted(() => ({
  captureHandledException: vi.fn(),
  captureSearchHealthIssue: vi.fn(),
}));
vi.mock('../src/sentry.js', async (importOriginal) => {
  const actual = /** @type {any} */ (await importOriginal());
  return { ...actual, captureHandledException, captureSearchHealthIssue };
});

import {
  DEFAULT_SEARCH_BACKLOG_MAX_ROWS,
  SWEEP_LIMIT,
  WORKSPACE_SWEEP_INTERVAL_MS,
  WORKSPACE_SWEEP_LIMIT,
  reportFailedMeiliTasks,
  sweepSearchDrift,
  sweepWorkspaceSearchDrift,
} from '../src/searchDriftSweep.js';

// The workspace tick also asks Meilisearch for failed tasks; these tests are
// about the repair, so nothing failed.
const noFailedTasks = async () => ({ total: 0 });
// Existing repair tests are not about leftover documents; an empty index
// keeps the orphan pass from opening another SQL client or calling Meilisearch.
const noOrphans = {
  listDocuments: async () => ({ ids: [], total: 0 }),
  removeDocuments: async () => ({ taskUid: 1, status: 'succeeded' }),
};

const ENV = {
  HYPERDRIVE: { connectionString: 'postgres://user:pass@example/db' },
  MEILISEARCH_URL: 'https://meili.test',
  MEILISEARCH_API_KEY: 'key',
};

const ID_1 = '11111111-1111-4111-8111-111111111111';
const ID_2 = '22222222-2222-4222-8222-222222222222';

describe('bounded workspace search repair', () => {
  it('retries documents and child task edits, stamping only after successful indexing', async () => {
    const document = { id: ID_1, row_version: '7', updated_at: new Date(0), title: 'Changed' };
    const task = {
      id: ID_2,
      row_version: '8',
      child_versions: 'child:9',
      updated_at: new Date(0),
      subtasks: ['Edited child'],
    };
    const docsSql = createMockSql([[document], []]);
    const tasksSql = createMockSql([[task], []]);
    const createSql = vi.fn().mockReturnValueOnce(docsSql).mockReturnValueOnce(tasksSql);
    const add = vi.fn(async (_env, descriptor) => {
      const client = descriptor.name === 'documents' ? docsSql : tasksSql;
      // There has been no optimistic stamp when the index request begins.
      expect(client.calls).toHaveLength(1);
      return { taskUid: 1, status: 'succeeded' };
    });
    await sweepWorkspaceSearchDrift(ENV, {
      createSql,
      add,
      failedTasks: noFailedTasks,
      ...noOrphans,
    });
    expect(add.mock.calls.map((call) => call[1].name)).toEqual(['documents', 'task_items']);
    expect(docsSql.mock.calls[0].slice(1)).toEqual([WORKSPACE_SWEEP_LIMIT]);
    expect(tasksSql.mock.calls[0].slice(1)).toEqual([WORKSPACE_SWEEP_LIMIT]);
    expect(docsSql.calls[1].text).toContain('t.xmin::text = v.row_version');
    expect(tasksSql.calls[1].text).toContain('= v.child_versions');
    expect(tasksSql.mock.calls[1].slice(1)).toContainEqual(['child:9']);
    expect(docsSql.end).toHaveBeenCalledOnce();
    expect(tasksSql.end).toHaveBeenCalledOnce();
  });

  it('keeps failed documents dirty while continuing task recovery', async () => {
    const docsSql = createMockSql([[{ id: ID_1, row_version: '1', updated_at: new Date(0) }]]);
    const tasksSql = createMockSql([
      [{ id: ID_2, row_version: '2', updated_at: new Date(0), child_versions: '' }],
      [],
    ]);
    const createSql = vi.fn().mockReturnValueOnce(docsSql).mockReturnValueOnce(tasksSql);
    const add = vi
      .fn()
      .mockRejectedValueOnce(new Error('Index task failed'))
      .mockResolvedValueOnce(undefined);
    await sweepWorkspaceSearchDrift(ENV, {
      createSql,
      add,
      failedTasks: noFailedTasks,
      ...noOrphans,
    });
    expect(docsSql.calls).toHaveLength(1);
    expect(tasksSql.calls).toHaveLength(3);
    expect(add).toHaveBeenCalledTimes(2);
  });

  // Every tick can report success while an edit Meilisearch keeps rejecting,
  // or more edits than a tick drains, sits unindexed. The tick measures what it
  // left behind and raises one issue per target once the oldest is over an hour.
  it('measures what remains after repair and alerts when the oldest change is stale', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000);
    const docsSql = createMockSql([
      [{ id: ID_1, row_version: '1', updated_at: new Date(0) }],
      [],
      [{ backlog: 3, oldest: twoHoursAgo }],
    ]);
    const tasksSql = createMockSql([
      [{ id: ID_2, row_version: '2', updated_at: new Date(0), child_versions: '' }],
      [],
      [{ backlog: 0, oldest: null }],
    ]);
    const createSql = vi.fn().mockReturnValueOnce(docsSql).mockReturnValueOnce(tasksSql);

    await sweepWorkspaceSearchDrift(ENV, {
      createSql,
      add: vi.fn().mockResolvedValue(undefined),
      failedTasks: noFailedTasks,
      ...noOrphans,
    });

    expect(docsSql.calls[2].text).toContain('count(*)');
    const swept = log.mock.calls
      .map((call) => JSON.parse(call[0]))
      .filter((record) => record.event === 'workspace_search_drift_swept');
    expect(swept.map((record) => [record.target, record.backlog])).toEqual([
      ['documents', 3],
      ['task_items', 0],
    ]);
    expect(swept[0].backlog_age_seconds).toBeGreaterThanOrEqual(7200);
    expect(swept[1].backlog_age_seconds).toBe(0);
    expect(captureSearchHealthIssue).toHaveBeenCalledExactlyOnceWith(
      'documents-stale',
      'Search index repair is falling behind',
      expect.objectContaining({ target: 'documents', backlog: 3, threshold_minutes: 60 }),
    );
  });

  it('respects a configured staleness threshold', async () => {
    const docsSql = createMockSql([
      [{ id: ID_1, row_version: '1', updated_at: new Date(0) }],
      [],
      [{ backlog: 1, oldest: new Date(Date.now() - 2 * 3_600_000) }],
    ]);
    const tasksSql = createMockSql([[]]);
    const createSql = vi.fn().mockReturnValueOnce(docsSql).mockReturnValueOnce(tasksSql);

    await sweepWorkspaceSearchDrift(
      { ...ENV, SEARCH_STALE_MAX_MINUTES: '180' },
      {
        createSql,
        add: vi.fn().mockResolvedValue(undefined),
        failedTasks: noFailedTasks,
        ...noOrphans,
      },
    );

    expect(captureSearchHealthIssue).not.toHaveBeenCalled();
  });
});

describe('reportFailedMeiliTasks', () => {
  const sample = {
    uid: 9,
    indexUid: 'messages',
    type: 'documentAdditionOrUpdate',
    errorCode: 'vector_embedding_error',
  };

  it('looks back one tick and raises one issue with the count and a sample', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const failedTasks = vi.fn(async () => ({ total: 2, sample }));

    await reportFailedMeiliTasks(ENV, { failedTasks, now: () => 1_000_000_000_000 });

    expect(failedTasks).toHaveBeenCalledExactlyOnceWith(
      ENV,
      new Date(1_000_000_000_000 - WORKSPACE_SWEEP_INTERVAL_MS),
    );
    expect(JSON.parse(log.mock.calls[0][0])).toEqual({
      event: 'meili_tasks_failed',
      total: 2,
      index: 'messages',
      type: 'documentAdditionOrUpdate',
      error_code: 'vector_embedding_error',
      task_uid: 9,
    });
    expect(captureSearchHealthIssue).toHaveBeenCalledExactlyOnceWith(
      'meili-task-failures',
      'Meilisearch failed indexing tasks',
      {
        total: 2,
        index: 'messages',
        type: 'documentAdditionOrUpdate',
        error_code: 'vector_embedding_error',
        task_uid: 9,
      },
    );
  });

  it('stays quiet when nothing failed', async () => {
    await reportFailedMeiliTasks(ENV, { failedTasks: async () => ({ total: 0 }) });
    expect(captureSearchHealthIssue).not.toHaveBeenCalled();
  });

  it('reports a failed lookup without failing the cron', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    captureHandledException.mockClear();
    const failedTasks = vi.fn().mockRejectedValue(new Error('Request failed with status 530'));

    await expect(reportFailedMeiliTasks(ENV, { failedTasks })).resolves.toBeUndefined();

    expect(captureHandledException).toHaveBeenCalledExactlyOnceWith(
      'meili_tasks_check',
      expect.any(Error),
      [ENV.HYPERDRIVE.connectionString, ENV.OPENAI_API_KEY, ENV.MEILISEARCH_API_KEY],
    );
  });

  // COOKIE-WEB-2E: a single transient transport/gateway hiccup gets one retry
  // before alerting Sentry.
  it('retries a transient Meilisearch request error once before reporting', async () => {
    vi.useFakeTimers();
    try {
      captureHandledException.mockClear();
      const transient = Object.assign(new Error('Request to https://meili.test/tasks has failed'), {
        name: 'MeilisearchRequestError',
      });
      const failedTasks = vi.fn().mockRejectedValueOnce(transient).mockResolvedValueOnce({
        total: 0,
      });

      const run = reportFailedMeiliTasks(ENV, { failedTasks, now: () => 1_000_000_000_000 });
      await vi.advanceTimersByTimeAsync(1000);
      await run;

      expect(failedTasks).toHaveBeenCalledTimes(2);
      expect(captureHandledException).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports when a transient Meilisearch error persists past the retry', async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      captureHandledException.mockClear();
      const transient = Object.assign(new Error('Request to https://meili.test/tasks has failed'), {
        name: 'MeilisearchRequestError',
      });
      const failedTasks = vi.fn().mockRejectedValue(transient);

      const run = reportFailedMeiliTasks(ENV, { failedTasks, now: () => 1_000_000_000_000 });
      await vi.advanceTimersByTimeAsync(1000);
      await run;

      expect(failedTasks).toHaveBeenCalledTimes(2);
      expect(captureHandledException).toHaveBeenCalledExactlyOnceWith(
        'meili_tasks_check',
        transient,
        [ENV.HYPERDRIVE.connectionString, ENV.OPENAI_API_KEY, ENV.MEILISEARCH_API_KEY],
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('does nothing when Meilisearch is not configured', async () => {
    const failedTasks = vi.fn();
    await reportFailedMeiliTasks({ HYPERDRIVE: ENV.HYPERDRIVE }, { failedTasks });
    expect(failedTasks).not.toHaveBeenCalled();
  });
});

/**
 * Minimal postgres.js-shaped tagged-template mock, matching the createMockSql
 * pattern the other workers' tests use.
 * @param {unknown[][]} results
 */
function createMockSql(results = []) {
  const queue = [...results];
  /** @type {{text: string}[]} */
  const calls = [];
  /** @type {any} */
  const sql = vi.fn((/** @type {any} */ strings) => {
    calls.push({ text: strings.join('?') });
    return Promise.resolve(queue.length ? queue.shift() : []);
  });
  sql.calls = calls;
  sql.end = vi.fn().mockResolvedValue(undefined);
  return sql;
}

describe('sweepSearchDrift', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // The socket to Hyperdrive dropped under this sweep on the Sep 9 cron
  // (Sentry COOKIE-WEB-10). Reindexing is idempotent, so it gets a fresh
  // client and another go.
  it('retries a dropped connection on a fresh client', async () => {
    vi.useFakeTimers();
    captureHandledException.mockClear();
    const first = createMockSql();
    first.mockRejectedValueOnce(new Error('Network connection lost.'));
    const second = createMockSql([[{ id: ID_1 }]]);
    const createSql = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second);
    const sync = vi.fn().mockResolvedValue({ indexed: 1, failed: 0 });

    const sweep = sweepSearchDrift(ENV, { createSql, sync, ...noOrphans });
    await vi.advanceTimersByTimeAsync(1000);
    await sweep;

    expect(createSql).toHaveBeenCalledTimes(2);
    expect(sync).toHaveBeenCalledExactlyOnceWith(second, ENV, [ID_1]);
    expect(first.end).toHaveBeenCalledOnce();
    expect(second.end).toHaveBeenCalledOnce();
    expect(captureHandledException).not.toHaveBeenCalled();
  });

  it('does nothing when Meilisearch is not configured', async () => {
    const createSql = vi.fn();
    const sync = vi.fn();

    await sweepSearchDrift({ HYPERDRIVE: ENV.HYPERDRIVE }, { createSql, sync, ...noOrphans });

    expect(createSql).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
  });

  it('reindexes the drifted rows it finds and closes its own client', async () => {
    const sql = createMockSql([[{ id: ID_1 }, { id: ID_2 }]]);
    const sync = vi.fn().mockResolvedValue({ indexed: 2, failed: 0 });

    await sweepSearchDrift(ENV, { createSql: () => sql, sync, ...noOrphans });

    expect(sql.calls[0].text).toContain('search_indexed_at IS NULL');
    expect(sync).toHaveBeenCalledWith(sql, ENV, [ID_1, ID_2]);
    expect(sql.end).toHaveBeenCalled();
  });

  // The partial index from migration 0055 is (created_at) WHERE
  // search_indexed_at IS NULL, so the sweep must order by created_at for
  // Postgres to use it.
  it('orders by created_at so the drift index is usable, and bounds the batch', async () => {
    const sql = createMockSql([[{ id: ID_1 }]]);

    await sweepSearchDrift(ENV, {
      createSql: () => sql,
      sync: vi.fn().mockResolvedValue({ indexed: 1, failed: 0 }),
      ...noOrphans,
    });

    expect(sql.calls[0].text).toContain('ORDER BY created_at DESC');
    expect(sql.calls[0].text).toContain('LIMIT');
    expect(SWEEP_LIMIT).toBeGreaterThan(0);
  });

  it('skips the reindex entirely when nothing has drifted', async () => {
    const sql = createMockSql([[]]);
    const sync = vi.fn();

    await sweepSearchDrift(ENV, { createSql: () => sql, sync, ...noOrphans });

    expect(sync).not.toHaveBeenCalled();
    expect(sql.end).toHaveBeenCalled();
  });

  // The sync swallows its own errors and resolves, so the counts it returns —
  // not the absence of a throw — are the only signal that a tick did nothing.
  it('reports and alerts when rows could not be reindexed', async () => {
    captureHandledException.mockClear();
    const sql = createMockSql([[{ id: ID_1 }, { id: ID_2 }]]);
    const sync = vi
      .fn()
      .mockResolvedValue({ indexed: 1, failed: 1, error: 'Request failed with status 530' });

    await sweepSearchDrift(ENV, { createSql: () => sql, sync, ...noOrphans });

    expect(captureHandledException).toHaveBeenCalledOnce();
    // The underlying cause travels with the alert, so it can be diagnosed
    // from Sentry alone.
    expect(captureHandledException.mock.calls[0][3]).toMatchObject({
      indexed: 1,
      failed: 1,
      error: 'Request failed with status 530',
    });
  });

  it('does not alert when every drifted row was reindexed', async () => {
    captureHandledException.mockClear();
    const sql = createMockSql([[{ id: ID_1 }]]);

    await sweepSearchDrift(ENV, {
      createSql: () => sql,
      sync: vi.fn().mockResolvedValue({ indexed: 1, failed: 0 }),
      ...noOrphans,
    });

    expect(captureHandledException).not.toHaveBeenCalled();
  });

  // createSql throws on a bad connection string; this runs under waitUntil
  // next to enrichment recovery, so a rejection would be unhandled.
  it('does not reject when the database client cannot be created', async () => {
    const createSql = () => {
      throw new Error('database connection string is not valid');
    };

    await expect(
      sweepSearchDrift(ENV, { createSql, sync: vi.fn(), ...noOrphans }),
    ).resolves.toBeUndefined();
  });

  // A failed sweep must never surface as a failed cron invocation.
  it('swallows a reindex failure and still closes its client', async () => {
    const sql = createMockSql([[{ id: ID_1 }]]);
    const sync = vi.fn().mockRejectedValue(new Error('meili down'));

    await expect(
      sweepSearchDrift(ENV, { createSql: () => sql, sync, ...noOrphans }),
    ).resolves.toBeUndefined();
    expect(sql.end).toHaveBeenCalled();
  });

  // Messages carry no change time, so what a tick leaves behind is a count.
  // A healthy tick leaves none; more than an hour's worth means the index is
  // behind even when every push succeeds.
  it('logs the backlog it left behind and alerts when it exceeds an hour of repair', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const sql = createMockSql([[{ id: ID_1 }], [{ backlog: DEFAULT_SEARCH_BACKLOG_MAX_ROWS + 1 }]]);

    await sweepSearchDrift(ENV, {
      createSql: () => sql,
      sync: vi.fn().mockResolvedValue({ indexed: 1, failed: 0 }),
      ...noOrphans,
    });

    expect(sql.calls[1].text).toContain('count(*)');
    expect(sql.calls[1].text).toContain('search_indexed_at IS NULL');
    const swept = log.mock.calls
      .map((call) => JSON.parse(call[0]))
      .find((record) => record.event === 'search_drift_swept');
    expect(swept.backlog).toBe(DEFAULT_SEARCH_BACKLOG_MAX_ROWS + 1);
    expect(captureSearchHealthIssue).toHaveBeenCalledExactlyOnceWith(
      'messages-backlog',
      'Search index repair is falling behind',
      expect.objectContaining({
        target: 'messages',
        backlog: DEFAULT_SEARCH_BACKLOG_MAX_ROWS + 1,
        threshold_rows: DEFAULT_SEARCH_BACKLOG_MAX_ROWS,
      }),
    );
  });

  it('does not alert for a backlog one more tick will drain', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const sql = createMockSql([[{ id: ID_1 }], [{ backlog: 150 }]]);

    await sweepSearchDrift(ENV, {
      createSql: () => sql,
      sync: vi.fn().mockResolvedValue({ indexed: 1, failed: 0 }),
      ...noOrphans,
    });

    expect(captureSearchHealthIssue).not.toHaveBeenCalled();
  });

  it('respects a configured backlog threshold', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const sql = createMockSql([[{ id: ID_1 }], [{ backlog: 150 }]]);

    await sweepSearchDrift(
      { ...ENV, SEARCH_BACKLOG_MAX_ROWS: '100' },
      {
        createSql: () => sql,
        sync: vi.fn().mockResolvedValue({ indexed: 1, failed: 0 }),
        ...noOrphans,
      },
    );

    expect(captureSearchHealthIssue).toHaveBeenCalledOnce();
  });
});

describe('leftover search documents', () => {
  const LIVE = ID_1;
  const ORPHAN = ID_2;

  /**
   * In-memory Meilisearch stand-in: listing returns the ids still present,
   * and a delete removes them so a later assertion can see what was kept.
   * @param {string[]} ids
   */
  function fakeIndex(ids) {
    const docs = new Set(ids);
    return {
      listDocuments: vi.fn(async (_env, _descriptor, { offset = 0, limit }) => {
        const all = [...docs];
        return { ids: all.slice(offset, offset + limit), total: all.length };
      }),
      removeDocuments: vi.fn(async (_env, _descriptor, toDelete) => {
        for (const id of toDelete) docs.delete(id);
        return { taskUid: 1, status: 'succeeded' };
      }),
      remaining: () => [...docs],
    };
  }

  it('removes an orphan message document and keeps a live row', async () => {
    const index = fakeIndex([LIVE, ORPHAN]);
    const sql = createMockSql([[], [{ id: LIVE }]]);

    await sweepSearchDrift(ENV, {
      createSql: () => sql,
      sync: vi.fn(),
      listDocuments: index.listDocuments,
      removeDocuments: index.removeDocuments,
    });

    expect(index.listDocuments).toHaveBeenCalledWith(
      ENV,
      expect.objectContaining({ name: 'messages' }),
      {
        offset: 0,
        limit: SWEEP_LIMIT,
      },
    );
    expect(sql.calls.some((call) => call.text.includes('FROM messages WHERE id::text = ANY'))).toBe(
      true,
    );
    expect(index.removeDocuments).toHaveBeenCalledExactlyOnceWith(ENV, expect.anything(), [ORPHAN]);
    expect(index.remaining()).toEqual([LIVE]);
  });

  it('does not delete a message document whose row still exists', async () => {
    const index = fakeIndex([LIVE]);
    const sql = createMockSql([[], [{ id: LIVE }]]);
    const removeDocuments = index.removeDocuments;

    await sweepSearchDrift(ENV, {
      createSql: () => sql,
      sync: vi.fn(),
      listDocuments: index.listDocuments,
      removeDocuments,
    });

    expect(removeDocuments).not.toHaveBeenCalled();
    expect(index.remaining()).toEqual([LIVE]);
  });

  it('removes leftover documents and tasks whose rows are gone', async () => {
    const documents = fakeIndex([LIVE, ORPHAN]);
    const tasks = fakeIndex([LIVE, ORPHAN]);
    const docsSql = createMockSql([[], [{ id: LIVE }]]);
    const tasksSql = createMockSql([[], [{ id: LIVE }]]);
    const createSql = vi
      .fn()
      .mockReturnValueOnce(docsSql)
      .mockReturnValueOnce(createMockSql([[{ id: LIVE }]]))
      .mockReturnValueOnce(tasksSql)
      .mockReturnValueOnce(createMockSql([[{ id: LIVE }]]));

    await sweepWorkspaceSearchDrift(ENV, {
      createSql,
      add: vi.fn(),
      failedTasks: noFailedTasks,
      listDocuments: vi.fn(async (env, descriptor, page) =>
        descriptor.name === 'documents'
          ? documents.listDocuments(env, descriptor, page)
          : tasks.listDocuments(env, descriptor, page),
      ),
      removeDocuments: vi.fn(async (env, descriptor, ids) =>
        descriptor.name === 'documents'
          ? documents.removeDocuments(env, descriptor, ids)
          : tasks.removeDocuments(env, descriptor, ids),
      ),
    });

    expect(documents.remaining()).toEqual([LIVE]);
    expect(tasks.remaining()).toEqual([LIVE]);
    expect(documents.removeDocuments).toHaveBeenCalledExactlyOnceWith(ENV, expect.anything(), [
      ORPHAN,
    ]);
    expect(tasks.removeDocuments).toHaveBeenCalledExactlyOnceWith(ENV, expect.anything(), [ORPHAN]);
  });
});
