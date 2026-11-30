BEGIN;

-- Null for older runs and runs that have yet to record an outcome.
ALTER TABLE public.automation_runs ADD COLUMN details jsonb;

COMMIT;
