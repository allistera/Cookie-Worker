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
-- Because versions now run that trigger too, it and the
-- document_image_paths helper it calls are hardened here, with the same
-- signatures and behaviour. 0103's bodies resolved names through
-- search_path = public, and Postgres weighs functions and operators of
-- different argument types equally whatever their schema's position in the
-- path. So a public.unnest(text[]) or public.||(text[], text[]) planted by any
-- role that can create in public was an exact match that beat pg_catalog's
-- polymorphic unnest(anyarray) and anycompatiblearray || anycompatiblearray,
-- and silently dropped image references. Every function and operator is now
-- written pg_catalog-qualified, every table public-qualified, and the path is
-- pinned to pg_catalog, public. (Both are plpgsql or carry SET already, so
-- inlining is not lost.) CREATE OR REPLACE keeps 0103's owner and grants.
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

CREATE OR REPLACE FUNCTION public.document_image_paths(content jsonb, owner_id uuid)
RETURNS SETOF text LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public AS $$
  SELECT DISTINCT pg_catalog.substring(
    value OPERATOR(pg_catalog.#>>) '{}'::pg_catalog.text[],
    '^https://[A-Za-z0-9-]+[.]private[.]blob[.]vercel-storage[.]com/(documents/'::pg_catalog.text
      OPERATOR(pg_catalog.||) owner_id::pg_catalog.text
      OPERATOR(pg_catalog.||) '/[A-Za-z0-9._-]+)$'::pg_catalog.text)
  FROM pg_catalog.jsonb_path_query(content,
    'strict $.** ? (@.type() == "string")'::pg_catalog.jsonpath) AS strings(value)
  WHERE (value OPERATOR(pg_catalog.#>>) '{}'::pg_catalog.text[]) OPERATOR(pg_catalog.~)
    ('^https://[A-Za-z0-9-]+[.]private[.]blob[.]vercel-storage[.]com/documents/'::pg_catalog.text
      OPERATOR(pg_catalog.||) owner_id::pg_catalog.text
      OPERATOR(pg_catalog.||) '/[A-Za-z0-9._-]+$'::pg_catalog.text);
$$;

CREATE OR REPLACE FUNCTION public.track_document_images() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  owner_id uuid;
  source uuid;
  old_paths text[] := ARRAY[]::text[];
  new_paths text[] := ARRAY[]::text[];
  all_paths text[];
  image_path text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    owner_id := OLD.user_id;
    source := OLD.id;
  ELSE
    owner_id := NEW.user_id;
    source := NEW.id;
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    'document-images:'::pg_catalog.text OPERATOR(pg_catalog.||) owner_id::pg_catalog.text,
    0::pg_catalog.int8));
  IF TG_OP <> 'INSERT' THEN
    old_paths := ARRAY(SELECT public.document_image_paths(OLD.blocks, OLD.user_id));
  END IF;
  IF TG_OP <> 'DELETE' THEN
    new_paths := ARRAY(SELECT public.document_image_paths(NEW.blocks, NEW.user_id));
  END IF;
  all_paths := pg_catalog.array_cat(old_paths, new_paths);
  FOREACH image_path IN ARRAY all_paths LOOP
    INSERT INTO public.document_images (pathname, user_id) VALUES (image_path, owner_id)
      ON CONFLICT (pathname) DO NOTHING;
  END LOOP;
  IF EXISTS (
    SELECT 1 FROM public.document_images
    WHERE pathname OPERATOR(pg_catalog.=) ANY(new_paths) AND deleting_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Document image has expired; upload it again' USING ERRCODE = '23514';
  END IF;
  DELETE FROM public.document_image_references
    WHERE source_kind OPERATOR(pg_catalog.=) TG_ARGV[0]
      AND source_id OPERATOR(pg_catalog.=) source;
  INSERT INTO public.document_image_references (source_kind, source_id, pathname)
    SELECT TG_ARGV[0], source, paths.pathname
    FROM pg_catalog.unnest(new_paths) AS paths(pathname)
    ON CONFLICT DO NOTHING;
  UPDATE public.document_images i SET unreferenced_at =
    CASE WHEN EXISTS (
      SELECT 1 FROM public.document_image_references r
      WHERE r.pathname OPERATOR(pg_catalog.=) i.pathname
    ) THEN NULL ELSE COALESCE(i.unreferenced_at, pg_catalog.now()) END
    WHERE i.pathname OPERATOR(pg_catalog.=) ANY(all_paths);
  RETURN NULL;
END;
$$;
COMMIT;
