import { z } from 'zod';
import { id, object } from './common.js';

const views = object({
  revision: z.number().int(),
  views: z.array(
    object({
      id,
      name: z.string(),
      scope: z.string().optional(),
      folder: z.string().optional(),
      query: z.string(),
    }),
  ),
});
const ref = object({ kind: z.string(), id: z.string() });
const space = object({ id, title: z.string(), icon: z.string() });
const input = object({ title: z.string(), icon: z.string(), items: z.array(ref) });
const revision = z.number().int();
const detail = space.extend({
  revision,
  items: z.array(ref.extend({ title: z.string(), unavailable: z.boolean(), meta: object({}) })),
});

export const savedViews = views;
export const askRequest = object({ question: z.string() });
export const ask = object({
  answer: z.string(),
  sources: z.array(object({ id, subject: z.string().nullable(), from_name: z.string() })),
});
export const chatRequest = object({
  messages: z.array(object({ role: z.string(), content: z.string().nullable() })),
  timeZone: z.string().optional(),
});
export const spacesList = object({ spaces: z.array(space.extend({ count: z.number() })) });
export const spacesGet = detail;

export const spacesCreateRequest = input;

export const spacesUpdateRequest = input.extend({ revision });

export const spacesDeleteRequest = object({ revision });
export const spacesDelete = object({ id });

export const spacesAskRequest = object({ question: z.string(), revision });
export const spacesAsk = object({ answer: z.string(), sources: z.array(ref) });
