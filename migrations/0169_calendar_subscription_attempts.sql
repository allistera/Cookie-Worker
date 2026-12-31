-- 0169_calendar_subscription_attempts.sql
-- When a subscribed calendar feed was last tried in the background, whether or
-- not it worked. subscription_synced_at only moves on success, so feeds that
-- keep failing stayed the stalest and were always picked first, and the rest
-- were never refreshed.
--
-- Deploy: additive. Apply it before the cookie-web-calendar that reads it.
BEGIN;

ALTER TABLE public.calendars ADD COLUMN subscription_attempted_at timestamptz;

COMMIT;
