import { z } from 'zod';
import { id, timestamp, object } from './common.js';

const trigger = z.union([
  object({ type: z.literal('cron'), expression: z.string(), timeZone: z.string() }),
  object({
    type: z.literal('event'),
    event: z.literal('email_received'),
    timeZone: z.string(),
    from: z.string().optional(),
    subject: z.string().optional(),
    label: z.string().optional(),
  }),
  object({
    type: z.literal('event'),
    event: z.literal('automation_succeeded'),
    timeZone: z.string(),
    sourceAutomationId: id,
  }),
]);
const input = object({
  name: z.string(),
  instruction: z.string(),
  trigger: z.union([
    trigger,
    object({
      type: z.literal('schedule'),
      time: z.string(),
      days: z.array(z.string()),
      timeZone: z.string(),
    }),
    object({
      type: z.literal('interval'),
      intervalHours: z.number(),
      startHour: z.number(),
      endHour: z.number(),
      days: z.array(z.string()),
      timeZone: z.string(),
    }),
  ]),
  enabled: z.boolean().optional(),
  mcpServers: z.array(z.string()).optional(),
  useCookieMcp: z.boolean().optional(),
});
const automation = object({
  id,
  name: z.string(),
  handler: z.string(),
  instruction: z.string().nullable(),
  trigger,
  enabled: z.boolean(),
  nextRunAt: timestamp.nullable(),
  createdAt: timestamp,
  system: z.boolean(),
  mcpServers: z.array(z.string()),
  useCookieMcp: z.boolean(),
});
const run = object({
  automationId: id.nullable(),
  automationName: z.string(),
  trigger: z.string(),
  status: z.string(),
  startedAt: timestamp,
  summary: z.string().nullable(),
});
const server = object({ server: z.string() });
const connection = server.extend({ name: z.string(), connected: z.boolean() });
const details = object({
  connection: connection.extend({
    configured: z.boolean(),
    auth: z.string(),
    tools: z.array(object({ name: z.string() })).nullable(),
  }),
});

export const automationsList = object({ automations: z.array(automation) });

export const automationsCreateRequest = input;
export const automationsCreate = object({ automation });

export const automationsUpdateRequest = input.partial().extend({ id });

export const automationIdRequest = object({ id });
export const automationsRun = object({ run: run.extend({ id }) });

export const automationsDryRunRequest = z.union([
  object({ id }),
  input.partial().required({ instruction: true, trigger: true }),
]);
export const automationsDryRun = object({ run: run.extend({ dryRun: z.literal(true) }) });
export const automationRunsList = object({
  runs: z.array(run.extend({ id, finishedAt: timestamp.nullable(), model: z.string().nullable() })),
});
export const mcpConnectionsList = object({ connections: z.array(connection) });
export const mcpConnectionsGet = details;

export const mcpConnectionsSaveRequest = server.extend({ token: z.string() });

export const serverRequest = server;

export const mcpConnectionsCustomCreateRequest = object({
  name: z.string().optional(),
  url: z.string(),
});
export const mcpConnectionsOauthStart = object({ authorizationUrl: z.string() });

export const mcpConnectionsOauthFinishRequest = object({ state: z.string(), code: z.string() });
