import {
  AI_MODEL,
  CLASSIFICATION_INPUT_CAP,
  classifyEmail,
  confidentRuleMatch,
} from '../../../shared/emailClassification.js';
import {
  previewJson,
  previewMessage,
  previewOptions,
  previewPage,
} from '../../../shared/rulePreview.js';
import { ownsRuleActionTargets } from '../../../shared/ruleActionTargets.js';

// One independent classification per email, in a small, explicitly requested
// batch. Never call enrichMessage: that pipeline writes labels and mail state.
const BATCH_SIZE = 5;

/**
 * @param {import('postgres').Sql} sql @param {string} userId @param {any} body
 * @param {{OPENAI_API_KEY:string}} env @param {() => Promise<Response | null>} claimQuota
 */
export async function handleRulePreview(sql, userId, body, env, claimQuota) {
  const options = previewOptions(body);
  const prompt = typeof body?.prompt === 'string' ? body.prompt.trim() : '';
  if (!options || body.kind !== 'ai' || !prompt || prompt.length > 500 || body.conditions?.length)
    return previewJson({ error: 'Choose an action and describe the mail to match.' }, 400);
  if (!(await ownsRuleActionTargets(sql, userId, options.actions)))
    return previewJson({ error: 'Label not found.' }, 404);

  const { rows, nextCursor } = await previewPage(
    sql,
    userId,
    options,
    sql`true`,
    BATCH_SIZE,
    CLASSIFICATION_INPUT_CAP,
  );
  if (!rows.length) return previewJson({ matches: [], checked: 0, nextCursor: null });
  const denied = await claimQuota();
  if (denied) return denied;

  const rule = { id: crypto.randomUUID(), prompt };
  try {
    const results = await Promise.all(
      rows.map(async (row) => {
        const record = { fromAddress: row.from_address, subject: row.subject, bodyText: row.body };
        const result = await classifyEmail(record, [], env.OPENAI_API_KEY, AI_MODEL, [rule]);
        if (!Array.isArray(result.rules)) throw new Error('Missing rule results');
        return result.rules.some(
          (match) => match?.id === rule.id && confidentRuleMatch(match.confidence),
        );
      }),
    );
    return previewJson({
      matches: rows.filter((_, i) => results[i]).map(previewMessage),
      checked: rows.length,
      nextCursor,
    });
  } catch {
    // Don't report a failed classification as a non-match or expose the prompt.
    return previewJson(
      { error: 'Cookie AI could not finish this preview. Please try again.' },
      502,
    );
  }
}
