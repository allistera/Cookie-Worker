-- Commitments in Tasks: a commitment found in mail can become a task. The
-- task remembers it, so Today, Upcoming and the calendar show the task in
-- its place, and one commitment never becomes two tasks. Deleting the
-- commitment leaves the task, without the link; deleting the task brings the
-- commitment back on its day.
BEGIN;

ALTER TABLE public.task_items
  ADD COLUMN source_commitment_id uuid REFERENCES public.commitments(id) ON DELETE SET NULL;

CREATE UNIQUE INDEX task_items_source_commitment_idx ON public.task_items (source_commitment_id)
  WHERE source_commitment_id IS NOT NULL;

-- Completing the task completes the promise, however the task was completed:
-- in Cookie, through Todoist sync or in bulk, and for a repeating task when an
-- occurrence is done. Reopening the task reopens only a promise its task
-- completed: one closed by later mail or by hand stays closed. A dismissed
-- commitment is never touched.
ALTER TABLE public.commitments
  ADD COLUMN completed_by_task boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION public.sync_commitment_from_task()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.completed_at IS NOT NULL AND OLD.completed_at IS NULL
     OR NEW.last_occurrence_completed_at IS NOT NULL
        AND NEW.last_occurrence_completed_at IS DISTINCT FROM OLD.last_occurrence_completed_at THEN
    UPDATE public.commitments
       SET status = 'completed', completed_by = NULL, completed_by_task = true, updated_at = now()
     WHERE id = NEW.source_commitment_id AND user_id = NEW.user_id AND status = 'open';
  ELSIF NEW.completed_at IS NULL AND OLD.completed_at IS NOT NULL THEN
    UPDATE public.commitments
       SET status = 'open', completed_by_task = false, updated_at = now()
     WHERE id = NEW.source_commitment_id AND user_id = NEW.user_id
       AND status = 'completed' AND completed_by_task;
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER task_items_sync_commitment
  AFTER UPDATE OF completed_at, last_occurrence_completed_at ON public.task_items
  FOR EACH ROW
  WHEN (NEW.source_commitment_id IS NOT NULL)
  EXECUTE FUNCTION public.sync_commitment_from_task();

-- Any other change of status (the Commitments page, a mail scan) means the
-- task no longer speaks for the commitment.
CREATE OR REPLACE FUNCTION public.commitment_status_clears_task_completion()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.completed_by_task IS NOT DISTINCT FROM OLD.completed_by_task THEN
    NEW.completed_by_task := false;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER commitments_status_clears_task_completion
  BEFORE UPDATE OF status ON public.commitments
  FOR EACH ROW
  WHEN (NEW.status IS DISTINCT FROM OLD.status)
  EXECUTE FUNCTION public.commitment_status_clears_task_completion();

REVOKE ALL ON FUNCTION public.sync_commitment_from_task() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.commitment_status_clears_task_completion()
  FROM PUBLIC, anon, authenticated;

COMMIT;
