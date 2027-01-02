import { z } from 'zod';
import { id, date, timestamp, nextCursor, object, ok } from './common.js';
import { taskItemsList, taskItemResponse } from './tasks.js';

const revision = z.number().int().positive();
const ids = z.array(id);
const habit = object({
  id,
  name: z.string(),
  revision,
  schedules: z.array(object({ from: date, days: z.array(z.number()), paused: z.boolean() })),
  completions: z.array(date),
});
const habitInput = object({
  name: z.string(),
  days: z.array(z.number().int().min(1).max(7)),
  paused: z.boolean().optional(),
  timeZone: z.string(),
  startDate: date.optional(),
});
const goals = object({ daily: z.number().int(), weekly: z.number().int() });
const project = object({
  id,
  name: z.string(),
  description: z.string().nullable(),
  parentId: id.nullable(),
  isFavorite: z.boolean(),
  position: z.number(),
  createdAt: timestamp,
  taskCount: z.number(),
});
const taskLabel = object({
  id,
  name: z.string(),
  color: z.string().nullable(),
  createdAt: timestamp,
  taskCount: z.number().optional(),
});
const dependency = object({
  id,
  content: z.string(),
  projectId: id.nullable(),
  completedAt: timestamp.nullable(),
});
const filters = object({
  revision: z.number().int(),
  filters: z.array(
    object({
      id,
      name: z.string(),
      query: z.string().optional(),
      match: z.enum(['all', 'any']).optional(),
      rules: z
        .array(
          object({
            field: z.enum(['due', 'project', 'priority', 'label']),
            value: z.union([z.string(), z.number()]),
            negate: z.boolean().optional(),
          }),
        )
        .optional(),
    }),
  ),
});
const step = object({
  content: z.string(),
  depth: z.number().int().optional(),
  priority: z.number().optional(),
  description: z.string().nullish(),
  dayOffset: z.number().nullish(),
  labels: z.array(z.string()).optional(),
  durationMinutes: z.number().nullish(),
});
const template = object({ id, name: z.string(), revision, steps: z.array(step) });
const comment = object({
  id,
  taskId: id,
  body: z.string().nullable(),
  attachment: object({ name: z.string(), mimeType: z.string(), sizeBytes: z.number() }).nullable(),
  mine: z.boolean(),
  createdAt: timestamp,
  updatedAt: timestamp,
  editedAt: timestamp.nullable(),
});
const prompt = object({ text: z.string(), timeZone: z.string(), now: z.string().optional() });
const settings = object({
  enrichmentSettings: object({
    model: z.string(),
    schedule: object({
      enabled: z.boolean(),
      days: z.array(z.string()),
      startHour: z.number(),
      endHour: z.number(),
      intervalHours: z.number(),
      timezone: z.string(),
    }),
  }),
});
const todoist = object({
  todoist: object({
    configured: z.boolean(),
    connected: z.boolean(),
    enabled: z.boolean(),
    syncProjects: z.boolean(),
    syncTasks: z.boolean(),
    email: z.string().nullable(),
    tokenHint: z.string(),
    timeZone: z.string().nullable(),
    lastSyncedAt: timestamp.nullable(),
    lastSyncStatus: z.string().nullable(),
    lastSyncError: z.string().nullable(),
  }),
});

export const taskHabitsList = object({ habits: z.array(habit) });

export const taskHabitsCreateRequest = habitInput;
export const taskHabitsCreate = object({ habit });

export const taskHabitsUpdateRequest = habitInput.extend({ revision });

export const deleteRevisionRequest = object({ revision });

export const taskHabitsCompletionRequest = object({
  revision,
  date,
  completed: z.boolean(),
  timeZone: z.string(),
});
export const taskActivityList = object({
  activities: z.array(
    object({
      id,
      taskId: id.nullable(),
      title: z.string(),
      action: z.string(),
      occurredAt: timestamp,
      taskExists: z.boolean(),
    }),
  ),
  nextCursor,
});
export const taskProgressGet = object({ summary: goals, goals, timeZone: z.string() });

export const taskGoalsUpdateRequest = goals;
export const taskGoalsUpdate = object({ goals });
export const taskItemsTree = taskItemsList.extend({ truncated: z.boolean() });
export const taskItemsCount = object({ count: z.number().int() });

export const taskItemsReorderRequest = object({
  ids,
  view: z.literal('today').nullish(),
  paged: z.boolean().optional(),
});
export const taskItemsReorder = object({
  items: z.array(
    z.union([object({ id, position: z.number() }), object({ id, todayPosition: z.number() })]),
  ),
});

export const taskItemsBatchCompleteRequest = object({
  ids,
  completed: z.boolean(),
  today: date.optional(),
});
export const taskItemsBatchComplete = object({
  items: z.array(object({ id, completedAt: timestamp.nullable() })),
});

export const taskItemsGenerateRequest = prompt.extend({
  generateSubtasks: z.boolean().optional(),
  dueDate: date.nullish(),
});
export const taskItemsGenerate = taskItemResponse.extend({
  subtasks: z.array(taskItemResponse.shape.item),
});

