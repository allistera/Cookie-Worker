import { allowRequest } from '../../../shared/rate-limit.js';

// Shared by classification (one slot per enrichment run, however many
// transient retries it makes) and reply generation across new-mail and
// recovery jobs; ordinary delivery never spends this budget.
const INBOUND_AI_LIMIT = { limit: 200, windowMs: 24 * 60 * 60 * 1000 };

export class InboundAiQuotaExceeded extends Error {
  constructor() {
    super('Inbound AI budget exhausted');
  }
}

/** @param {import('postgres').Sql} sql @param {string} userId */
export async function claimInboundAiRequest(sql, userId) {
  if (!userId || !(await allowRequest(sql, userId, 'inbound-ai', INBOUND_AI_LIMIT))) {
    throw new InboundAiQuotaExceeded();
  }
}

/**
 * Gives back the slot of a run OpenAI turned away. It cost nothing, and without
 * this an outage would spend the day's budget on retries and leave mail waiting
 * after OpenAI is back. The count stays above zero, which the table requires.
 *
 * @param {import('postgres').Sql} sql @param {string} userId
 */
export async function returnInboundAiRequest(sql, userId) {
  await sql`
    UPDATE api_rate_limits SET request_count = request_count - 1, updated_at = now()
    WHERE user_id = ${userId} AND scope = 'inbound-ai' AND request_count > 1
  `;
}
