-- 0172_document_default_tab.sql
-- Puts the body of every document without tabs, and of every saved version
-- without them, in one tab: the one Cookie-Web already shows for these. Its
-- blocks are a copy of the row's own, which stay as they are. Nothing else on
-- the row changes: with a new updated_at, editors that hold the document
-- would report a conflict. Versions are included because a version is
-- compared with its document, tabs and all, to decide whether to save another.
--
-- Recycle Bin entries get theirs when they are restored.
--
-- Deploy: after the cookie-web-tasks that creates and restores documents with
-- a tab, or rows written in between are missed.
--
-- Undo: the Workers read either form, so the rows can stay.
BEGIN;

UPDATE public.documents
SET tabs = jsonb_build_array(
  jsonb_build_object('id', 'main', 'parentId', NULL, 'title', 'Tab 1', 'blocks', blocks))
WHERE tabs = '[]'::jsonb;

UPDATE public.document_versions
SET tabs = jsonb_build_array(
  jsonb_build_object('id', 'main', 'parentId', NULL, 'title', 'Tab 1', 'blocks', blocks))
WHERE tabs = '[]'::jsonb;

-- Every row now has a tab, and an only tab holds exactly the row's blocks.
DO $$
DECLARE
  wrong bigint;
BEGIN
  SELECT count(*) INTO wrong
  FROM (
    SELECT blocks, tabs FROM public.documents
    UNION ALL
    SELECT blocks, tabs FROM public.document_versions
  ) AS bodies
  WHERE jsonb_array_length(tabs) = 0
     OR (jsonb_array_length(tabs) = 1 AND tabs -> 0 -> 'blocks' IS DISTINCT FROM blocks);
  IF wrong > 0 THEN
    RAISE EXCEPTION '% documents or versions do not match their tab; nothing was changed', wrong;
  END IF;
END;
$$;

COMMIT;
