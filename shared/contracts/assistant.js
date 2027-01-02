import { z } from 'zod';
import { id, date, object } from './common.js';
import { preview, previewAction } from './mailRules.js';

const model = z.string();
const instruction = object({ instruction: z.string().min(1) });
const document = object({ title: z.string(), blocks: z.array(object({})) });
const recipient = object({
  to: z.string().optional(),
  subject: z.string().optional(),
  replyToMessageId: id.nullish(),
});
const draft = object({ subject: z.string(), text: z.string() });
const condition = object({ field: z.string(), operator: z.string(), value: z.string() });

export const aiCommandPlanRequest = instruction.extend({
  today: date.optional(),
  timeZone: z.string().optional(),
});
export const aiCommandPlan = object({
  plan: object({ title: z.string() }).and(
    z.union([
      object({ kind: z.literal('unsupported'), error: z.string() }),
      object({
        kind: z.literal('move_tasks'),
        requiresConfirmation: z.boolean(),
        summary: z.string(),
        toDate: z.union([date, z.literal('someday')]).nullable(),
        tasks: z.array(object({ id: z.string(), content: z.string(), dueDate: date.nullable() })),
      }),
      object({
        kind: z.literal('find_invoices'),
        requiresConfirmation: z.boolean(),
        summary: z.string(),
        invoices: z.array(object({ id: z.string(), subject: z.string() })),
        searchQuery: z.string(),
      }),
      object({
        kind: z.literal('schedule_event'),
        requiresConfirmation: z.boolean(),
        summary: z.string(),
        event: object({
          title: z.string(),
          date,
          start: z.string(),
          duration: z.number(),
        }).nullable(),
        alternatives: z.array(object({ date, start: z.string() })),
      }),
      object({
        kind: z.literal('create_document'),
        requiresConfirmation: z.boolean(),
        summary: z.string(),
        sourceMessageCount: z.number(),
        document,
      }),
      object({
        kind: z.literal('create_task'),
        requiresConfirmation: z.boolean(),
        summary: z.string(),
        task: object({ content: z.string(), priority: z.number() }),
      }),
      object({
        kind: z.literal('search'),
        requiresConfirmation: z.boolean(),
        summary: z.string(),
        query: z.string(),
      }),
    ]),
  ),
  model,
});

export const aiComposeRequest = instruction.extend({
  ...recipient.shape,
  mode: z.enum(['draft', 'snippet']).optional(),
  existingText: z.string().optional(),
  tone: z.string().optional(),
});
export const aiCompose = z.union([
  object({ draft, model }),
  object({ snippet: object({ name: z.string(), text: z.string() }), model }),
]);

export const aiComposeSuggestRequest = recipient.extend({ text: z.string() });
export const aiComposeSuggest = object({ suggestion: z.string() });

export const aiDocumentRequest = instruction;
export const aiDocument = object({ document, model });

export const aiDocumentChatRequest = instruction.extend({
  document: document.extend({ id }).nullish(),
  conversationId: id.nullish(),
  history: z
    .array(object({ role: z.enum(['user', 'assistant']), content: z.string() }))
    .max(12)
    .optional(),
  includeFiles: z.boolean().optional(),
});
export const aiDocumentChat = object({
  reply: z.string(),
  proposal: document.extend({ preview: z.string() }).nullable(),
  model,
  sources: z.array(object({ name: z.string(), status: z.string() })).optional(),
  moreFilesSkipped: z.boolean().optional(),
});

export const aiMeetingFollowThroughRequest = object({
  document: document.extend({ id }),
  today: date,
});
export const aiMeetingFollowThrough = object({
  tasks: z.array(
    object({
      title: z.string(),
      owner: z.string().nullable(),
      mine: z.boolean(),
      dueDate: date.nullable(),
    }),
  ),
  decisions: z.array(z.string()),
  emails: z.array(object({ to: z.array(z.string()), subject: z.string(), body: z.string() })),
});

export const aiReplyCoverageRequest = object({ replyToMessageId: id, text: z.string() });
export const aiReplyCoverage = object({ unanswered: z.array(z.string()) });
export const aiRuleDraft = object({
  draft: object({
    name: z.string(),
    kind: z.string(),
    prompt: z.string().nullable(),
    actions: z.array(object({ type: z.string() })),
    match_type: z.string(),
    conditions: z.array(condition),
  }),
  model,
});

export const aiRulePreviewRequest = object({
  prompt: z.string(),
  kind: z.literal('ai'),
  conditions: z.array(condition).max(0).optional(),
  after: z.string().nullish(),
}).and(previewAction);
export const aiRulePreview = preview.extend({ checked: z.number() });

export const aiSummarizeRequest = object({ id });
export const aiSummarize = object({
  summary: z.string(),
  threadId: id,
  latestMessageId: id,
  messageCount: z.number(),
  model,
});
