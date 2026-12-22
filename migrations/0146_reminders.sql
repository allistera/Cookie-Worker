-- Opt-in. Keep only the schedule and delivery state in the queue. Titles
-- come from the current owner-scoped source at delivery time.
BEGIN;

-- Subscription sync replaces event rows. Keep the feed identity to reuse
-- the same Cookie ID for a timed occurrence across those replacements.
ALTER TABLE public.calendar_events ADD COLUMN subscription_uid text;

CREATE TABLE public.reminder_settings (
  user_id uuid PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  event_minutes integer CHECK (event_minutes IN (5, 10, 15, 30, 60)),
  task_due boolean NOT NULL DEFAULT false,
  time_zone text NOT NULL CHECK (length(time_zone) BETWEEN 1 AND 100)
);

CREATE TABLE public.reminder_events (
  event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.reminder_settings(user_id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('event', 'task')),
  source_id uuid NOT NULL,
  source_date text NOT NULL,
  recurrence_rule text,
  occurrence_date text NOT NULL,
  local_time text NOT NULL,
  time_zone text NOT NULL,
  lead_minutes integer NOT NULL,
  expires_at timestamptz NOT NULL,
  claim_token uuid,
  claimed_until timestamptz,
  shown_at timestamptz,
  ntfy_until timestamptz,
  published_at timestamptz,
  UNIQUE (user_id, kind, source_id, occurrence_date, local_time, time_zone)
);

CREATE INDEX reminder_events_expiry_idx ON public.reminder_events (expires_at);
CREATE INDEX task_items_reminder_idx ON public.task_items (due_date, user_id)
  WHERE kind = 'task' AND completed_at IS NULL AND due_time IS NOT NULL;

-- Use the same source rules when scheduling, claiming and publishing.
CREATE VIEW public.reminder_sources WITH (security_invoker = true) AS
  SELECT e.user_id, 'event'::text AS kind, e.id AS source_id, e.event_date AS source_date,
         e.start_time AS local_time, e.recurrence_rule, s.event_minutes AS lead_minutes,
         s.time_zone, e.title
  FROM public.calendar_events e JOIN public.reminder_settings s USING (user_id)
  WHERE s.event_minutes IS NOT NULL AND NOT e.all_day
    AND (e.recurrence_rule IS NOT NULL OR e.event_date BETWEEN
      to_char(now() - interval '1 day', 'YYYY-MM-DD') AND to_char(now() + interval '1 day', 'YYYY-MM-DD'))
  UNION ALL
  SELECT t.user_id, 'task', t.id, to_char(t.due_date, 'YYYY-MM-DD'),
         to_char(t.due_time, 'HH24:MI'), NULL, 0, t.time_zone, t.content
  FROM public.task_items t JOIN public.reminder_settings s USING (user_id)
  WHERE s.task_due AND t.kind = 'task' AND t.completed_at IS NULL AND t.due_time IS NOT NULL
    AND t.due_date BETWEEN current_date - 1 AND current_date + 1;

CREATE VIEW public.active_reminders WITH (security_invoker = true) AS
  SELECT r.*, s.title
  FROM public.reminder_events r
  JOIN public.reminder_sources s USING (user_id, kind, source_id, source_date, local_time, time_zone, lead_minutes)
  WHERE r.expires_at > now() AND r.recurrence_rule IS NOT DISTINCT FROM s.recurrence_rule;

ALTER TABLE public.reminder_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reminder_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE public.reminder_settings, public.reminder_events,
  public.reminder_sources, public.active_reminders FROM PUBLIC, anon, authenticated;

COMMIT;
