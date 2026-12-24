import { issueSignedToken, presignUrl } from '@vercel/blob';
import { hybridSearch } from '../../../../shared/meili.js';
import { allowRequest } from '../../../../shared/rate-limit.js';
import { reportPlain } from '../routeContext.js';
import { captureHandledException } from '../sentry.js';
import { getDailyNoteSeed, putDailyNoteSeed } from './dailyNoteSeed.js';
import { getDocumentMentions, getDocumentOutgoingLinks } from './documentLinksApi.js';
import { getRelatedDocuments } from './relatedDocuments.js';
import { createDocument, deleteDocument, getDocuments, updateDocument } from './documents.js';
import { updateTagStyle } from './documentTagStyles.js';
import {
  getDocumentVersions,
  nameDocumentVersion,
  renameDocumentVersion,
  restoreDocumentVersion,
} from './documentVersions.js';
import { getDocumentImageContent, getDocumentImageUrl, postImageUpload } from './imageUpload.js';

// Vercel's body cap is 4.5 MB; keep that for document payloads, but use a much
// smaller default for the ordinary command endpoints this Worker serves.
const MAX_BODY_BYTES = 4.5 * 1024 * 1024;

/** @param {import('../routeContext.js').Context} context */
const documentDeps = ({ env }) => ({ env, hybridSearch, captureHandledException });

/**
 * Documents: /documents (with links, versions and versions/restore), and the
 * document images and daily-note seed under /tasks.
 *
 * @type {import('../routeContext.js').TasksRouteTable}
 */
export const documentRoutes = {
  'GET /documents/related': ({ sql, userId, url, env }) =>
    getRelatedDocuments(sql, userId, url, env),
  'GET /documents/links': ({ sql, userId, url }) =>
    url.searchParams.has('document')
      ? getDocumentOutgoingLinks(sql, userId, url)
      : getDocumentMentions(sql, userId, url),
  // Version history (documentVersions.js): list/read, name and rename, and
  // restore.
  'POST /documents/versions/restore': async (context) =>
    restoreDocumentVersion(
      context.sql,
      context.userId,
      await context.body(),
      documentDeps(context),
      context.env,
    ),
  'GET /documents/versions': ({ sql, userId, url }) => getDocumentVersions(sql, userId, url),
  'POST /documents/versions': async ({ sql, userId, body }) =>
    nameDocumentVersion(sql, userId, await body()),
  'PATCH /documents/versions': async ({ sql, userId, body }) =>
    renameDocumentVersion(sql, userId, await body()),
  'GET /documents': (context) =>
    getDocuments(context.sql, context.userId, context.url, documentDeps(context)),
  'POST /documents': async (context) =>
    createDocument(
      context.sql,
      context.userId,
      await context.body({ maxBytes: MAX_BODY_BYTES }),
      documentDeps(context),
      context.env,
    ),
  'PATCH /documents': async (context) => {
    const { sql, userId, env } = context;
    const body = await context.body({ maxBytes: MAX_BODY_BYTES });
    // A tag's icon and colour belong to the tag, not to one document.
    if (body?.kind === 'tag') return updateTagStyle(sql, userId, body);
    return updateDocument(sql, userId, body, documentDeps(context), env);
  },
  'DELETE /documents': async ({ sql, userId, env, body }) =>
    deleteDocument(sql, userId, await body({ maxBytes: MAX_BODY_BYTES }), env),

  'POST /tasks/image-upload': ({ request, sql, userId, env }) =>
    postImageUpload(request, { allowRequest, sql, userId, report: reportPlain(env) }, env.FILES),
  'GET /tasks/document-image-content': ({ url, sql, userId, env }) =>
    getDocumentImageContent(url, userId, sql, env),
  'GET /tasks/document-image': ({ url, sql, userId, env }) =>
    getDocumentImageUrl(url, userId, {
      issueSignedToken,
      presignUrl,
      sql,
      token: env.BLOB_READ_WRITE_TOKEN,
    }),
  'GET /tasks/daily-note-seed': ({ sql, userId }) => getDailyNoteSeed(sql, userId),
  'PUT /tasks/daily-note-seed': async ({ sql, userId, body }) =>
    putDailyNoteSeed(sql, userId, await body()),
};
