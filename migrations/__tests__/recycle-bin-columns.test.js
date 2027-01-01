// Every column of a table the Recycle Bin copies must survive a delete and a
// restore. A delete saves whole rows, but each restore names its columns by
// hand (recycleBin.js, taskArchive.js), so one added by a later migration would
// be lost without an error. This reads the columns from the migrated schema and
// fails for a new one until the rows below fill it in and the restore keeps it.
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { insertMessage, insertThread, insertUser } from '../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../test/database/index.js';
import { deleteEvent } from '../../workers/cookie-web-calendar/src/calendarEvents.js';
import { deleteDocument } from '../../workers/cookie-web-tasks/src/documents/documents.js';
import { deleteFile } from '../../workers/cookie-web-tasks/src/files/files.js';
import { restoreRecycleBinItem } from '../../workers/cookie-web-tasks/src/recycleBin.js';
import { deleteProject } from '../../workers/cookie-web-tasks/src/tasks/projects.js';
import { deleteTaskItem } from '../../workers/cookie-web-tasks/src/tasks/taskItems.js';

const USER = crypto.randomUUID();
const WRITTEN = new Date('2026-03-04T05:06:07.890Z');
const LATER = new Date('2026-03-05T06:07:08.901Z');

// Columns a restore sets itself, and why.
const TOUCHED = 'a restore counts as a change to the row';
const REINDEXED = 'cleared, so that search indexes the row again';
/** @type {Record<string, Record<string, string>>} */
const NOT_KEPT = {
  documents: { updated_at: TOUCHED, search_indexed_at: REINDEXED },
  document_files: { updated_at: TOUCHED },
  task_items: { updated_at: TOUCHED, search_indexed_at: REINDEXED },
  calendar_events: {
    updated_at: TOUCHED,
    subscription_uid: 'set only in subscribed calendars, whose events cannot be deleted',
  },
};

