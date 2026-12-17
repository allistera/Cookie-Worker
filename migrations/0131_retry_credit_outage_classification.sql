-- OpenAI refused every request for about 40 minutes on 2026-12-01 because the
-- account had no credit (Sentry COOKIE-WEB-22). Each message that arrived then
-- used up its three classification attempts and was left out of the inbox.
-- Give those messages their attempts back, so the recovery cron classifies them.
BEGIN;

UPDATE public.message_ai
SET enrichment_attempts = 0
WHERE status = 'failed'
  AND error_code = 'enrichment_failed'
  AND updated_at >= '2026-12-01T16:30:00Z'
  AND updated_at < '2026-12-01T17:30:00Z';

COMMIT;
