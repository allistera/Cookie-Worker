BEGIN;

ALTER TABLE public.calendar_events
  DROP CONSTRAINT IF EXISTS calendar_events_recurrence_rule_check;

ALTER TABLE public.calendar_events
  ADD CONSTRAINT calendar_events_recurrence_rule_check
    CHECK (
      recurrence_rule IS NULL
      OR recurrence_rule ~ (
        '^(DAILY|WEEKLY(;INTERVAL=([2-9]|1[0-2]))?|MONTHLY|YEARLY)'
        || '(;BYDAY=(SU|MO|TU|WE|TH|FR|SA)(,(SU|MO|TU|WE|TH|FR|SA)){0,6})?'
        || '(;UNTIL=\d{4}-\d{2}-\d{2})?$'
      )
      OR recurrence_rule ~ '^MONTHLY;BYDAY=(-1|[1-4])(SU|MO|TU|WE|TH|FR|SA)(;UNTIL=\d{4}-\d{2}-\d{2})?$'
    );

-- Original floating dates skipped by the series. A moved occurrence gets its own row.
ALTER TABLE public.calendar_events ADD COLUMN excluded_dates text[] NOT NULL DEFAULT '{}';

-- Suppress queued reminders when the original occurrence has since been removed.
CREATE OR REPLACE VIEW public.active_reminders WITH (security_invoker = true) AS
  SELECT r.*, s.title
  FROM public.reminder_events r
  JOIN public.reminder_sources s USING (user_id, kind, source_id, source_date, local_time, time_zone, lead_minutes)
  WHERE r.expires_at > now() AND r.recurrence_rule IS NOT DISTINCT FROM s.recurrence_rule
    AND NOT EXISTS (
      SELECT 1 FROM public.calendar_events e
      WHERE r.kind = 'event' AND e.id = r.source_id AND e.user_id = r.user_id
        AND r.occurrence_date = ANY(e.excluded_dates)
    );

COMMIT;
