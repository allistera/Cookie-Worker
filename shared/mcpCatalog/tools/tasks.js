import * as z from 'zod';
import { ApiError } from '../api.js';
import { ToolInputError } from '../results.js';
import { provided, READ_ONLY, UNTRUSTED } from './common.js';

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const id = z.string().uuid();
const hexColor = z
  .string()
  .trim()
  .regex(/^#[0-9a-fA-F]{6}$/, 'Use a hex colour such as #1a73e8');

const filterRule = z.object({
  field: z.enum(['due', 'project', 'priority', 'label']),
  value: z
    .union([z.string(), z.number().int().min(1).max(4)])
    .describe(
      'due: overdue|today|tomorrow|week|none|any; project: project id or "inbox"; priority: 1..4; label: label name',
    ),
  negate: z.boolean().default(false).describe('true excludes matching tasks'),
});

const taskFilterOut = z.record(z.string(), z.unknown());
const taskLabelOut = z.record(z.string(), z.unknown());
const taskCommentOut = z.record(z.string(), z.unknown());
const dependencyTaskOut = z
  .object({
    id: z.string(),
    content: z.string(),
    projectId: z.string().nullable().optional(),
    completedAt: z.string().nullable().optional(),
  })
  .passthrough();

/**
 * Performs a read-modify-write against the revisioned `/task-filters` document,
 * retrying once if another session saved in between (409).
 *
 * @template T
 * @param {import('../api.js').Api} api
 * @param {(filters: any[]) => {filters: any[], result: T}} mutate
 * @returns {Promise<T>}
 */
async function mutateTaskFilters(api, mutate) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const doc = await api.tasks.get('/task-filters');
    const current = Array.isArray(doc?.filters) ? doc.filters : [];
    const revision = Number.isSafeInteger(doc?.revision) ? doc.revision : 0;
    const { filters, result } = mutate(current);
    try {
      await api.tasks.put('/task-filters', { revision, filters });
      return result;
    } catch (error) {
      if (attempt === 0 && error instanceof ApiError && error.status === 409) continue;
      throw error;
    }
  }
  throw new ToolInputError('Saved filters changed in another session; try again');
}

// Every nullable column of a task row can be null in a real response, so the output
// schema allows it; a too-strict schema would report a successful write as a failure.
const item = z
  .object({
    id: z.string(),
    kind: z.enum(['task', 'divider']),
    projectId: z.string().nullable(),
    parentId: z.string().nullable(),
    content: z.string(),
    description: z.string().nullable(),
    recurrence: z.string().nullable(),
    dueTime: z.string().nullable(),
    timeZone: z.string().nullable(),
    labels: z.array(z.string()),
    dueDate: z.string().nullable(),
    priority: z.number(),
    position: z.number(),
    todayPosition: z.number().nullable(),
    completedAt: z.string().nullable(),
    createdAt: z.string(),
  })
  .passthrough();

