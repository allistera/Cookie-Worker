import { allowRequest } from '../../../../shared/rate-limit.js';
import { reportPlain, reportWith } from '../routeContext.js';
import {
  createProject,
  deleteProject,
  getProjects,
  reorderProjects,
  updateProject,
} from './projects.js';
import { getTaskActivity, getTaskProgress, putTaskGoals } from './taskActivity.js';
import { createAiTask, interpretTask } from './taskAi.js';
import {
  createTaskComment,
  deleteTaskComment,
  getTaskCommentAttachment,
  getTaskComments,
  updateTaskComment,
} from './taskComments.js';
import {
  addTaskDependency,
  getTaskDependencies,
  removeTaskDependency,
} from './taskDependencies.js';
import { getTaskFilters, putTaskFilters } from './taskFilters.js';
import { deleteHabit, listHabits, saveHabit, setHabitCompletion } from './taskHabits.js';
import {
  batchCompleteTaskItems,
  createTaskItem,
  deleteTaskItem,
  getTaskItems,
  reorderTaskItems,
  updateTaskItem,
} from './taskItems.js';
import { createTaskLabel, deleteTaskLabel, getTaskLabels, updateTaskLabel } from './taskLabels.js';
import {
  applyTaskTemplate,
  captureTaskTemplate,
  deleteTaskTemplate,
  getTaskTemplate,
  listTaskTemplates,
  saveTaskTemplate,
} from './taskTemplates.js';
import { eveningReview } from './evening.js';
import { getTasks, postTasks } from './tasks.js';

/**
 * Tasks: /task-items (with reorder, generate and interpret), /projects,
 * /task-labels, /task-dependencies, /task-filters, /task-templates, /task-habits, /task-activity,
 * /task-progress, /task-goals, /task-comments (and /:id, /:id/attachment),
 * and GET/POST /tasks.
 *
 * @type {import('../routeContext.js').TasksRouteTable}
 */
