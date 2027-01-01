-- 0171_document_tabs_revision.sql
-- An edit to any tab but the first changes documents.tabs and not blocks, so
-- it left the workspace revision where it was, and other browser tabs and
-- devices kept a list with the document's old place and time in it.
--
-- Deploy: additive, in any order with the Workers.
BEGIN;

DROP TRIGGER documents_workspace_revision ON public.documents;
CREATE TRIGGER documents_workspace_revision
  AFTER INSERT OR DELETE OR UPDATE OF title, folder_id, emoji, starred, tags, blocks, tabs, color, properties
  ON public.documents
  FOR EACH ROW EXECUTE FUNCTION public.bump_document_workspace_revision();

COMMIT;
