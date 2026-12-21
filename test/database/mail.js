// A small mailbox for the contract suites: one conversation with a reply,
// labels, a category, an attachment and AI enrichment, a promotion with an
// expiry date, and a bare message, so
// every nullable column of a mail row is exercised with a value and without.
import { insertMessage, insertThread } from './fixtures.js';

const DAY = 86_400_000;

/**
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 */
export async function seedMailbox(sql, userId) {
  await sql`UPDATE users SET prefs = ${sql.json({
    emailExpiry: {
      promotion: {
        enabled: true,
        days: 14,
        enabledAt: (Date.now() - 100 * DAY) / 1000,
        daysChangedAt: (Date.now() - 100 * DAY) / 1000,
      },
    },
  })} WHERE id = ${userId}`;
  const thread = await insertThread(sql, { user_id: userId, ai_summary: 'A short summary.' });
  const [category] = await sql`
    INSERT INTO email_categories (user_id, name, color) VALUES (${userId}, 'Receipts', '#1a73e8')
    RETURNING id`;
  const [label] = await sql`
    INSERT INTO labels (user_id, name, color) VALUES (${userId}, 'Travel', '#e8711a') RETURNING id`;
  const received = await insertMessage(sql, {
    user_id: userId,
    thread_id: thread,
    from_name: 'Ada Lovelace',
    from_address: 'ada@example.com',
    recipients: sql.json({ to: [{ name: 'Me', address: 'me@example.com' }], cc: [] }),
    subject: 'Train tickets',
    snippet: 'Your tickets are attached',
    body_text: 'Your tickets are attached.',
    body_html: '<p>Your tickets are attached.</p>',
    sent_at: new Date(Date.now() - 2 * DAY),
    created_at: new Date(Date.now() - 2 * DAY),
    category_id: category.id,
    headers: sql.json([
      { key: 'List-Unsubscribe', value: '<https://example.com/u>, <mailto:u@example.com>' },
      { key: 'List-Unsubscribe-Post', value: 'List-Unsubscribe=One-Click' },
    ]),
  });
  const reply = await insertMessage(sql, {
    user_id: userId,
    thread_id: thread,
    from_address: 'me@example.com',
    recipients: sql.json({ to: [{ address: 'ada@example.com' }] }),
    subject: 'Re: Train tickets',
    is_sent: true,
    is_unread: false,
    sent_at: new Date(Date.now() - DAY),
  });
  await sql`UPDATE threads SET ai_summary_message_id = ${reply} WHERE id = ${thread}`;
  await sql`INSERT INTO message_ai (message_id, status, spam_verdict, priority, preview, expiry_type, processed_at)
    VALUES (${received}, 'completed', 'inbox', 'high', 'Tickets for Friday', 'promotion',
            ${new Date(Date.now() - 2 * DAY)})`;
  // A promotion nobody answered: Email Expiry gives it a date.
  const promotion = await insertMessage(sql, {
    user_id: userId,
    thread_id: await insertThread(sql, { user_id: userId }),
    subject: 'Sale ends soon',
    sent_at: new Date(Date.now() - 3 * DAY),
    created_at: new Date(Date.now() - 3 * DAY),
    expiry_armed_at: new Date(Date.now() - 3 * DAY),
  });
  await sql`INSERT INTO message_ai (message_id, status, spam_verdict, expiry_type, processed_at)
    VALUES (${promotion}, 'completed', 'inbox', 'promotion', ${new Date(Date.now() - 3 * DAY)})`;
  await sql`INSERT INTO message_labels (message_id, label_id) VALUES (${received}, ${label.id})`;
  await sql`INSERT INTO attachments (message_id, filename, content_type, size_bytes, blob_url)
    VALUES (${received}, 'tickets.pdf', 'application/pdf', 1234, 'https://blob.example/tickets.pdf')`;
  // A bare message: no AI row, no labels, nothing optional.
  const bare = await insertMessage(sql, {
    user_id: userId,
    thread_id: await insertThread(sql, { user_id: userId }),
  });
  return {
    thread: String(thread),
    received: String(received),
    reply: String(reply),
    promotion: String(promotion),
    bare: String(bare),
  };
}