export const taskRoutes = {
  'GET /task-habits': ({ sql, userId }) => listHabits(sql, userId),
  'POST /task-habits': async ({ sql, userId, body }) => saveHabit(sql, userId, await body()),
  'PATCH /task-habits/:id': async ({ sql, userId, params, body }) =>
    saveHabit(sql, userId, await body(), params.id),
  'DELETE /task-habits/:id': async ({ sql, userId, params, body }) =>
    deleteHabit(sql, userId, params.id, await body()),
  'PUT /task-habits/:id/completion': async ({ sql, userId, params, body }) =>
    setHabitCompletion(sql, userId, params.id, await body()),

  'GET /task-activity': ({ sql, userId, url }) => getTaskActivity(sql, userId, url),
  'GET /task-progress': ({ sql, userId, url }) => getTaskProgress(sql, userId, url),
  'PUT /task-goals': async ({ sql, userId, body }) => putTaskGoals(sql, userId, await body()),

  'POST /task-items/reorder': async ({ sql, userId, body }) =>
    reorderTaskItems(sql, userId, await body()),
  'POST /task-items/batch-complete': async ({ sql, userId, body, env }) =>
    batchCompleteTaskItems(sql, userId, await body(), env),
  'POST /task-items/generate': async ({ sql, userId, env, body }) =>
    createAiTask(sql, userId, await body(), env, { report: reportPlain(env) }),
  'POST /task-items/interpret': async ({ sql, userId, env, body }) =>
    interpretTask(sql, userId, await body(), env, { report: reportPlain(env) }),
  'GET /task-items': ({ sql, userId, url }) => getTaskItems(sql, userId, url),
  'POST /task-items': async ({ sql, userId, env, body }) =>
    createTaskItem(sql, userId, await body(), env),
  'PATCH /task-items': async ({ sql, userId, env, body }) =>
    updateTaskItem(sql, userId, await body(), env),
  'DELETE /task-items': async ({ sql, userId, env, body }) =>
    deleteTaskItem(sql, userId, await body(), env, { report: reportWith(env) }),

  'POST /projects/reorder': async ({ sql, userId, body }) =>
    reorderProjects(sql, userId, await body()),
  'GET /projects': ({ sql, userId }) => getProjects(sql, userId),
  'POST /projects': async ({ sql, userId, body }) => createProject(sql, userId, await body()),
  'PATCH /projects': async ({ sql, userId, body }) => updateProject(sql, userId, await body()),
  'DELETE /projects': async ({ sql, userId, env, body }) =>
    deleteProject(sql, userId, await body(), env, { report: reportWith(env) }),

  'GET /task-labels': ({ sql, userId }) => getTaskLabels(sql, userId),
  'POST /task-labels': async ({ sql, userId, body }) => createTaskLabel(sql, userId, await body()),
  'PATCH /task-labels': async ({ sql, userId, body }) => updateTaskLabel(sql, userId, await body()),
  'DELETE /task-labels': async ({ sql, userId, body }) =>
    deleteTaskLabel(sql, userId, await body()),

  // What a task waits on and what waits on it (taskDependencies.js).
  'GET /task-dependencies': ({ sql, userId, url }) => getTaskDependencies(sql, userId, url),
  'POST /task-dependencies': async ({ sql, userId, body }) =>
    addTaskDependency(sql, userId, await body()),
  'DELETE /task-dependencies': async ({ sql, userId, body }) =>
    removeTaskDependency(sql, userId, await body()),

  // Saved task filters are one document per user, replaced whole at a
  // revision (taskFilters.js), so the routes are GET and PUT only.
  'GET /task-filters': ({ sql, userId }) => getTaskFilters(sql, userId),
  'PUT /task-filters': async ({ sql, userId, body }) => putTaskFilters(sql, userId, await body()),

  'GET /task-templates': ({ sql, userId }) => listTaskTemplates(sql, userId),
  'POST /task-templates': async ({ sql, userId, body }) =>
    saveTaskTemplate(sql, userId, await body({ maxBytes: 1024 * 1024 })),
  'POST /task-templates/capture': async ({ sql, userId, body }) =>
    captureTaskTemplate(sql, userId, await body()),
  'GET /task-templates/:id': ({ sql, userId, params }) => getTaskTemplate(sql, userId, params.id),
  'PATCH /task-templates/:id': async ({ sql, userId, params, body }) =>
    saveTaskTemplate(sql, userId, await body({ maxBytes: 1024 * 1024 }), params.id),
  'DELETE /task-templates/:id': async ({ sql, userId, params, body }) =>
    deleteTaskTemplate(sql, userId, params.id, await body()),
  'POST /task-templates/:id/apply': async ({ sql, userId, params, body, env }) =>
    applyTaskTemplate(sql, userId, params.id, await body(), env),

  // A task's discussion thread (taskComments.js): the list under
  // ?task=<id>, one entry under /task-comments/:id, and its bytes under
  // /task-comments/:id/attachment — the path shapes of /files.
  'GET /task-comments': ({ sql, userId, url }) => getTaskComments(sql, userId, url),
  'POST /task-comments': ({ request, sql, userId, env }) =>
    createTaskComment(request, sql, userId, env, { allowRequest, report: reportWith(env) }),
  'PATCH /task-comments/:id': async ({ sql, userId, env, params, body }) =>
    updateTaskComment(sql, userId, params.id, await body(), env, { report: reportWith(env) }),
  'DELETE /task-comments/:id': ({ sql, userId, env, params }) =>
    deleteTaskComment(sql, userId, params.id, env, { report: reportWith(env) }),
  'GET /task-comments/:id/attachment': ({ sql, userId, env, params }) =>
    getTaskCommentAttachment(sql, userId, params.id, env),

  'GET /tasks/evening': ({ sql, userId, url }) => eveningReview(sql, userId, url),
  'GET /tasks': ({ sql, userId, url }) => getTasks(sql, userId, url),
  'POST /tasks': async ({ sql, userId, env, body }) => postTasks(sql, userId, await body(), env),
};
