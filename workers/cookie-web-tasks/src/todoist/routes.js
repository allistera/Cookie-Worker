import {
  deleteTodoistSettings,
  getTodoistSettings,
  postTodoistSync,
  putTodoistSettings,
} from './todoistSettings.js';

/**
 * Todoist sync (todoistSettings.js): the connection under /tasks/todoist and a
 * manual run under /tasks/todoist/sync.
 *
 * @type {import('../routeContext.js').TasksRouteTable}
 */
export const todoistRoutes = {
  'POST /tasks/todoist/sync': ({ sql, userId, env }) => postTodoistSync(sql, userId, env),
  'GET /tasks/todoist': ({ sql, userId, env }) => getTodoistSettings(sql, userId, env),
  'PUT /tasks/todoist': async ({ sql, userId, env, body }) =>
    putTodoistSettings(sql, userId, await body(), env),
  'DELETE /tasks/todoist': ({ sql, userId }) => deleteTodoistSettings(sql, userId),
};
