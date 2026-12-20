-- 0139_document_versions.sql
-- Document version history: snapshots of a document's previous title, emoji,
-- background colour and blocks, written by cookie-web-tasks' updateDocument
-- inside the same transaction as the write that overwrites them (at a
-- 10-minute session boundary, before an AI, connector or restore write, and
-- when the owner names a version). Retention is enforced on insert, per
-- document, by the Worker (documentVersions.js pruneDocumentVersions).
--
-- documents.updated_at moves on every PATCH (star, tags, folder, properties),
-- so the last *content* write gets its own column. Existing rows keep NULL and
-- are read as COALESCE(content_updated_at, updated_at); only rows inserted
-- after this migration get the now() default, so the ADD COLUMN does not
-- rewrite the table. content_source is the writer of the latest content write.
--
-- No functions are added: the image-reference trigger reuses 0103's
-- track_document_images with a new source kind, so an image only an old
-- version still references is never handed to object cleanup.
--
-- Deploy: additive. Workers built before it ignore the new columns and table;
-- apply it before the cookie-web-tasks that writes them.
BEGIN;

ALTER TABLE public.documents ADD COLUMN content_updated_at timestamptz,
  ADD COLUMN content_source text NOT NULL DEFAULT 'you'
    CONSTRAINT documents_content_source_check CHECK (content_source IN ('you','ai','connector','restore'));
-- Existing rows keep NULL (read as updated_at); only new rows get now().
ALTER TABLE public.documents ALTER COLUMN content_updated_at SET DEFAULT now();

CREATE TABLE public.document_versions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES public.documents(id) ON DELETE CASCADE,
  title text NOT NULL, emoji text NOT NULL, color text, blocks jsonb NOT NULL,
  source text NOT NULL CHECK (source IN ('you','ai','connector','restore')),
  name text CHECK (name IS NULL OR char_length(name) BETWEEN 1 AND 100),
  edited_at  timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX document_versions_document_idx
  ON public.document_versions (document_id, edited_at DESC, id DESC);
ALTER TABLE public.document_versions ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE public.document_versions FROM anon, authenticated;

-- Images referenced only by an old version must survive object cleanup.
ALTER TABLE public.document_image_references
  DROP CONSTRAINT document_image_references_source_kind_check,
  ADD CONSTRAINT document_image_references_source_kind_check
    CHECK (source_kind IN ('document','template','version'));
CREATE TRIGGER document_versions_image_references
  AFTER INSERT OR DELETE ON public.document_versions
  FOR EACH ROW EXECUTE FUNCTION public.track_document_images('version');
COMMIT;
