-- Email Expiry: verification codes, promotions and other short-lived mail are
-- deleted on the schedule the owner sets in Settings.
--
-- mail-app-ingest's classifier sets message_ai.expiry_type on new mail. It is
-- NULL for mail that is not short-lived, mail the model was unsure of, and all
-- mail classified before this migration. messages.is_kept is the reader's
-- Keep button: the message never expires.
--
-- message_expires_at() is the one definition of when a message is deleted.
-- The reader's notice (cookie-web-messages) and the deletion sweep
-- (mail-app-ingest) both call it, so they cannot disagree. NULL means never.
-- The settings live in users.prefs.emailExpiry, written by cookie-web-emails:
--   { "<type>": { "enabled", "days", "enabledAt", "daysChangedAt" } }
-- with the two times in epoch seconds.
--
-- Apply it before deploying cookie-web-messages and mail-app-ingest from the
-- same change, since both name what it adds.
BEGIN;

ALTER TABLE public.message_ai
  ADD COLUMN expiry_type text CHECK (expiry_type IN ('code', 'promotion', 'other'));
ALTER TABLE public.messages
  ADD COLUMN is_kept boolean NOT NULL DEFAULT false;

CREATE INDEX message_ai_expiry_idx ON public.message_ai (message_id)
  WHERE expiry_type IS NOT NULL;

CREATE FUNCTION public.message_expires_at(p_message_id uuid)
RETURNS timestamptz LANGUAGE sql STABLE SET search_path = pg_catalog, public AS $$
  SELECT GREATEST(
           mail.arrived_at + make_interval(days => setting.days),
           -- A day's notice when the days were changed or the mail was
           -- classified late, so nothing goes before its notice could be seen.
           setting.days_changed_at + interval '1 day',
           mail.processed_at + interval '1 day'
         )
  FROM (
    SELECT m.id, m.thread_id, m.user_id, ai.processed_at,
           COALESCE(m.released_at, m.created_at) AS arrived_at,
           u.prefs -> 'emailExpiry' -> ai.expiry_type AS pref
    FROM public.messages m
    JOIN public.message_ai ai ON ai.message_id = m.id
    JOIN public.users u ON u.id = m.user_id
    WHERE m.id = p_message_id
      AND ai.expiry_type IS NOT NULL
      AND ai.spam_verdict IS DISTINCT FROM 'spam'
      AND m.screening_status = 'allowed'
      AND m.scheduled_for IS NULL
      AND NOT m.is_kept AND NOT m.is_starred AND NOT m.is_sent AND NOT m.is_deleted
  ) mail
  -- CASE, so a malformed preference reads as unset instead of failing the
  -- cast, and with it the whole sweep.
  CROSS JOIN LATERAL (
    SELECT
      mail.pref -> 'enabled' = 'true'::jsonb AS enabled,
      CASE WHEN jsonb_typeof(mail.pref -> 'days') = 'number'
           THEN LEAST(365, GREATEST(1, floor((mail.pref ->> 'days')::numeric)))::int
      END AS days,
      CASE WHEN jsonb_typeof(mail.pref -> 'enabledAt') = 'number'
           THEN to_timestamp((mail.pref ->> 'enabledAt')::double precision)
      END AS enabled_at,
      CASE WHEN jsonb_typeof(mail.pref -> 'daysChangedAt') = 'number'
           THEN to_timestamp((mail.pref ->> 'daysChangedAt')::double precision)
      END AS days_changed_at
  ) setting
  WHERE setting.enabled
    AND setting.days IS NOT NULL
    AND mail.arrived_at >= setting.enabled_at
    -- A conversation the owner wrote in, or is writing in.
    AND NOT EXISTS (
      SELECT 1 FROM public.messages sent
      WHERE sent.thread_id = mail.thread_id AND sent.user_id = mail.user_id AND sent.is_sent
    )
    AND NOT EXISTS (SELECT 1 FROM public.drafts d WHERE d.reply_to_message_id = mail.id)
    AND NOT EXISTS (SELECT 1 FROM public.scheduled_sends s WHERE s.reply_to_message_id = mail.id)
    AND NOT EXISTS (SELECT 1 FROM public.private_notes n WHERE n.thread_id = mail.thread_id)
    AND NOT EXISTS (
      SELECT 1 FROM public.private_notes n
      JOIN public.messages noted ON noted.id = n.message_id
      WHERE noted.thread_id = mail.thread_id
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.message_labels ml
      JOIN public.labels l ON l.id = ml.label_id
      WHERE ml.message_id = mail.id AND l.name = 'Paper Trail' AND l.kind = 'system'
    );
$$;
REVOKE ALL ON FUNCTION public.message_expires_at(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.message_expires_at(uuid) TO service_role;

COMMIT;
