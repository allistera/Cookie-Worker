import * as z from 'zod';
import { READ_ONLY, UNTRUSTED } from './common.js';

const id = z.string().uuid();
const STATUS = /** @type {const} */ (['open', 'completed', 'dismissed']);

const commitment = z
  .object({
    id: z.string(),
    status: z.enum(STATUS),
    quote: z.string(),
    dueOn: z.string().nullable(),
    autoCompleted: z.boolean().optional(),
    taskId: z.string().nullable().optional(),
    message: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

/** @type {import('./types.js').ToolDefinition[]} */
export const tools = [
  {
    name: 'cookie_list_commitments',
    title: 'List commitments',
    description:
      'Lists promises and follow-up commitments extracted from the owner’s email, open ones first, ' +
      'with the quoted promise, due date, linked task id (if any) and source message. ' +
      UNTRUSTED,
    inputSchema: z.object({
      status: z
        .enum(['all', ...STATUS])
        .default('all')
        .describe('Filter by status ("open", "completed", "dismissed", or "all")'),
      limit: z.number().int().min(1).max(500).default(100),
    }),
    outputSchema: z.object({
      commitments: z.array(commitment),
      total: z.number(),
    }),
    annotations: READ_ONLY,
    async run({ status, limit }, api) {
      const body = await api.messages.get('/messages/commitments');
      const all = body.commitments ?? [];
      const filtered =
        status === 'all' ? all : all.filter((/** @type {any} */ row) => row.status === status);
      return { commitments: filtered.slice(0, limit), total: filtered.length };
    },
  },
  {
    name: 'cookie_update_commitment',
    title: 'Update a commitment',
    description:
      'Marks a commitment as completed, dismissed, or open again. Pass the id from cookie_list_commitments.',
    inputSchema: z.object({
      id: id.describe('Commitment id'),
      status: z.enum(STATUS).describe('New status: "open", "completed", or "dismissed"'),
    }),
    outputSchema: z.object({
      id: z.string(),
      status: z.enum(STATUS),
    }),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async run({ id: commitmentId, status }, api) {
      const body = await api.messages.patch('/messages/commitments', {
        id: commitmentId,
        status,
      });
      return { id: body.id, status: body.status };
    },
  },
  {
    name: 'cookie_refresh_commitments',
    title: 'Scan mail for commitments',
    description:
      'Scans recent emails with AI to extract new commitments and auto-complete ones already ' +
      'fulfilled in later replies. Returns how many messages were checked and whether more remain.',
    inputSchema: z.object({}),
    outputSchema: z.object({
      checked: z.number(),
      more: z.boolean(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async run(_args, api) {
      const body = await api.messages.post('/messages/commitments');
      return { checked: Number(body.checked ?? 0), more: Boolean(body.more) };
    },
  },
];