export const taskItemsInterpretRequest = prompt.extend({ expand: z.boolean().optional() });
export const taskItemsInterpret = object({
  draft: object({
    content: z.string(),
    description: z.string().nullable(),
    projectId: id.nullable(),
    priority: z.number(),
    labels: z.array(z.string()),
  }),
});

export const deleteRequest = object({ id });
export const projectsList = object({ projects: z.array(project) });

export const projectsCreateRequest = project
  .pick({ name: true, parentId: true, description: true, isFavorite: true })
  .partial()
  .required({ name: true });
export const projectsCreate = object({ project: project });

export const projectsUpdateRequest = project
  .pick({ name: true, parentId: true, description: true, isFavorite: true })
  .partial()
  .extend({ id });
export const taskLabelsList = object({ labels: z.array(taskLabel) });

export const taskLabelsCreateRequest = taskLabel
  .pick({ name: true, color: true })
  .partial()
  .required({ name: true });
export const taskLabelsCreate = object({ label: taskLabel });

export const taskLabelsUpdateRequest = taskLabel
  .pick({ name: true, color: true })
  .partial()
  .extend({ id });

export const projectsReorderRequest = object({ ids });
export const projectsReorder = object({ projects: z.array(object({ id, position: z.number() })) });
export const taskDependenciesList = z.union([
  object({ blockedBy: z.array(dependency), blocking: z.array(dependency) }),
  object({ tasks: z.array(object({ id, content: z.string() })) }),
]);

export const taskDependenciesCreateRequest = object({ taskId: id, blockerId: id });
export const taskFilters = filters;
export const taskTemplatesList = object({
  templates: z.array(object({ id, name: z.string(), revision, count: z.number() })),
});
export const taskTemplatesGet = object({ template });

export const taskTemplatesCreateRequest = template.omit({ id: true, revision: true });

export const taskTemplatesUpdateRequest = template.omit({ id: true });
export const taskTemplatesCapture = object({ steps: z.array(step) });

export const taskTemplatesApplyRequest = object({
  revision,
  projectId: id.nullish(),
  startDate: date.nullish(),
});
export const taskTemplatesApply = object({ roots: ids, count: z.number() });
export const taskCommentsList = object({ comments: z.array(comment), nextCursor });

export const taskCommentsCreateRequest = object({ task: id, body: z.string() });
export const taskCommentsCreate = object({ comment });

export const taskCommentsUpdateRequest = z.union([
  object({ body: z.string() }),
  object({ attachment: z.null() }),
]);
export const tasksList = object({
  tasks: z.array(
    object({
      id,
      source: z.string(),
      content: z.string(),
      description: z.string().nullable(),
      due_date: date.nullable(),
      due_time: z.string().nullable(),
      project_id: id.nullable(),
      recurrence: z.string().nullable(),
      message_id: id.nullable(),
    }),
  ),
  digest: object({
    overview: z.string(),
    created_at: timestamp,
    topics: z.array(
      object({
        title: z.string(),
        emoji: z.string(),
        items: z.array(
          object({
            message_id: id,
            headline: z.string(),
            note: z.string(),
            unread: z.boolean(),
            done: z.boolean(),
          }),
        ),
      }),
    ),
    noise: object({
      count: z.number(),
      categories: z.array(object({ category: z.string(), count: z.number() })),
    }),
  }).nullable(),
  news: object({
    created_at: timestamp,
    sections: z.array(
      object({
        title: z.string(),
        emoji: z.string(),
        items: z.array(
          object({
            title: z.string(),
            url: z.string(),
            description: z.string(),
            note: z.string(),
            meta: z.string(),
          }),
        ),
      }),
    ),
  }).nullable(),
  live: object({
    codes: z.array(object({ message_id: id, code: z.string() })),
    mail: z.array(
      object({
        message_id: id,
        subject: z.string(),
        from_address: z.string(),
        preview: z.string(),
        reason: z.string(),
        unread: z.boolean(),
        is_sent: z.boolean(),
        sent_at: timestamp,
      }),
    ),
  }),
});
export const tasksActionRequest = z.union([
  object({ id, action: z.literal('complete'), today: date.optional() }),
  object({ id, action: z.literal('reschedule'), due_date: date }),
]);
export const tasksAction = ok.extend({ task: object({ id, due_date: date }).optional() });
export const tasksNewsRefresh = object({
  stories: z.number(),
  failedSources: z.array(z.string()),
  summariesFailed: z.boolean(),
});
export const tasksEnrichmentSettings = settings;
export const tasksInterests = object({
  interests: z.array(z.string()),
  personaliseGithub: z.boolean(),
});
export const tasksInterestsUpdateRequest = object({
  interests: z.array(z.string()),
  personaliseGithub: z.boolean().optional(),
});
export const todoistResponse = todoist;
export const todoistUpdateRequest = object({
  token: z.string().optional(),
  enabled: z.boolean().optional(),
  syncProjects: z.boolean().optional(),
  syncTasks: z.boolean().optional(),
  timeZone: z.string().optional(),
});
