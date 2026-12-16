import { analyseCommitments, authoredText, mightPromise } from './commitmentAnalysis.js';

// The aliases are shared by extraction and display. Recheck at read time:
// screening or reporting spam must hide an already extracted promise too.
export function visibleMail(sql, userId) {
  return sql`m.user_id = ${userId} AND NOT m.is_deleted AND m.screening_status = 'allowed'
    AND coalesce(ai.spam_verdict, 'inbox') <> 'spam'`;
}

const PAGE = 120;
const MODEL_LIMIT = 24;
const CONTEXT_LIMIT = 48;

/** @param {import('postgres').Sql} sql @param {string} userId */
async function pendingMessages(sql, userId) {
  // Start with recently active conversations, but always read each one in
  // order, even when it spans several batches. Include archived mail.
  return sql`
    WITH pending AS (
      SELECT m.id, m.thread_id, m.created_at,
             max(m.created_at) OVER (PARTITION BY m.thread_id) AS latest
      FROM messages m
      LEFT JOIN message_ai ai ON ai.message_id = m.id
      WHERE ${visibleMail(sql, userId)}
        AND m.created_at >= now() - interval '30 days'
        AND NOT EXISTS (SELECT FROM commitment_scans s WHERE s.message_id = m.id)
    )
    SELECT m.id, m.thread_id, m.is_sent, m.sent_at,
           to_char(m.sent_at AT TIME ZONE 'Europe/London', 'YYYY-MM-DD') AS day,
           left(coalesce(nullif(m.body_text, ''), m.snippet, ''), 2400) AS body
    FROM pending p JOIN messages m ON m.id = p.id
    ORDER BY p.latest DESC, p.thread_id, p.created_at, m.sent_at, m.id
    LIMIT ${PAGE + 1}
  `;
}

/** @param {import('postgres').Sql} sql @param {string} userId @param {string[]} threads */
async function openPromises(sql, userId, threads) {
  return sql`
    SELECT m.id, m.thread_id, m.is_sent, m.sent_at,
           to_char(m.sent_at AT TIME ZONE 'Europe/London', 'YYYY-MM-DD') AS day,
           c.quote AS text, c.id AS open
    FROM commitments c
    JOIN messages m ON m.id = c.message_id
    LEFT JOIN message_ai ai ON ai.message_id = m.id
    WHERE c.user_id = ${userId} AND c.status = 'open'
      AND m.thread_id IN ${sql(threads)} AND ${visibleMail(sql, userId)}
    ORDER BY m.sent_at, c.id
  `;
}

/**
 * No transaction or lock during model inference. Write the scan markers
 * together with its results. Overlapping manual/scheduled runs must agree
 * on the input batch, otherwise the loser retries from fresh state next time.
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {string} apiKey
 * @param {string} model
 */
export async function scanCommitments(sql, userId, apiKey, model) {
  const pending = await pendingMessages(sql, userId);
  if (!pending.length) return { checked: 0, more: false };
  const known = await openPromises(sql, userId, [...new Set(pending.map((row) => row.thread_id))]);
  const active = new Set(known.map((row) => row.thread_id));
  const checked = [];
  const messages = [];
  for (const row of pending.slice(0, PAGE)) {
    const text = authoredText(row.body);
    if (text && (active.has(row.thread_id) || mightPromise(text))) {
      if (messages.length >= MODEL_LIMIT) break;
      active.add(row.thread_id);
      messages.push({ ...row, text });
    }
    checked.push(row.id);
  }
  const relevant = known
    .filter((item) => messages.some((row) => row.thread_id === item.thread_id))
    .slice(-CONTEXT_LIMIT);
  const changes = messages.length
    ? await analyseCommitments([...relevant, ...messages], apiKey, model)
    : [];

  await sql.begin(async (tx) => {
    const claimed = await tx`
      INSERT INTO commitment_scans (message_id)
      SELECT m.id FROM messages m LEFT JOIN message_ai ai ON ai.message_id = m.id
      WHERE m.id IN ${tx(checked)} AND ${visibleMail(tx, userId)}
      ORDER BY m.id ON CONFLICT DO NOTHING RETURNING message_id
    `;
    if (claimed.length !== checked.length) throw new Error('Commitment scan inputs changed');
    for (const change of changes) {
      if (change.id) {
        await tx`
          UPDATE commitments SET status = 'completed', completed_by = ${change.completedBy}, updated_at = now()
          WHERE user_id = ${userId} AND id = ${change.id} AND status = 'open'
        `;
      } else {
        await tx`
          INSERT INTO commitments (user_id,message_id,quote,due_on,status,completed_by)
          VALUES (${userId},${change.messageId},${change.quote},${change.dueOn},
                  ${change.completedBy ? 'completed' : 'open'},${change.completedBy})
          ON CONFLICT (message_id,quote) DO NOTHING
        `;
      }
    }
  });
  return { checked: checked.length, more: pending.length > checked.length };
}
