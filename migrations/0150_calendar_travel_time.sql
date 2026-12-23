-- Personal busy time around a timed appointment, in minutes. The event's
-- own start and duration remain the times used by invitations and reminders.
BEGIN;

ALTER TABLE public.calendar_events
  ADD COLUMN prep_minutes smallint NOT NULL DEFAULT 0 CHECK (prep_minutes BETWEEN 0 AND 720),
  ADD COLUMN travel_before_minutes smallint NOT NULL DEFAULT 0 CHECK (travel_before_minutes BETWEEN 0 AND 720),
  ADD COLUMN travel_after_minutes smallint NOT NULL DEFAULT 0 CHECK (travel_after_minutes BETWEEN 0 AND 720),
  ADD CONSTRAINT calendar_events_timed_buffers CHECK (
    NOT all_day OR (prep_minutes = 0 AND travel_before_minutes = 0 AND travel_after_minutes = 0)
  );

COMMIT;
