-- 0170_recycle_bin_document_versions.sql
-- A deleted document's versions wait in the Recycle Bin with it. They stay in
-- document_versions, owned by the bin entry instead of the document, so a
-- restore hands them back unchanged and deleting the entry for good removes
-- them. Their rows are updated, never moved, so the pictures they reference
-- (tracked on insert and delete) stay referenced throughout.
--
-- Deploy: additive. Apply it before the cookie-web-tasks that writes it; the
-- Workers built before it still delete a document's versions with it.
BEGIN;

ALTER TABLE public.document_versions
  ALTER COLUMN document_id DROP NOT NULL,
  ADD COLUMN recycle_bin_id uuid REFERENCES public.recycle_bin(id) ON DELETE CASCADE,
  ADD CONSTRAINT document_versions_one_owner_check
    CHECK (num_nonnulls(document_id, recycle_bin_id) = 1);

CREATE INDEX document_versions_recycle_bin_idx
  ON public.document_versions (recycle_bin_id) WHERE recycle_bin_id IS NOT NULL;

COMMIT;