const label = z
  .string()
  .min(1)
  .max(40)
  .regex(/^[^\s@#]+$/, 'No spaces, @ or #');

/** Fields shared by create and update; update makes them all optional. */
const taskFields = {
  description: z.string().max(10000).nullable().optional(),
  projectId: id.nullable().optional().describe('Project id; null for the inbox'),
  parentId: id.nullable().optional().describe('Parent task id to make this a sub-task'),
  dueDate: date.nullable().optional().describe('YYYY-MM-DD; null clears it'),
  dueTime: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM')
    .nullable()
    .optional()
    .describe('24-hour HH:MM; needs dueDate and timeZone'),
  timeZone: z.string().max(100).optional().describe('IANA time zone for dueTime'),
  labels: z.array(label).max(20).optional(),
  priority: z.number().int().min(1).max(4).nullable().optional().describe('1 is most urgent'),
  recurrence: z.string().max(100).nullable().optional().describe('Repeat rule, e.g. "every week"'),
  today: date.optional().describe('The owner’s current date, YYYY-MM-DD'),
};

const project = z.record(z.string(), z.unknown());

/** A task as the date window returns it: the fields a schedule needs. */
const datedItem = z
  .object({
    id: z.string(),
    projectId: z.string().nullable(),
    parentId: z.string().nullable(),
    content: z.string(),
    dueDate: z.string(),
    dueTime: z.string().nullable(),
    timeZone: z.string().nullable(),
    priority: z.number(),
    recurrence: z.string().nullable(),
    completedAt: z.string().nullable(),
  })
  .passthrough();

/** @type {import('./types.js').ToolDefinition[]} */
export const tools = [
  {
    name: 'cookie_list_projects',
    title: 'List task projects',
    description: 'Lists the owner’s task projects (id, parent, name). The inbox is not a project.',
    inputSchema: z.object({}),
    outputSchema: z.object({ projects: z.array(z.record(z.string(), z.unknown())) }),
    annotations: READ_ONLY,
    async run(_args, api) {
      const body = await api.tasks.get('/projects');
      return { projects: body.projects ?? [] };
    },
  },
  {
    name: 'cookie_create_project',
    title: 'Create a task project',
    description: 'Creates a task project, at the top level or under a parent project.',
    inputSchema: z.object({
      name: z.string().trim().min(1).max(120),
      parentId: id.optional().describe('Parent project id, to nest the new project'),
    }),
    outputSchema: z.object({ project }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async run(fields, api) {
      const body = await api.tasks.post('/projects', provided(fields));
      return { project: body.project };
    },
  },
  {
    name: 'cookie_update_project',
    title: 'Update a task project',
    description:
      'Changes only the fields you pass: rename a project, move it under another ' +
      '(parentId null moves it to the top level), set its description or favourite it.',
    inputSchema: z.object({
      id: id.describe('Project id'),
      name: z.string().trim().min(1).max(120).optional(),
      parentId: id.nullable().optional().describe('New parent project id; null for the top level'),
      description: z.string().max(10000).nullable().optional().describe('null clears it'),
      isFavorite: z.boolean().optional(),
    }),
    outputSchema: z.object({ project }),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async run({ id: projectId, ...fields }, api) {
      const changes = provided(fields);
      if (Object.keys(changes).length === 0) {
        throw new ToolInputError('Pass at least one field to change');
      }
      const body = await api.tasks.patch('/projects', { id: projectId, ...changes });
      return { project: body.project };
    },
  },
  {
    name: 'cookie_delete_project',
    title: 'Delete a task project',
    description:
      'Permanently deletes a project with every sub-project and task inside it. ' +
      'Move tasks out first if they should be kept.',
    inputSchema: z.object({ id: id.describe('Project id') }),
    outputSchema: z.object({ deleted: z.literal(true), id: z.string() }),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    async run({ id: projectId }, api) {
      await api.tasks.delete('/projects', { id: projectId });
      return { deleted: true, id: projectId };
    },
  },
  {
    name: 'cookie_list_task_labels',
    title: 'List task labels',
    description:
      'Lists the owner’s task labels with their colour and how many tasks carry each. ' +
      'These are separate from mail labels. Pass a name to cookie_list_tasks as "label:<name>".',
    inputSchema: z.object({}),
    outputSchema: z.object({ labels: z.array(taskLabelOut) }),
    annotations: READ_ONLY,
    async run(_args, api) {
      const body = await api.tasks.get('/task-labels');
      return { labels: body.labels ?? [] };
    },
  },
  {
    name: 'cookie_create_task_label',
    title: 'Create a task label',
    description:
      'Creates a task label with an optional hex colour. These are separate from mail labels.',
    inputSchema: z.object({
      name: label.describe('Label name, 1–40 chars without spaces, @ or #'),
      color: hexColor.optional().describe('Hex colour such as #1a73e8'),
    }),
    outputSchema: z.object({ label: taskLabelOut }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async run(fields, api) {
      const body = await api.tasks.post('/task-labels', provided(fields));
      return { label: body.label };
    },
  },
  {
    name: 'cookie_update_task_label',
    title: 'Update a task label',
    description:
      'Renames a task label (updating every task and saved filter that references it) and/or changes its colour.',
    inputSchema: z.object({
      id: id.describe('Task label id from cookie_list_task_labels'),
      name: label.optional().describe('New label name'),
      color: hexColor.optional().describe('New hex colour such as #1a73e8'),
    }),
    outputSchema: z.object({ label: taskLabelOut }),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async run({ id: labelId, ...fields }, api) {
      const changes = provided(fields);
      if (Object.keys(changes).length === 0) {
        throw new ToolInputError('Pass name or color to change');
      }
      const body = await api.tasks.patch('/task-labels', { id: labelId, ...changes });
      return { label: body.label };
    },
  },
  {
    name: 'cookie_delete_task_label',
    title: 'Delete a task label',
    description: 'Permanently deletes a task label and removes it from every task carrying it.',
    inputSchema: z.object({ id: id.describe('Task label id') }),
    outputSchema: z.object({ deleted: z.literal(true), id: z.string() }),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    async run({ id: labelId }, api) {
      await api.tasks.delete('/task-labels', { id: labelId });
      return { deleted: true, id: labelId };
    },
  },
  {
    name: 'cookie_list_task_filters',
    title: 'List saved task filters',
    description:
      'Lists the owner’s saved task filters: id, name and either rules or a query such as ' +
      '"(p1 | overdue) & ##Work & !%waiting". ' +
      'Pass an id to cookie_list_tasks as "filter:<id>" to list the tasks it matches.',
    inputSchema: z.object({}),
    outputSchema: z.object({ filters: z.array(taskFilterOut) }),
    annotations: READ_ONLY,
    async run(_args, api) {
      const body = await api.tasks.get('/task-filters');
      return { filters: body.filters ?? [] };
    },
  },
  {
    name: 'cookie_create_task_filter',
    title: 'Create a saved task filter',
    description:
      'Creates a saved task filter using either a query expression (e.g. "(p1 | overdue) & ##Work") ' +
      'or structured rules with match ("all" or "any").',
    inputSchema: z.object({
      name: z.string().trim().min(1).max(60).describe('Unique filter name'),
      query: z
        .string()
        .trim()
        .min(1)
        .max(500)
        .optional()
        .describe('Filter query string; omit when providing rules'),
      match: z
        .enum(['all', 'any'])
        .optional()
        .describe('Required when providing rules: match "all" or "any" rule'),
      rules: z
        .array(filterRule)
        .min(1)
        .max(10)
        .optional()
        .describe('Structured rules; omit when providing query'),
    }),
    outputSchema: z.object({ filter: taskFilterOut }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async run({ name, query, match, rules }, api) {
      if (query !== undefined && rules !== undefined) {
        throw new ToolInputError('Pass either query or rules, not both');
      }
      if (query === undefined && !rules?.length) {
        throw new ToolInputError('Pass either a query or 1–10 rules');
      }
      const nextFilter =
        query !== undefined
          ? { id: crypto.randomUUID(), name, query }
          : { id: crypto.randomUUID(), name, match: match ?? 'all', rules };
      const filter = await mutateTaskFilters(api, (filters) => ({
        filters: [...filters, nextFilter],
        result: nextFilter,
      }));
      return { filter };
    },
  },
  {
    name: 'cookie_update_task_filter',
    title: 'Update a saved task filter',
    description:
      'Updates an existing saved task filter by id: rename it, change its query, or replace its rules.',
    inputSchema: z.object({
      id: id.describe('Saved filter id from cookie_list_task_filters'),
      name: z.string().trim().min(1).max(60).optional(),
      query: z.string().trim().min(1).max(500).optional(),
      match: z.enum(['all', 'any']).optional(),
      rules: z.array(filterRule).min(1).max(10).optional(),
    }),
    outputSchema: z.object({ filter: taskFilterOut }),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async run({ id: filterId, name, query, match, rules }, api) {
      if (name === undefined && query === undefined && match === undefined && rules === undefined) {
        throw new ToolInputError('Pass at least one field to change');
      }
      if (query !== undefined && (rules !== undefined || match !== undefined)) {
        throw new ToolInputError('Pass either query or rules/match, not both');
      }
      const wanted = filterId.toLowerCase();
      const filter = await mutateTaskFilters(api, (filters) => {
        const index = filters.findIndex((f) => String(f?.id ?? '').toLowerCase() === wanted);
        if (index === -1) throw new ToolInputError('Saved filter not found');
        const current = filters[index];
        const nextName = name ?? current.name;
        /** @type {any} */
        let updated;
        if (query !== undefined) {
          updated = { id: current.id, name: nextName, query };
        } else if (rules !== undefined || match !== undefined) {
          if (!rules && !Array.isArray(current.rules)) {
            throw new ToolInputError('Pass rules when switching a query filter to rules');
          }
          updated = {
            id: current.id,
            name: nextName,
            match: match ?? current.match ?? 'all',
            rules: rules ?? current.rules,
          };
        } else {
          updated = { ...current, name: nextName };
        }
        const nextFilters = filters.map((f, i) => (i === index ? updated : f));
        return { filters: nextFilters, result: updated };
      });
      return { filter };
    },
  },
  {
    name: 'cookie_delete_task_filter',
    title: 'Delete a saved task filter',
    description: 'Permanently deletes a saved task filter by id.',
    inputSchema: z.object({ id: id.describe('Saved filter id') }),
    outputSchema: z.object({ deleted: z.literal(true), id: z.string() }),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    async run({ id: filterId }, api) {
      const wanted = filterId.toLowerCase();
      await mutateTaskFilters(api, (filters) => {
        const nextFilters = filters.filter((f) => String(f?.id ?? '').toLowerCase() !== wanted);
        if (nextFilters.length === filters.length) {
          throw new ToolInputError('Saved filter not found');
        }
        return { filters: nextFilters, result: true };
      });
      return { deleted: true, id: filterId };
    },
  },
  {
    name: 'cookie_list_tasks',
    title: 'List tasks',
    description:
      'Lists tasks in a project, the inbox, today, a label or a saved filter, one page at a ' +
      'time. `today` shows overdue tasks plus those due by `date`.',
    inputSchema: z.object({
      project: z
        .string()
        .default('inbox')
        .describe('Project id, "inbox", "today", "label:<name>" or "filter:<id>"'),
      date: date
        .optional()
        .describe('The owner’s current date; required when project is today or a filter'),
      includeCompleted: z.boolean().default(false),
      cursor: z.string().optional().describe('nextCursor from a previous page'),
    }),
    outputSchema: z.object({ items: z.array(item), nextCursor: z.string().nullable() }),
    annotations: READ_ONLY,
    async run({ project, date: day, includeCompleted, cursor }, api) {
      if ((project === 'today' || project.startsWith('filter:')) && !day) {
        throw new ToolInputError('date is required when project is today or a filter');
      }
      const body = await api.tasks.get('/task-items', {
        view: 'page',
        project,
        date: day,
        completed: includeCompleted ? '1' : undefined,
        after: cursor,
      });
      return { items: body.items ?? [], nextCursor: body.nextCursor ?? null };
    },
  },
  {
    name: 'cookie_get_task',
    title: 'Get a task',
    description:
      'Reads one task in full with its sub-tasks (100 a page) and how many of them are done.',
    inputSchema: z.object({
      id: id.describe('Task id'),
      cursor: z.string().optional().describe('nextCursor from a previous page of sub-tasks'),
    }),
    outputSchema: z.object({
      item,
      subtasks: z.array(item),
      counts: z.object({ total: z.number(), done: z.number() }),
      nextCursor: z.string().nullable(),
    }),
    annotations: READ_ONLY,
    async run({ id: taskId, cursor }, api) {
      const body = await api.tasks.get('/task-items', {
        view: 'detail',
        id: taskId,
        after: cursor,
      });
      return {
        item: body.item,
        subtasks: body.subtasks ?? [],
        counts: body.counts ?? { total: 0, done: 0 },
        nextCursor: body.nextCursor ?? null,
      };
    },
  },
  {
    name: 'cookie_list_tasks_by_date',
    title: 'List tasks due in a date range',
    description:
      'Lists tasks due from one date to another, across every project, in due order. ' +
      'The range can span at most 100 days. Tasks put off to Someday carry the date ' +
      '9999-12-31 and tasks with no date are not included.',
    inputSchema: z.object({
      from: date.describe('First due date, YYYY-MM-DD'),
      to: date.describe('Last due date, YYYY-MM-DD'),
      includeCompleted: z.boolean().default(false),
    }),
    outputSchema: z.object({ items: z.array(datedItem) }),
    annotations: READ_ONLY,
    async run({ from, to, includeCompleted }, api) {
      const body = await api.tasks.get('/task-items', {
        view: 'calendar',
        from,
        to,
        completed: includeCompleted ? '1' : undefined,
      });
      return { items: body.items ?? [] };
    },
  },
  {
    name: 'cookie_search_tasks',
    title: 'Search tasks',
    description:
      'Searches open tasks by meaning and keywords across every project. ' +
      'Completed tasks are not searched.',
    inputSchema: z.object({
      query: z.string().min(1).max(500),
      limit: z.number().int().min(1).max(50).default(20),
    }),
    outputSchema: z.object({
      tasks: z.array(
        z
          .object({
            id: z.string(),
            content: z.string(),
            description: z.string().nullable(),
            projectId: z.string().nullable(),
            dueDate: z.string().nullable(),
            completedAt: z.string().nullable(),
          })
          .passthrough(),
      ),
    }),
    annotations: READ_ONLY,
    async run({ query, limit }, api) {
      const body = await api.search.get('/search', { q: query, scope: 'tasks', limit });
      return {
        tasks: (body.results ?? [])
          .filter((/** @type {any} */ hit) => hit.type === 'task')
          .map(({ type: _type, ...task }) => task),
      };
    },
  },
  {
    name: 'cookie_list_task_comments',
    title: 'List a task’s comments',
    description:
      `Reads a task’s discussion thread, oldest first, 100 a page. An attachment is described ` +
      `by name, type and size; its contents are not returned. ${UNTRUSTED}`,
    inputSchema: z.object({
      taskId: id.describe('Task id'),
      cursor: z.string().optional().describe('nextCursor from a previous page'),
    }),
    outputSchema: z.object({
      comments: z.array(taskCommentOut),
      nextCursor: z.string().nullable(),
    }),
    annotations: READ_ONLY,
    async run({ taskId, cursor }, api) {
      const body = await api.tasks.get('/task-comments', { task: taskId, after: cursor });
      return { comments: body.comments ?? [], nextCursor: body.nextCursor ?? null };
    },
  },
  {
    name: 'cookie_create_task_comment',
    title: 'Add a comment to a task',
    description: 'Posts a text comment to a task’s discussion thread.',
    inputSchema: z.object({
      taskId: id.describe('Task id'),
      body: z.string().trim().min(1).max(10000).describe('Comment text'),
    }),
    outputSchema: z.object({ comment: taskCommentOut }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async run({ taskId, body: text }, api) {
      const body = await api.tasks.post('/task-comments', { task: taskId, body: text });
      return { comment: body.comment };
    },
  },
  {
    name: 'cookie_update_task_comment',
    title: 'Edit a task comment',
    description:
      'Edits the text of an existing task comment owned by the caller, and optionally removes its attachment.',
    inputSchema: z.object({
      id: id.describe('Comment id from cookie_list_task_comments'),
      body: z.string().max(10000).optional().describe('Replacement comment text'),
      dropAttachment: z
        .boolean()
        .optional()
        .describe('Set true to remove an attached file from a comment that still has text'),
    }),
    outputSchema: z.object({ comment: taskCommentOut }),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async run({ id: commentId, body: text, dropAttachment }, api) {
      if (text === undefined && dropAttachment !== true) {
        throw new ToolInputError('Pass body or dropAttachment: true');
      }
      const payload = {
        ...(text !== undefined ? { body: text } : {}),
        ...(dropAttachment === true ? { attachment: null } : {}),
      };
      const body = await api.tasks.patch(`/task-comments/${commentId}`, payload);
      return { comment: body.comment };
    },
  },
  {
    name: 'cookie_delete_task_comment',
    title: 'Delete a task comment',
    description: 'Permanently deletes a task comment and any attachment it carried.',
    inputSchema: z.object({ id: id.describe('Comment id') }),
    outputSchema: z.object({ deleted: z.literal(true), id: z.string() }),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    async run({ id: commentId }, api) {
      await api.tasks.delete(`/task-comments/${commentId}`);
      return { deleted: true, id: commentId };
    },
  },
  {
    name: 'cookie_get_task_dependencies',
    title: 'Get a task’s dependencies',
    description:
      'Lists the tasks this task waits on (`blockedBy`) and the tasks waiting on it (`blocking`), including completed ones.',
    inputSchema: z.object({ taskId: id.describe('Task id') }),
    outputSchema: z.object({
      blockedBy: z.array(dependencyTaskOut),
      blocking: z.array(dependencyTaskOut),
    }),
    annotations: READ_ONLY,
    async run({ taskId }, api) {
      const body = await api.tasks.get('/task-dependencies', { task: taskId });
      return { blockedBy: body.blockedBy ?? [], blocking: body.blocking ?? [] };
    },
  },
  {
    name: 'cookie_search_task_blockers',
    title: 'Search tasks that can block a task',
    description:
      'Searches open tasks that can be added as a blocker for `taskId` (excluding self, ancestors, descendants, and existing blockers).',
    inputSchema: z.object({
      taskId: id.describe('Task id to find blockers for'),
      query: z.string().max(100).default('').describe('Substring to match against task content'),
    }),
    outputSchema: z.object({ tasks: z.array(dependencyTaskOut) }),
    annotations: READ_ONLY,
    async run({ taskId, query }, api) {
      const body = await api.tasks.get('/task-dependencies', { task: taskId, search: query });
      return { tasks: body.tasks ?? [] };
    },
  },
  {
    name: 'cookie_add_task_dependency',
    title: 'Add a task dependency',
    description:
      'Marks `taskId` as waiting on (blocked by) `blockerId`. Refuses self-links, parent/sub-task links, completed blockers, and dependency cycles.',
    inputSchema: z.object({
      taskId: id.describe('The task that will wait'),
      blockerId: id.describe('The open task that must finish first'),
    }),
    outputSchema: z.object({ added: z.literal(true), taskId: z.string(), blockerId: z.string() }),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async run({ taskId, blockerId }, api) {
      await api.tasks.post('/task-dependencies', { taskId, blockerId });
      return { added: true, taskId, blockerId };
    },
  },
  {
    name: 'cookie_remove_task_dependency',
    title: 'Remove a task dependency',
    description: 'Removes a blocker link so `taskId` no longer waits on `blockerId`.',
    inputSchema: z.object({
      taskId: id.describe('The waiting task id'),
      blockerId: id.describe('The blocker task id to unlink'),
    }),
    outputSchema: z.object({ removed: z.literal(true), taskId: z.string(), blockerId: z.string() }),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async run({ taskId, blockerId }, api) {
      await api.tasks.delete('/task-dependencies', { taskId, blockerId });
      return { removed: true, taskId, blockerId };
    },
  },
  {
    name: 'cookie_create_task',
    title: 'Create a task',
    description:
      'Creates a task in the inbox or a project. A repeating task needs dueDate or today.',
    inputSchema: z.object({ content: z.string().min(1).max(500), ...taskFields }),
    outputSchema: z.object({ item }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async run(fields, api) {
      const body = await api.tasks.post('/task-items', provided(fields));
      return { item: body.item };
    },
  },
  {
    name: 'cookie_update_task',
    title: 'Update a task',
    description:
      'Changes only the fields you pass; null clears a nullable field. Completing a recurring ' +
      'task advances it to the next occurrence and needs `today` and `expectedDueDate` ' +
      '(the task’s current dueDate).',
    inputSchema: z.object({
      id: id.describe('Task id'),
      content: z.string().min(1).max(500).optional(),
      ...taskFields,
      completed: z.boolean().optional().describe('true completes the task, false reopens it'),
      expectedDueDate: date.optional().describe('Current dueDate, to complete a recurring task'),
    }),
    outputSchema: z.object({ item }),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async run({ id: taskId, ...fields }, api) {
      const changes = provided(fields);
      if (Object.keys(changes).length === 0) {
        throw new ToolInputError('Pass at least one field to change');
      }
      const body = await api.tasks.patch('/task-items', { id: taskId, ...changes });
      return { item: body.item };
    },
  },
  {
    name: 'cookie_delete_task',
    title: 'Delete a task',
    description: 'Permanently deletes a task and its sub-tasks.',
    inputSchema: z.object({ id: id.describe('Task id') }),
    outputSchema: z.object({ deleted: z.literal(true), id: z.string() }),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    async run({ id: taskId }, api) {
      await api.tasks.delete('/task-items', { id: taskId });
      return { deleted: true, id: taskId };
    },
  },
];
