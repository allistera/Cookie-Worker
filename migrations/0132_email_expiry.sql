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
--
-- It is message_expiry_due(), the date the rules give, held back until the
-- message has been due to expire for a whole day without a break.
-- messages.expiry_armed_at records when that began: the sweep sets it on the
-- first tick that finds the message due to expire and clears it on the first
-- that does not. A message that stops being protected (a star, note or draft
-- reply removed, a snooze cancelled) therefore shows its notice for a day
-- before it goes, however old it is, whichever Worker made the change.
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
  ADD COLUMN is_kept boolean NOT NULL DEFAULT false,
  ADD COLUMN expiry_armed_at timestamptz,
  -- Set when Email Expiry deleted the message, so Keep can bring back that
  -- deletion and no other.
  ADD COLUMN expired_at timestamptz;

CREATE INDEX message_ai_expiry_idx ON public.message_ai (message_id)
  WHERE expiry_type IS NOT NULL;

-- expired_at marks a deletion as Email Expiry's only while it stands. However
-- the message comes back (Keep, a restore, the MCP server), the mark goes, so
-- a later deletion by the owner or by spam retention is never taken for one.
CREATE FUNCTION public.clear_message_expired_at() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  NEW.expired_at := NULL;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.clear_message_expired_at() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER messages_clear_expired_at BEFORE UPDATE OF is_deleted ON public.messages
  FOR EACH ROW WHEN (NOT NEW.is_deleted AND NEW.expired_at IS NOT NULL)
  EXECUTE FUNCTION public.clear_message_expired_at();

CREATE INDEX messages_expiry_armed_idx ON public.messages (expiry_armed_at)
  WHERE expiry_armed_at IS NOT NULL;

CREATE FUNCTION public.message_expiry_due(p_message_id uuid)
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
      -- Bounded like days: to_timestamp() raises on a number out of range.
      CASE WHEN jsonb_typeof(mail.pref -> 'enabledAt') = 'number'
            AND (mail.pref ->> 'enabledAt')::numeric BETWEEN 0 AND 32503680000
           THEN to_timestamp((mail.pref ->> 'enabledAt')::double precision)
      END AS enabled_at,
      CASE WHEN jsonb_typeof(mail.pref -> 'daysChangedAt') = 'number'
            AND (mail.pref ->> 'daysChangedAt')::numeric BETWEEN 0 AND 32503680000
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
    )
    -- Something Cookie is tracking for the owner hangs off this message.
    AND NOT EXISTS (
      SELECT 1 FROM public.commitments c WHERE c.message_id = mail.id AND c.status = 'open'
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.calendar_invitations i WHERE i.message_id = mail.id
    );
$$;

CREATE FUNCTION public.message_expires_at(p_message_id uuid)
RETURNS timestamptz LANGUAGE sql STABLE SET search_path = pg_catalog, public AS $$
  SELECT GREATEST(due.at, COALESCE(m.expiry_armed_at, now()) + interval '1 day')
  FROM public.messages m
  CROSS JOIN LATERAL (SELECT public.message_expiry_due(m.id) AS at) due
  WHERE m.id = p_message_id AND due.at IS NOT NULL;
$$;

REVOKE ALL ON FUNCTION public.message_expiry_due(uuid), public.message_expires_at(uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.message_expiry_due(uuid), public.message_expires_at(uuid)
  TO service_role;

-- Regenerate the inbox ping (0108) so a Keep reaches the owner's other open
-- tabs. expiry_armed_at is the sweep's own bookkeeping, like the index stamp,
-- and must not ping anyone.
DO $migration$
DECLARE
  new_columns text;
  old_columns text;
BEGIN
  SELECT string_agg(format('n.%I', attname), ', ' ORDER BY attnum),
         string_agg(format('o.%I', attname), ', ' ORDER BY attnum)
    INTO new_columns, old_columns
    FROM pg_catalog.pg_attribute
    WHERE attrelid = 'public.messages'::regclass AND attnum > 0 AND NOT attisdropped
      AND attname NOT IN ('search_indexed_at', 'expiry_armed_at', 'body_text', 'body_html');
  EXECUTE format($function$
    CREATE OR REPLACE FUNCTION public.notify_inbox_updated_statement()
    RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $body$
    DECLARE target_user uuid;
    BEGIN
      FOR target_user IN
        SELECT DISTINCT n.user_id FROM changed_new n JOIN changed_old o ON o.id = n.id
        WHERE CASE
          WHEN n.search_indexed_at IS NOT DISTINCT FROM o.search_indexed_at
            AND n.expiry_armed_at IS NOT DISTINCT FROM o.expiry_armed_at THEN true
          WHEN ROW(%s) IS DISTINCT FROM ROW(%s) THEN true
          WHEN n.body_text IS DISTINCT FROM o.body_text THEN true
          ELSE n.body_html IS DISTINCT FROM o.body_html
        END
      LOOP
        BEGIN
          PERFORM realtime.send(jsonb_build_object('op', TG_OP), 'inbox-changed',
            'inbox:' || target_user::text, true);
        EXCEPTION WHEN OTHERS THEN NULL;
        END;
      END LOOP;
      RETURN NULL;
    END;
    $body$;
  $function$, new_columns, old_columns);
END;
$migration$;

COMMIT;
