-- 0166_document_tabs.sql
-- Adds document tabs (and nested subtabs) to documents and their version
-- snapshots. Existing documents default to '[]' (single-tab view using
-- documents.blocks) so nothing changes for existing rows.

BEGIN;

ALTER TABLE public.documents
  ADD COLUMN IF NOT EXISTS tabs jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE public.document_versions
  ADD COLUMN IF NOT EXISTS tabs jsonb NOT NULL DEFAULT '[]'::jsonb;

COMMIT;
