// Building blocks for the API contracts (see index.js). Values are described
// as they arrive at a client, after Response.json: a timestamptz becomes an
// ISO string, a Date-typed column too, and bigint columns built into JSON in
// SQL stay numbers.
import { z } from 'zod';

/** A Postgres uuid. Loose on version and variant: ids in fixtures need not be v4. */
export const id = z.guid();

/** A timestamptz on the wire: ISO 8601 in UTC, any sub-second precision. */
export const timestamp = z.iso.datetime();

/** A calendar date, YYYY-MM-DD. */
export const date = z.iso.date();

/** A wall-clock time, HH:MM. */
export const clock = z.string().regex(/^\d{2}:\d{2}$/);

/** An opaque pagination cursor, or null on the last page. */
export const nextCursor = z.string().nullable();

/** Every 4xx/5xx body these Workers return. */
export const errorBody = z.looseObject({ error: z.string() });

/**
 * An object that accepts keys it does not name: a client ignores them, and
 * the Worker may add fields without breaking anyone.
 */
export const object = z.looseObject;

export const smartSnooze = z.union([
  object({ kind: z.literal('reply'), target: z.string() }),
  object({ kind: z.literal('task'), target: id, title: z.string().optional() }),
  object({
    kind: z.literal('event'),
    target: z.string(),
    timeZone: z.string(),
    title: z.string().optional(),
  }),
]);

/** A write that only acknowledges success. */
export const ok = object({ ok: z.literal(true) });

/** Shared liveness response. Local development has no deployed commit. */
export const health = object({ status: z.literal('ok'), commit: z.string().optional() });
