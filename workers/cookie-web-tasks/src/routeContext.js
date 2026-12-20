// What every route table fragment of this Worker shares: the context its
// handlers receive, and the reporters handlers get for failures they recover
// from. worker.js composes the fragments (tasks/, files/, documents/,
// todoist/ and its own routes) into one router.

import { captureHandledException } from './sentry.js';

/**
 * @typedef {{
 *   url: URL,
 *   request: Request,
 *   sql: import('postgres').Sql,
 *   userId: string,
 *   env: import('./sentry.js').TasksEnv,
 * }} TasksContext
 * @typedef {import('../../../shared/router.js').RouteContext<TasksContext>} Context
 * @typedef {import('../../../shared/router.js').RouteTable<TasksContext>} TasksRouteTable
 */

/**
 * The reporter handlers get for failures they recover from.
 *
 * @param {import('./sentry.js').TasksEnv} env
 * @returns {(operation: string, error: unknown, extra?: Record<string, unknown>) => void}
 */
export const reportWith = (env) => (operation, error, extra) =>
  captureHandledException(operation, error, env, extra);

/**
 * The reporter for the routes whose handlers never pass extra context.
 *
 * @param {import('./sentry.js').TasksEnv} env
 * @returns {(operation: string, error: unknown) => void}
 */
export const reportPlain = (env) => (operation, error) =>
  captureHandledException(operation, error, env);
