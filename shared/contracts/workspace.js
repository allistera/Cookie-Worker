import { z } from 'zod';
import { id, timestamp, object } from './common.js';
import { documentsWorkspace, documentDetail } from './documents.js';

const folder = documentsWorkspace.shape.folders.element;
const blocks = documentDetail.shape.document.shape.blocks;
const templateSummary = object({
  id,
  title: z.string(),
  emoji: z.string(),
  created_at: timestamp,
  updated_at: timestamp,
});
const template = templateSummary.extend({ blocks });
const create = object({
  kind: z.literal('document'),
  title: z.string().optional(),
  emoji: z.string().optional(),
  folderId: id.nullish(),
  templateId: id.nullish(),
  blocks: blocks.optional(),
  tags: z.array(z.string()).optional(),
});
const folderInput = object({
  kind: z.literal('folder'),
  title: z.string(),
  parentId: id.nullish(),
  emoji: z.string().optional(),
});
const templateInput = object({
  kind: z.literal('template'),
  title: z.string(),
  blocks: blocks.optional(),
  emoji: z.string().optional(),
});
const tag = object({ name: z.string(), icon: z.string().nullable(), color: z.string().nullable() });
const file = object({
  id,
  folder_id: id.nullable(),
  name: z.string(),
  mime_type: z.string(),
  source_email: z
    .union([
      object({ deleted: z.literal(true) }),
      object({
        message_id: id,
        subject: z.string().nullable(),
        from_address: z.string().nullable(),
      }),
    ])
    .nullish(),
  size_bytes: z.union([z.string(), z.number()]),
  created_at: timestamp,
  updated_at: timestamp,
});
const type = z.enum(['email', 'document', 'task', 'project', 'file', 'event']);
const reference = object({ id, type });

export const documentsCreateRequest = create;
export const documentsTemplates = object({ templates: z.array(templateSummary) });
export const documentsTemplate = object({ template });

export const documentsFolderCreateRequest = folderInput;
export const documentsFolderCreate = object({ folder });

export const documentsFolderUpdateRequest = folderInput
  .partial()
  .required({ kind: true })
  .extend({ id });

export const documentsTemplateCreateRequest = templateInput;

export const documentsTemplateUpdateRequest = templateInput
  .partial()
  .required({ kind: true })
  .extend({ id });

export const documentsTagUpdateRequest = tag
  .partial()
  .required({ name: true })
  .extend({ kind: z.literal('tag') });
export const documentsTagUpdate = object({ tag });

export const documentsDeleteRequest = object({
  kind: z.enum(['document', 'folder', 'template']).optional(),
  id,
});

export const documentsVersionsNameRequest = object({ document: id, name: z.string() });

export const documentsVersionsRenameRequest = object({ id, name: z.string().nullable() });

export const documentsVersionsRestoreRequest = object({ id });
export const tasksDailyNoteSeed = object({ blocks });
export const tasksImageUpload = object({ url: z.string() });
export const filesList = object({ files: z.array(file), truncated: z.boolean() });
export const filesUpload = object({ file });

export const filesUpdateRequest = z.union([
  object({ name: z.string() }),
  object({ folder: id.nullable() }),
]);
export const recycleBinList = object({
  items: z.array(reference.extend({ title: z.string(), deletedAt: timestamp })),
  counts: object({
    all: z.number(),
    email: z.number(),
    document: z.number(),
    task: z.number(),
    project: z.number(),
    file: z.number(),
    event: z.number(),
  }),
  retentionDays: z.number(),
});
export const recycleBinRestoreRequest = reference;
export const recycleBinRestore = object({
  restored: reference.extend({
    title: z.string(),
    destination: z.string(),
    fallback: z.string().nullable(),
  }),
});
export const recycleBinDeleteRequest = z.union([reference, object({ empty: z.literal(true) })]);
export const recycleBinDelete = object({ deleted: z.number() });
