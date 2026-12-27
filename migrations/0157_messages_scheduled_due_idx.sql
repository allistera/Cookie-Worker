-- Partial index matching the Inbox scheduled_for <= now() branch in
-- workers/cookie-web-emails/src/emails.js (ORDER BY scheduled_for DESC, id DESC).
--
-- DEPLOY NOTE: messages takes writes continuously. If messages is large,
-- build this index outside a transaction with CREATE INDEX CONCURRENTLY first
-- (see migrate.sh); the IF NOT EXISTS statement below is then a no-op.
BEGIN;

CREATE INDEX IF NOT EXISTS messages_scheduled_due_idx
  ON public.messages (user_id, scheduled_for DESC, id DESC)
  WHERE NOT is_deleted AND NOT is_archived AND NOT is_sent AND scheduled_for IS NOT NULL;

COMMIT;
