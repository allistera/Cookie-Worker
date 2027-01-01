// cookie-web-tasks: /documents (workspace list, one document, page and meta
// views; create and update), /documents/versions and /documents/links.
//
// documents.content_updated_at and content_source are not on the wire: the
// Worker uses them to decide when to snapshot a version. A client sees the
// writer only as a version's `source`, and names its own as the PATCH body's
// `source`.
import { z } from 'zod';
import { date, id, nextCursor, object, timestamp } from './common.js';

/** Editor blocks: the editor's own format, which the Worker sanitises but does not define. */
const blocks = z.array(object({}));

/**
 * A document's tabs in order; empty for a document without tabs, whose
 * `blocks` are its whole body. With tabs, `blocks` is the first root tab's.
 */
const tabs = z.array(
  object({ id: z.string(), parentId: z.string().nullable(), title: z.string(), blocks }),
);

const property = object({
  id: z.string(),
  name: z.string(),
  type: z.enum(['text', 'number', 'date', 'checkbox', 'list']),
  value: z.unknown(),
});

/** A hex colour such as #1a73e8, or null. */
const color = z.string().nullable();

const folder = object({
  id,
  parent_id: id.nullable(),
  title: z.string(),
  emoji: z.string(),
  created_at: timestamp,
});

/** A document in a list: never its blocks. */
const documentSummaryFields = {
  id,
  folder_id: id.nullable(),
  title: z.string(),
  emoji: z.string(),
  starred: z.boolean(),
  tags: z.array(z.string()),
  color,
  created_at: timestamp,
  updated_at: timestamp,
};

const documentSummary = object(documentSummaryFields);

/** What PATCH returns: the summary and properties, not the blocks it was sent. */
const updatedDocument = object({ ...documentSummaryFields, properties: z.array(property) });

const fullDocument = object({ ...updatedDocument.shape, blocks });

/** GET /documents — the workspace, at most 500 summaries; `truncated` when more exist. */
export const documentsWorkspace = object({
  folders: z.array(folder),
  documents: z.array(documentSummary),
  truncated: z.boolean(),
});

/** GET /documents?id= — one document with its blocks and tabs. */
export const documentDetail = object({ document: object({ ...fullDocument.shape, tabs }) });

/** GET /documents?view=page — newest first, 100 a page. */
export const documentsPage = object({ documents: z.array(documentSummary), nextCursor });

/** GET /documents?view=meta — navigation metadata, or `unchanged` for the version held. */
export const documentsMeta = z.union([
  object({ unchanged: z.literal(true), version: z.string() }),
  object({
    folders: z.array(folder),
    tags: z.array(object({ name: z.string(), count: z.number().int() })),
    tagStyles: z.array(object({ name: z.string(), icon: z.string().nullable(), color })),
    counts: object({ total: z.number().int(), starred: z.number().int() }),
    version: z.string(),
  }),
]);

/** GET /documents?q= — search results in the workspace list's row shape. */
export const documentsSearch = object({ documents: z.array(documentSummary) });

/** POST /documents with kind 'document' (201). */
export const documentCreated = object({ document: fullDocument });

/**
 * PATCH /documents for a document. `previousUpdatedAt` is the updated_at the
 * write replaced: a client holding any other version has stale content, even
 * though its own PATCH (a star or a move, sent without updatedAt) succeeded.
 */
export const documentUpdated = object({
  document: updatedDocument,
  previousUpdatedAt: timestamp,
});

/** PATCH /documents body for a document (no `kind`). */
export const documentUpdateRequest = object({
  id,
  title: z.string().optional(),
  emoji: z.string().optional(),
  starred: z.boolean().optional(),
  folderId: id.nullable().optional(),
  // With tabs, the Worker works `blocks` out from them and ignores any sent.
  // Blocks alone replace the first tab.
  blocks: blocks.optional(),
  tabs: tabs.optional(),
  tags: z.array(z.string()).optional(),
  properties: z.array(property).optional(),
  color: color.optional(),
  // The updated_at the client holds: a newer one on the server is a 409.
  updatedAt: z.string().optional(),
  // Who wrote it; the Cookie connector is decided by the Worker.
  source: z.enum(['you', 'ai']).optional(),
});

const versionFields = {
  id,
  title: z.string(),
  emoji: z.string(),
  color,
  source: z.enum(['you', 'ai', 'connector', 'restore']),
  name: z.string().nullable(),
  edited_at: timestamp,
};

/** GET /documents/versions?document= — newest first, without blocks. */
export const documentVersionsList = object({ versions: z.array(object(versionFields)) });

/** GET /documents/versions?id= — one version with its blocks and tabs. */
export const documentVersionDetail = object({
  version: object({ ...versionFields, blocks, tabs }),
});

/** POST /documents/versions (201) and PATCH /documents/versions. */
export const documentVersionSaved = object({ version: object(versionFields) });

/** POST /documents/versions/restore — the document as restored, with its blocks and tabs. */
export const documentVersionRestored = object({
  document: object({ ...fullDocument.shape, tabs }),
});

/** GET /documents/related?document= — ranked suggestions, without document bodies. */
export const relatedDocuments = object({
  suggestions: z
    .array(
      object({
        documentId: id,
        title: z.string(),
        emoji: z.string(),
        sharedTags: z.array(z.string()).max(2),
        sharedTerms: z.array(z.string()).max(3),
        sharedTarget: z.enum(['document', 'email', 'task', 'event']).nullable(),
      }),
    )
    .max(5),
});

/** GET /documents/links?type=&id= — documents that link to a target. */
export const documentMentions = object({
  mentions: z.array(
    object({ documentId: id, title: z.string(), emoji: z.string(), updatedAt: timestamp }),
  ),
});

/** GET /documents/links?document= — what a document links to. */
export const documentOutgoingLinks = object({
  links: z.array(
    object({
      type: z.enum(['document', 'email', 'task', 'event']),
      // Not always a uuid: events can be `google:…` or `<uuid>:<date>`.
      id: z.string(),
      date: date.nullable(),
      exists: z.boolean(),
      projectId: id.nullable(),
    }),
  ),
});
