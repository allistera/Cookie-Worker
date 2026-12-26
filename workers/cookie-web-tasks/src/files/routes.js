import { allowRequest } from '../../../../shared/rate-limit.js';
import { reportWith } from '../routeContext.js';
import { deleteFile, getFile, getFileContent, listFiles, updateFile, uploadFile } from './files.js';

/**
 * Files: /files, /files/:id and /files/:id/content.
 *
 * @type {import('../routeContext.js').TasksRouteTable}
 */
export const fileRoutes = {
  'GET /files': ({ sql, userId, url }) => listFiles(sql, userId, url),
  'POST /files': ({ request, sql, userId, env }) =>
    uploadFile(request, sql, userId, env, { allowRequest }),
  'GET /files/:id': ({ sql, userId, params }) => getFile(sql, userId, params.id),
  'PATCH /files/:id': async ({ sql, userId, params, body }) =>
    updateFile(sql, userId, params.id, await body()),
  'DELETE /files/:id': ({ sql, userId, env, params }) =>
    deleteFile(sql, userId, params.id, env, { report: reportWith(env) }),
  'GET /files/:id/content': ({ sql, userId, env, params, url }) =>
    getFileContent(sql, userId, params.id, env, url),
};
