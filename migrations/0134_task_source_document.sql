-- Meeting Follow-through: a task made from the notes in a document remembers
-- that document, so the task can link back to it and the same action is not
-- suggested twice. Deleting the document leaves the task, without the link.
BEGIN;

ALTER TABLE public.task_items
  ADD COLUMN source_document_id uuid REFERENCES public.documents(id) ON DELETE SET NULL;

-- "Which tasks came from this document?", and the SET NULL from a deleted
-- document. Almost every task has no source, so only the ones that do are
-- indexed.
CREATE INDEX task_items_source_document_idx ON public.task_items (source_document_id)
  WHERE source_document_id IS NOT NULL;

COMMIT;
