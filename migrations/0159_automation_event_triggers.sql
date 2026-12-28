-- Event-based triggers for automations: lets an automation fire when a new
-- email arrives (optionally filtered by sender, subject, or label) instead of
-- only on a cron schedule.
--
--   automations.event_cursor_at  earliest arrival timestamp an event-triggered
--                                automation considers. Set to now() when it is
--                                created or switched back on, so it never fires
--                                on old mail. NULL for cron automations.
--   automation_events            dedupe log of (automation_id, event_key) pairs
--                                already dispatched, pruned after 7 days.
--   automation_runs.trigger      widened to allow 'event' alongside 'schedule'
--                                and 'manual'.
--
-- Purely additive: older Workers ignore the new column and table. Apply before
-- deploying cookie-web-automations with event-trigger support.
BEGIN;

ALTER TABLE public.automations
  ADD COLUMN event_cursor_at timestamptz;

ALTER TABLE public.automation_runs
  DROP CONSTRAINT automation_runs_trigger_check,
  ADD CONSTRAINT automation_runs_trigger_check
    CHECK (trigger IN ('schedule', 'manual', 'event'));

CREATE TABLE public.automation_events (
  automation_id uuid NOT NULL REFERENCES public.automations(id) ON DELETE CASCADE,
  event_key     text NOT NULL CHECK (length(event_key) BETWEEN 1 AND 200),
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (automation_id, event_key)
);

CREATE INDEX automation_events_created_idx ON public.automation_events (created_at);

ALTER TABLE public.automation_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE public.automation_events FROM PUBLIC, anon, authenticated;

COMMIT;
