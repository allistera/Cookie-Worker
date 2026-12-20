-- 0137_document_links.sql
-- Index of the Cookie in-app links inside each document's blocks, written in
-- the same transaction as every blocks write so "Linked from" / "Mentioned
-- in" lists can be answered by an index lookup instead of scanning documents.
--
-- target_id is text because task and calendar-event ids are not uuids.
-- One row per (document, target): repeated links to the same target collapse.

BEGIN;

CREATE TABLE public.document_links (
  user_id            uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  source_document_id uuid NOT NULL REFERENCES public.documents(id) ON DELETE CASCADE,
  target_type        text NOT NULL CHECK (target_type IN ('document', 'email', 'task', 'event')),
  target_id          text NOT NULL,
  target_date        text CHECK (target_date IS NULL OR target_date ~ '^\d{4}-\d{2}-\d{2}$'),
  created_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source_document_id, target_type, target_id)
);

-- Backlink lookups: everything of this user that links to a given target.
CREATE INDEX document_links_target_idx
  ON public.document_links (user_id, target_type, target_id);

ALTER TABLE public.document_links ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE public.document_links FROM anon, authenticated;

COMMIT;
