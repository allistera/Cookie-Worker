-- scheduled_for continues to drive all folder, badge, expiry and search
-- predicates. Reply and task waits use a finite future instant so old clients
-- can still parse it. Waking stamps the due time for Due Today.
BEGIN;

-- created_at is transaction start, which can precede acquiring the ingest
-- lock. Stamp actual insertion on new rows only. Setting the volatile
-- default separately avoids rewriting existing mail during migration.
ALTER TABLE public.messages ADD COLUMN smart_snooze jsonb, ADD COLUMN inserted_at timestamptz;
ALTER TABLE public.messages ALTER COLUMN inserted_at SET DEFAULT clock_timestamp();
CREATE INDEX messages_smart_snooze_idx ON public.messages
  (user_id, (smart_snooze->>'kind'), (split_part(smart_snooze->>'target', ':', 1)))
  WHERE smart_snooze IS NOT NULL;

CREATE FUNCTION public.wake_snooze_on_reply() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  UPDATE public.messages m
  SET scheduled_for = now(), smart_snooze = NULL, search_indexed_at = NULL
  WHERE m.user_id = NEW.user_id AND m.thread_id = NEW.thread_id AND m.id <> NEW.id
    AND m.smart_snooze IS NOT NULL AND m.smart_snooze->>'kind' = 'reply'
    AND m.smart_snooze->>'target' = lower(btrim(NEW.from_address))
    -- Re-allowing older mail is not a new reply.
    AND (TG_OP = 'INSERT' OR NEW.inserted_at > (m.smart_snooze->>'since')::timestamptz)
    AND m.scheduled_for > now();
  RETURN NULL;
END;
$$;
CREATE TRIGGER messages_wake_snooze_on_reply AFTER INSERT ON public.messages
  FOR EACH ROW WHEN (NOT NEW.is_sent AND NOT NEW.is_deleted AND NEW.screening_status = 'allowed')
  EXECUTE FUNCTION public.wake_snooze_on_reply();

-- Like thread read-through, screening releases count as new arrivals.
CREATE TRIGGER messages_wake_snooze_on_release AFTER UPDATE OF screening_status ON public.messages
  FOR EACH ROW WHEN (NOT NEW.is_sent AND NOT NEW.is_deleted
    AND OLD.screening_status <> 'allowed' AND NEW.screening_status = 'allowed')
  EXECUTE FUNCTION public.wake_snooze_on_reply();

CREATE FUNCTION public.wake_snooze_on_task() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'DELETE' OR (NEW.completed_at IS NOT NULL AND OLD.completed_at IS NULL)
    OR (NEW.last_occurrence_completed_at IS NOT NULL
        AND NEW.last_occurrence_completed_at IS DISTINCT FROM OLD.last_occurrence_completed_at) THEN
    UPDATE public.messages m
    SET scheduled_for = now(), smart_snooze = NULL, search_indexed_at = NULL
    WHERE m.user_id = OLD.user_id AND m.smart_snooze IS NOT NULL
      AND m.smart_snooze->>'kind' = 'task' AND m.smart_snooze->>'target' = OLD.id::text
      AND m.scheduled_for > now();
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER task_items_wake_snooze
  AFTER DELETE OR UPDATE OF completed_at, last_occurrence_completed_at ON public.task_items
  FOR EACH ROW EXECUTE FUNCTION public.wake_snooze_on_task();

-- A floating calendar time is interpreted in the zone chosen when snoozing.
-- The event duration is wall-clock minutes, excluding preparation and travel.
CREATE FUNCTION public.snooze_event_end(day_key text, start_at text, minutes integer, zone text)
RETURNS timestamptz LANGUAGE sql STABLE STRICT SET search_path = pg_catalog AS $$
  SELECT (day_key::date + start_at::time + make_interval(mins => minutes)) AT TIME ZONE zone
$$;

CREATE FUNCTION public.update_event_snooze() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  waiting record;
  occurrence text;
  ends_at timestamptz;
BEGIN
  FOR waiting IN SELECT id, smart_snooze FROM public.messages m
    WHERE m.user_id = OLD.user_id AND m.smart_snooze IS NOT NULL
      AND m.smart_snooze->>'kind' = 'event'
      AND split_part(m.smart_snooze->>'target', ':', 1) = OLD.id::text
      AND m.scheduled_for > now()
    ORDER BY m.id FOR UPDATE
  LOOP
    occurrence := nullif(split_part(waiting.smart_snooze->>'target', ':', 2), '');
    ends_at := NULL;
    -- Release a cancelled meeting, detached occurrence or replaced series.
    -- A single appointment moved to a different day follows its new date.
    IF TG_OP <> 'DELETE' AND NOT NEW.all_day
       AND NEW.recurrence_rule IS NOT DISTINCT FROM OLD.recurrence_rule
       AND (occurrence IS NULL OR (NEW.event_date = OLD.event_date
         AND NOT (occurrence = ANY(NEW.excluded_dates)))) THEN
      ends_at := public.snooze_event_end(coalesce(occurrence, NEW.event_date),
        NEW.start_time, NEW.duration_minutes, waiting.smart_snooze->>'timeZone');
    END IF;
    UPDATE public.messages
      SET scheduled_for = greatest(now(), ends_at), search_indexed_at = NULL,
          smart_snooze = CASE WHEN ends_at > now() THEN
            jsonb_set(waiting.smart_snooze, '{title}', to_jsonb(NEW.title)) END
      WHERE id = waiting.id;
  END LOOP;
  RETURN NULL;
END;
$$;
CREATE TRIGGER calendar_events_update_snooze
  AFTER DELETE OR UPDATE OF title, event_date, start_time, duration_minutes, all_day,
    recurrence_rule, excluded_dates ON public.calendar_events
  FOR EACH ROW EXECUTE FUNCTION public.update_event_snooze();

REVOKE ALL ON FUNCTION public.wake_snooze_on_reply(), public.wake_snooze_on_task(),
  public.update_event_snooze(), public.snooze_event_end(text, text, integer, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.snooze_event_end(text, text, integer, text) TO service_role;

COMMIT;
