BEGIN;

-- Keep the time chosen by the sender separate from delivery backoff.
ALTER TABLE public.scheduled_sends ADD COLUMN retry_at timestamptz;

CREATE INDEX scheduled_sends_ready_idx
  ON public.scheduled_sends (GREATEST(scheduled_for, retry_at))
  WHERE status = 'pending';

COMMIT;
