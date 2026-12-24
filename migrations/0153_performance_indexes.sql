-- Targeted indexes for cron cleanup, running-automation checks, timeline
-- document ordering, and filename full-text search inside file_search_sources.
BEGIN;

-- runner.js deletes automation_runs older than 30 days every 5 minutes.
CREATE INDEX IF NOT EXISTS automation_runs_started_at_idx
  ON public.automation_runs (started_at);

-- runner.js claimNext checks whether a specific automation already has a run.
CREATE INDEX IF NOT EXISTS automation_runs_running_automation_idx
  ON public.automation_runs (automation_id)
  WHERE status = 'running';

-- timeline.js filters and orders a person's documents by created_at.
CREATE INDEX IF NOT EXISTS documents_user_created_at_idx
  ON public.documents (user_id, created_at DESC, id DESC);

-- search/files.js matches filenames via to_tsvector('simple', ...) on both
-- branches of the file_search_sources view (migration 0148).
CREATE INDEX IF NOT EXISTS document_files_name_search_idx
  ON public.document_files USING gin (
    to_tsvector('simple', name || ' ' || translate(name, '._-', '   '))
  );

CREATE INDEX IF NOT EXISTS attachments_filename_search_idx
  ON public.attachments USING gin (
    to_tsvector('simple', filename || ' ' || translate(filename, '._-', '   '))
  )
  WHERE blob_url IS NOT NULL;

COMMIT;
