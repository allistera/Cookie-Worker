-- A durable queue for both storage backends. Ownership and mail visibility
-- always come from the live source. Deleting a source removes its text.
BEGIN;

CREATE TABLE public.file_search_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  file_id uuid UNIQUE REFERENCES public.document_files(id) ON DELETE CASCADE,
  attachment_id uuid UNIQUE REFERENCES public.attachments(id) ON DELETE CASCADE,
  next_page integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  lease_token uuid,
  CHECK (num_nonnulls(file_id, attachment_id) = 1)
);

CREATE INDEX file_search_pending_idx ON public.file_search_items (next_attempt_at, id)
  WHERE next_attempt_at IS NOT NULL;

CREATE TABLE public.file_search_chunks (
  chunk_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  item_id uuid NOT NULL REFERENCES public.file_search_items(id) ON DELETE CASCADE,
  page_number integer,
  content text NOT NULL CHECK (length(content) BETWEEN 1 AND 6000),
  search tsvector GENERATED ALWAYS AS (to_tsvector('simple', content)) STORED
);

CREATE INDEX file_search_chunks_item_idx ON public.file_search_chunks (item_id, chunk_id);
CREATE INDEX file_search_chunks_search_idx ON public.file_search_chunks USING gin (search);

CREATE VIEW public.file_search_sources WITH (security_invoker = true) AS
  SELECT i.id, f.user_id, f.id AS file_id, NULL::uuid AS attachment_id,
         NULL::uuid AS message_id, f.name, f.object_key, NULL::text AS blob_url,
         f.size_bytes, f.created_at
    FROM public.document_files f JOIN public.file_search_items i ON i.file_id = f.id
  UNION ALL
  SELECT i.id, m.user_id, NULL::uuid, a.id, m.id, a.filename, NULL::text,
         a.blob_url, a.size_bytes, m.sent_at
    FROM public.attachments a JOIN public.file_search_items i ON i.attachment_id = a.id
    JOIN public.messages m ON m.id = a.message_id
    LEFT JOIN public.message_ai ai ON ai.message_id = m.id
   WHERE a.blob_url IS NOT NULL AND NOT m.is_deleted AND m.screening_status = 'allowed'
     AND COALESCE(ai.spam_verdict, 'inbox') <> 'spam';

ALTER TABLE public.file_search_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.file_search_chunks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.file_search_items, public.file_search_chunks, public.file_search_sources
  FROM PUBLIC, anon, authenticated;

CREATE FUNCTION public.searchable_file(filename text, mime text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = public, pg_temp AS $$
  SELECT filename ~* '\.(pdf|docx?)$'
    OR lower(btrim(split_part(mime, ';', 1))) IN (
      'application/pdf', 'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    );
$$;

-- Replacing bytes invalidates both the old search text and any lease held
-- by an in-flight extractor. A rename alone keeps the existing text.
CREATE FUNCTION public.queue_file_search() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_TABLE_NAME = 'document_files' THEN
    IF TG_OP = 'UPDATE' AND NEW.object_key IS DISTINCT FROM OLD.object_key THEN
      DELETE FROM public.file_search_items WHERE file_id = NEW.id;
    END IF;
    IF public.searchable_file(NEW.name, NEW.mime_type) THEN
      INSERT INTO public.file_search_items (file_id) VALUES (NEW.id) ON CONFLICT DO NOTHING;
    END IF;
  ELSE
    IF TG_OP = 'UPDATE' AND NEW.blob_url IS DISTINCT FROM OLD.blob_url THEN
      DELETE FROM public.file_search_items WHERE attachment_id = NEW.id;
    END IF;
    IF NEW.blob_url IS NOT NULL AND public.searchable_file(NEW.filename, NEW.content_type) THEN
      INSERT INTO public.file_search_items (attachment_id) VALUES (NEW.id) ON CONFLICT DO NOTHING;
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.searchable_file(text, text), public.queue_file_search()
  FROM PUBLIC, anon, authenticated;

CREATE TRIGGER document_file_search
  AFTER INSERT OR UPDATE OF name, mime_type, object_key ON public.document_files
  FOR EACH ROW EXECUTE FUNCTION public.queue_file_search();
CREATE TRIGGER attachment_file_search
  AFTER INSERT OR UPDATE OF filename, content_type, blob_url ON public.attachments
  FOR EACH ROW EXECUTE FUNCTION public.queue_file_search();

INSERT INTO public.file_search_items (file_id)
  SELECT id FROM public.document_files WHERE public.searchable_file(name, mime_type)
  ON CONFLICT DO NOTHING;
INSERT INTO public.file_search_items (attachment_id)
  SELECT id FROM public.attachments
   WHERE blob_url IS NOT NULL AND public.searchable_file(filename, content_type)
  ON CONFLICT DO NOTHING;

COMMIT;
