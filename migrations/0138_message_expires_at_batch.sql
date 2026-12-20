-- Email Expiry: one set-based definition of when mail is deleted, so a list
-- page can show the date for all its rows in one pass.
--
-- 0132's message_expires_at(uuid) is a per-message SQL function that cannot be
-- inlined, and each call plans its own body and message_expiry_due's: about
-- 4-5 ms a row, ~200 ms for a 50-row inbox page of classified mail. The inbox
-- list (cookie-web-emails) and search results (cookie-web-search) now want the
-- date for every row, so the rule moves into functions that take a batch:
--
--   message_expiry_due_batch(user, ids)   the rules, unchanged from 0132's
--                                         message_expiry_due: when each
--                                         message is due, absent = never
--   message_expires_at_batch(user, ids)   that, held back until the message has
--                                         been due for a whole day (0132's
--                                         message_expires_at)
--
-- message_expiry_due(uuid) and message_expires_at(uuid) keep their names,
-- signatures and results but now delegate to the batch functions, so the sweep
-- (mail-app-ingest calls message_expiry_due) and the reader (cookie-web-messages
-- calls message_expires_at) share the one definition with the list. Nothing
-- is dropped: old Workers keep working while this is applied.
--
-- p_user_id scopes the batch to one owner, the way every list query already
-- is; the per-message wrappers look the owner up from the message.
--
-- None of the four functions has SET search_path, which 0132's did, and that
-- is deliberate: do not add it back. A function with a SET clause is opaque to
-- the planner; without one, the wrappers inline the batch functions and each
-- wrapper is a single plan the executor caches across rows. The sweep calls the
-- wrappers for up to 500 messages a tick, and with SET (or with the wrappers
-- nested the way 0132 nested them) every call re-planned its body, ~4 ms a row.
-- A plain SQL-string body would then be parsed at call time with the caller's
-- search_path, so a planted public.unnest(uuid[]) beats pg_catalog's and
-- changes the answer. These bodies are therefore SQL-standard (BEGIN ATOMIC),
-- which binds every function, operator and table at CREATE time and records
-- the dependencies; unnest is also written pg_catalog.unnest. Only service_role
-- can execute them. Supabase's function_search_path_mutable advisor may still
-- flag them; it checks for a SET clause and cannot see that the names are bound.
--
-- Deploy: the migration is additive and keeps every signature, so Workers
-- built before it keep working. Apply it before the cookie-web-emails and
-- cookie-web-search that name the batch function.
BEGIN;

CREATE FUNCTION public.message_expiry_due_batch(p_user_id uuid, p_message_ids uuid[])
RETURNS TABLE (message_id uuid, due_at timestamptz)
LANGUAGE sql STABLE
BEGIN ATOMIC
  SELECT mail.id, GREATEST(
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
    FROM (SELECT DISTINCT wanted.id FROM pg_catalog.unnest(p_message_ids) AS wanted(id)) ids
    JOIN public.messages m ON m.id = ids.id AND m.user_id = p_user_id
    JOIN public.message_ai ai ON ai.message_id = m.id
    JOIN public.users u ON u.id = m.user_id
    WHERE ai.expiry_type IS NOT NULL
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
END;

CREATE FUNCTION public.message_expires_at_batch(p_user_id uuid, p_message_ids uuid[])
RETURNS TABLE (message_id uuid, expires_at timestamptz)
LANGUAGE sql STABLE
BEGIN ATOMIC
  SELECT due.message_id, GREATEST(due.due_at, COALESCE(m.expiry_armed_at, now()) + interval '1 day')
  FROM public.message_expiry_due_batch(p_user_id, p_message_ids) due
  JOIN public.messages m ON m.id = due.message_id;
END;

-- The wrappers pass the owner and id as columns of the row they select, not as
-- a scalar subquery: that keeps the batch function inlinable, so a wrapper is
-- one cached plan per query, the way 0132's message_expiry_due was.
CREATE OR REPLACE FUNCTION public.message_expiry_due(p_message_id uuid)
RETURNS timestamptz LANGUAGE sql STABLE
BEGIN ATOMIC
  SELECT due.due_at
  FROM public.messages m
  CROSS JOIN LATERAL public.message_expiry_due_batch(m.user_id, ARRAY[m.id]) due
  WHERE m.id = p_message_id;
END;

CREATE OR REPLACE FUNCTION public.message_expires_at(p_message_id uuid)
RETURNS timestamptz LANGUAGE sql STABLE
BEGIN ATOMIC
  SELECT soon.expires_at
  FROM public.messages m
  CROSS JOIN LATERAL public.message_expires_at_batch(m.user_id, ARRAY[m.id]) soon
  WHERE m.id = p_message_id;
END;

REVOKE ALL ON FUNCTION public.message_expiry_due_batch(uuid, uuid[]),
  public.message_expires_at_batch(uuid, uuid[])
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.message_expiry_due_batch(uuid, uuid[]),
  public.message_expires_at_batch(uuid, uuid[])
  TO service_role;

COMMIT;
