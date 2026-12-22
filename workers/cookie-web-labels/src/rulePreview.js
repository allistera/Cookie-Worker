import {
  previewJson,
  previewMessage,
  previewOptions,
  previewPage,
} from '../../../shared/rulePreview.js';
import { ownsRuleActionTargets } from '../../../shared/ruleActionTargets.js';
import { normalizeConditions } from './labelRules.js';

// SQL counterpart of mail-app-ingest/src/rules.js. Compare literal strings,
// including %, _ and backslashes, so the database can count the whole
// mailbox without loading message bodies into Worker memory. The database
// tests exercise each operator against the delivery matcher.
/** @param {import('postgres').Sql} sql @param {string} field */
function fieldValue(sql, field) {
  switch (field) {
    case 'from':
      return sql`concat_ws(' ', nullif(m.from_name,''), nullif(m.from_address,''))`;
    case 'to':
      return sql`coalesce((SELECT string_agg(concat_ws(' ', nullif(recipient->>'name',''), nullif(recipient->>'address','')), ', ' ORDER BY position)
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(m.recipients->'to')='array'
          THEN m.recipients->'to' ELSE '[]'::jsonb END) WITH ORDINALITY AS recipients(recipient,position)), '')`;
    case 'body':
      return sql`coalesce(m.body_text,'')`;
    default:
      return sql`coalesce(m.subject,'')`;
  }
}

/** @param {import('postgres').Sql} sql @param {{field:string,operator:string,value:string}} condition */
function predicate(sql, { field, operator, value }) {
  const text = sql`lower(${fieldValue(sql, field)})`;
  const needle = sql`lower(${value}::text)`;
  switch (operator) {
    case 'equals':
      return sql`${text} = ${needle}`;
    case 'starts_with':
      return sql`starts_with(${text}, ${needle})`;
    case 'ends_with':
      return sql`right(${text}, length(${needle})) = ${needle}`;
    default:
      return sql`strpos(${text}, ${needle}) > 0`;
  }
}

/** @param {import('postgres').Sql} sql @param {string} userId @param {any} body */
export async function previewRule(sql, userId, body) {
  const options = previewOptions(body);
  const conditions = normalizeConditions(body?.conditions);
  if (
    !options ||
    !conditions ||
    body.kind !== 'conditions' ||
    body.prompt ||
    !['all', 'any'].includes(body.match_type)
  )
    return previewJson({ error: 'Choose an action and valid rule conditions.' }, 400);
  if (!(await ownsRuleActionTargets(sql, userId, options.actions)))
    return previewJson({ error: 'Label not found.' }, 404);
  const join = body.match_type === 'any' ? sql`OR` : sql`AND`;
  const filter = conditions
    .map((c) => predicate(sql, c))
    .reduce((left, right) => sql`${left} ${join} ${right}`);
  const { rows, nextCursor } = await previewPage(sql, userId, options, filter, 20);
  return previewJson({
    matches: rows.map(previewMessage),
    nextCursor,
    ...(options.after
      ? {}
      : { total: Number(rows[0]?.total ?? 0), affected: Number(rows[0]?.affected ?? 0) }),
  });
}