describe.skipIf(!hasTestDatabase())('columns kept by the recycle bin', () => {
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;
  beforeAll(async () => {
    db = await createMigratedDatabase('recycle bin columns');
    sql = postgres(db.url, { max: 2, onnotice: () => undefined });
  });
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });
  beforeEach(async () => {
    await sql`TRUNCATE users, object_cleanup_jobs, document_images CASCADE`;
    await insertUser(sql, { id: USER });
  });

  /** @param {string} table @param {Record<string, any>} fields @returns {Promise<string>} */
  async function add(table, fields) {
    const [row] =
      await sql`INSERT INTO ${sql(table)} ${sql({ user_id: USER, ...fields })} RETURNING to_jsonb(${sql(table)}) ->> 'id' AS id`;
    return row.id;
  }

  const message = async () =>
    insertMessage(sql, {
      user_id: USER,
      thread_id: await insertThread(sql, { user_id: USER }),
    });

  /** @param {string} table @returns {Promise<Record<string, any>[]>} */
  const rowsOf = async (table) =>
    (
      await sql`
        SELECT to_jsonb(t) - ${Object.keys(NOT_KEPT[table] ?? {})}::text[] AS row
        FROM ${sql(table)} t`
    )
      .map(({ row }) => row)
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

  /**
   * The columns no row gives a value of its own: null, or what the column
   * defaults to, which a restore that forgot the column would also give it.
   *
   * @param {string} table
   */
  async function unfilled(table) {
    const columns = await sql`
      SELECT column_name AS name, column_default AS fallback FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = ${table}`;
    const skipped = Object.keys(NOT_KEPT[table] ?? {});
    // An entry for a column that is gone explains nothing.
    expect(columns.map(({ name }) => name)).toEqual(expect.arrayContaining(skipped));
    const missing = [];
    for (const { name, fallback } of columns) {
      if (skipped.includes(name)) continue;
      const [filled] = await sql`
        SELECT 1 FROM ${sql(table)}
        WHERE ${sql(name)} IS DISTINCT FROM ${sql.unsafe(fallback ?? 'NULL')} LIMIT 1`;
      if (!filled) missing.push(`${table}.${name}`);
    }
    return missing;
  }

  /**
   * @param {string[]} tables
   * @param {string} type
   * @param {() => Promise<Response>} remove
   */
  async function expectKept(tables, type, remove) {
    for (const table of tables) {
      expect(await unfilled(table), 'give these columns a value in this test').toEqual([]);
    }
    const before = Object.fromEntries(
      await Promise.all(tables.map(async (table) => [table, await rowsOf(table)])),
    );
    expect((await remove()).ok).toBe(true);
    const entries = await sql`SELECT id FROM recycle_bin WHERE item_type = ${type}`;
    for (const { id } of entries) {
      expect((await restoreRecycleBinItem(sql, USER, { type, id }, {})).status).toBe(200);
    }
    for (const table of tables) expect(await rowsOf(table), table).toEqual(before[table]);
  }

  it('documents', async () => {
    const blocks = [{ id: 'b1', type: 'paragraph', data: { text: 'Book the ferry' } }];
    const id = await add('documents', {
      folder_id: await add('document_folders', { title: 'Travel' }),
      title: 'Trip',
      emoji: '⛴',
      starred: true,
      blocks: sql.json(blocks),
      tabs: sql.json([{ id: 't1', parentId: null, title: 'Plan', blocks }]),
      tags: ['travel'],
      color: '#aabbcc',
      properties: sql.json([{ id: 'p1', name: 'Status', type: 'text', value: 'Open' }]),
      content_text: 'x',
      content_source: 'ai',
      content_updated_at: LATER,
      created_at: WRITTEN,
    });
    // The search text is worked out again from the content, not copied, so
    // start from what a restore makes of it.
    const remove = () => deleteDocument(sql, USER, { id }, {});
    await remove();
    const [entry] = await sql`SELECT id FROM recycle_bin`;
    await restoreRecycleBinItem(sql, USER, { type: 'document', id: entry.id }, {});
    await sql`UPDATE documents SET content_source = 'ai', content_updated_at = ${LATER}`;

    await expectKept(['documents'], 'document', remove);
  });

  it('document_files', async () => {
    const id = await add('document_files', {
      folder_id: await add('document_folders', { title: 'Travel' }),
      name: 'ticket.pdf',
      mime_type: 'application/pdf',
      size_bytes: 1234,
      object_key: `${USER}/ticket`,
      source_attachment_id: crypto.randomUUID(),
      source_message_id: await message(),
      created_at: WRITTEN,
    });
    await expectKept(['document_files'], 'file', () => deleteFile(sql, USER, id));
  });

  it('calendar_events', async () => {
    const event = {
      calendar: await add('calendars', { name: 'Home', color: '#aabbcc' }),
      title: 'Ferry',
      description: 'Bring tickets',
      location: 'Pier 2',
      event_date: '2026-04-05',
      start_time: '10:15',
      duration_minutes: 45,
      tone: 'accepted',
      recurrence_rule: 'WEEKLY',
      excluded_dates: ['2026-04-12'],
      is_auto_scheduled: true,
      source_document_id: await add('documents', { title: 'Trip' }),
      source_block_id: 'b1',
      invitation_id: await add('calendar_invitations', {
        uid: 'ferry@example.com',
        organizer_address: 'ferry@example.com',
        title: 'Ferry',
        start_at: WRITTEN,
        end_at: LATER,
      }),
      created_at: WRITTEN,
    };
    // An all-day event can have no preparation or travel time.
    const ids = [
      await add('calendar_events', {
        ...event,
        prep_minutes: 5,
        travel_before_minutes: 10,
        travel_after_minutes: 15,
      }),
      await add('calendar_events', {
        ...event,
        event_date: '2026-04-06',
        all_day: true,
        source_block_id: 'b2',
      }),
    ];
    await expectKept(['calendar_events'], 'event', async () => {
      await deleteEvent(sql, USER, { id: ids[0] });
      return deleteEvent(sql, USER, { id: ids[1] });
    });
  });

  describe('tasks', () => {
    const TABLES = ['task_items', 'task_comments', 'task_dependencies'];

    /** A project with a sub-project, holding a task with a sub-task. */
    async function plan() {
      // Its last sync is before the delete, so the Todoist links are kept.
      await sql`INSERT INTO todoist_connections ${sql({
        user_id: USER,
        api_token_encrypted: 'x',
        last_synced_at: WRITTEN,
        tasks_synced_at: WRITTEN,
      })}`;
      const fields = {
        description: 'All of it',
        is_favorite: true,
        position: 3,
        created_at: WRITTEN,
      };
      const parent = await add('task_projects', { ...fields, name: 'Work', todoist_id: 'p1' });
      await add('task_projects', {
        ...fields,
        name: 'API',
        parent_id: parent,
        todoist_id: 'p2',
      });
      const task = {
        project_id: parent,
        description: 'Before noon',
        due_date: '2026-04-05',
        due_time: '10:15',
        time_zone: 'Europe/London',
        duration_minutes: 25,
        priority: 2,
        labels: ['deep'],
        recurrence: 'daily',
        position: 4,
        today_position: 5,
        completed_at: LATER,
        last_occurrence_completed_at: LATER,
        todoist_pending: 'close',
        source_document_id: await add('documents', { title: 'Trip' }),
        created_at: WRITTEN,
      };
      const root = await add('task_items', {
        ...task,
        content: 'Call',
        todoist_id: 't1',
        source_commitment_id: await add('commitments', {
          message_id: await message(),
          quote: 'I will call',
        }),
      });
      const child = await add('task_items', {
        ...task,
        content: 'Find number',
        parent_id: root,
        todoist_id: 't2',
      });
      await add('task_items', {
        project_id: parent,
        parent_id: root,
        kind: 'divider',
        content: '',
      });
      await add('task_comments', {
        task_id: root,
        body: 'See file',
        file_name: 'plan.pdf',
        mime_type: 'application/pdf',
        size_bytes: 4,
        object_key: `${USER}/plan`,
        edited_at: LATER,
        created_at: WRITTEN,
        updated_at: LATER,
      });
      await add('task_dependencies', { task_id: root, blocker_id: child, created_at: WRITTEN });
      return { project: parent, root };
    }

    it('deleted as a task', async () => {
      const { root } = await plan();
      await expectKept(TABLES, 'task', () => deleteTaskItem(sql, USER, { id: root }, {}));
    });

    it('deleted with their project', async () => {
      const { project } = await plan();
      await expectKept(['task_projects', ...TABLES], 'project', () =>
        deleteProject(sql, USER, { id: project }, {}),
      );
    });
  });
});
