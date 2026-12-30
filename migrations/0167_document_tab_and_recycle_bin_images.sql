-- 0167_document_tab_and_recycle_bin_images.sql
-- Tracks inline document images referenced inside secondary document tabs
-- (documents.tabs, document_versions.tabs) and inside documents held in the
-- 30-day Recycle Bin (recycle_bin.payload) so R2 object cleanup never deletes
-- live images after the 24-hour grace window.

BEGIN;

ALTER TABLE public.document_image_references
  DROP CONSTRAINT document_image_references_source_kind_check,
  ADD CONSTRAINT document_image_references_source_kind_check
    CHECK (source_kind IN ('document', 'template', 'version', 'recycle_bin'));

CREATE OR REPLACE FUNCTION public.track_document_images() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  owner_id uuid;
  source uuid;
  old_rec jsonb;
  new_rec jsonb;
  old_content jsonb;
  new_content jsonb;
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
    old_rec := pg_catalog.to_jsonb(OLD);
    IF TG_ARGV[0] OPERATOR(pg_catalog.=) 'recycle_bin'::pg_catalog.text THEN
      old_content := pg_catalog.jsonb_build_array(
        COALESCE(
          (old_rec OPERATOR(pg_catalog.->) 'payload'::pg_catalog.text)
            OPERATOR(pg_catalog.->) 'blocks'::pg_catalog.text,
          '[]'::pg_catalog.jsonb
        ),
        COALESCE(
          (old_rec OPERATOR(pg_catalog.->) 'payload'::pg_catalog.text)
            OPERATOR(pg_catalog.->) 'tabs'::pg_catalog.text,
          '[]'::pg_catalog.jsonb
        )
      );
    ELSIF TG_ARGV[0] OPERATOR(pg_catalog.=) 'template'::pg_catalog.text THEN
      old_content := COALESCE(
        old_rec OPERATOR(pg_catalog.->) 'blocks'::pg_catalog.text,
        '[]'::pg_catalog.jsonb
      );
    ELSE
      old_content := pg_catalog.jsonb_build_array(
        COALESCE(
          old_rec OPERATOR(pg_catalog.->) 'blocks'::pg_catalog.text,
          '[]'::pg_catalog.jsonb
        ),
        COALESCE(
          old_rec OPERATOR(pg_catalog.->) 'tabs'::pg_catalog.text,
          '[]'::pg_catalog.jsonb
        )
      );
    END IF;
    old_paths := ARRAY(SELECT public.document_image_paths(old_content, OLD.user_id));
  END IF;

  IF TG_OP <> 'DELETE' THEN
    new_rec := pg_catalog.to_jsonb(NEW);
    IF TG_ARGV[0] OPERATOR(pg_catalog.=) 'recycle_bin'::pg_catalog.text THEN
      new_content := pg_catalog.jsonb_build_array(
        COALESCE(
          (new_rec OPERATOR(pg_catalog.->) 'payload'::pg_catalog.text)
            OPERATOR(pg_catalog.->) 'blocks'::pg_catalog.text,
          '[]'::pg_catalog.jsonb
        ),
        COALESCE(
          (new_rec OPERATOR(pg_catalog.->) 'payload'::pg_catalog.text)
            OPERATOR(pg_catalog.->) 'tabs'::pg_catalog.text,
          '[]'::pg_catalog.jsonb
        )
      );
    ELSIF TG_ARGV[0] OPERATOR(pg_catalog.=) 'template'::pg_catalog.text THEN
      new_content := COALESCE(
        new_rec OPERATOR(pg_catalog.->) 'blocks'::pg_catalog.text,
        '[]'::pg_catalog.jsonb
      );
    ELSE
      new_content := pg_catalog.jsonb_build_array(
        COALESCE(
          new_rec OPERATOR(pg_catalog.->) 'blocks'::pg_catalog.text,
          '[]'::pg_catalog.jsonb
        ),
        COALESCE(
          new_rec OPERATOR(pg_catalog.->) 'tabs'::pg_catalog.text,
          '[]'::pg_catalog.jsonb
        )
      );
    END IF;
    new_paths := ARRAY(SELECT public.document_image_paths(new_content, NEW.user_id));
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

DROP TRIGGER documents_image_references ON public.documents;
CREATE TRIGGER documents_image_references
  AFTER INSERT OR UPDATE OF blocks, tabs OR DELETE ON public.documents
  FOR EACH ROW EXECUTE FUNCTION public.track_document_images('document');

CREATE TRIGGER recycle_bin_image_references_insert
  AFTER INSERT ON public.recycle_bin
  FOR EACH ROW
  WHEN (NEW.item_type = 'document')
  EXECUTE FUNCTION public.track_document_images('recycle_bin');

CREATE TRIGGER recycle_bin_image_references_delete
  AFTER DELETE ON public.recycle_bin
  FOR EACH ROW
  WHEN (OLD.item_type = 'document')
  EXECUTE FUNCTION public.track_document_images('recycle_bin');

-- Backfill image references from existing secondary document tabs, version
-- tabs, and documents currently held in the recycle bin.
INSERT INTO public.document_images (pathname, user_id, unreferenced_at)
SELECT DISTINCT p.pathname, d.user_id, NULL::timestamptz
FROM (
  SELECT user_id, tabs AS content FROM public.documents
  UNION ALL
  SELECT user_id, tabs AS content FROM public.document_versions
  UNION ALL
  SELECT
    user_id,
    jsonb_build_array(
      COALESCE(payload -> 'blocks', '[]'::jsonb),
      COALESCE(payload -> 'tabs', '[]'::jsonb)
    ) AS content
  FROM public.recycle_bin
  WHERE item_type = 'document'
) d
CROSS JOIN LATERAL public.document_image_paths(d.content, d.user_id) AS p(pathname)
ON CONFLICT (pathname) DO NOTHING;

INSERT INTO public.document_image_references (source_kind, source_id, pathname)
SELECT 'document', d.id, p.pathname
FROM public.documents d
CROSS JOIN LATERAL public.document_image_paths(d.tabs, d.user_id) AS p(pathname)
UNION ALL
SELECT 'version', v.id, p.pathname
FROM public.document_versions v
CROSS JOIN LATERAL public.document_image_paths(v.tabs, v.user_id) AS p(pathname)
UNION ALL
SELECT 'recycle_bin', rb.id, p.pathname
FROM public.recycle_bin rb
CROSS JOIN LATERAL public.document_image_paths(
  jsonb_build_array(
    COALESCE(rb.payload -> 'blocks', '[]'::jsonb),
    COALESCE(rb.payload -> 'tabs', '[]'::jsonb)
  ),
  rb.user_id
) AS p(pathname)
WHERE rb.item_type = 'document'
ON CONFLICT DO NOTHING;

UPDATE public.document_images i
SET unreferenced_at = NULL
WHERE i.unreferenced_at IS NOT NULL
  AND i.deleting_at IS NULL
  AND EXISTS (
    SELECT 1 FROM public.document_image_references r
    WHERE r.pathname = i.pathname
  );

COMMIT;
