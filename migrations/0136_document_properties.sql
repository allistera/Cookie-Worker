-- Document properties: a background colour and a list of custom fields on
-- each document, and an icon and colour for each tag.
--
-- The colour is on the list rows, so the documents browser can tint a note
-- without loading it. The properties are only read with the document itself.
-- Their shape ({ id, name, type, value }) is validated by the API; the
-- database only bounds the list.
--
-- A tag's style belongs to the tag, not to a document, so it is kept apart:
-- one row per user and tag, and it outlives the last document carrying the
-- tag so that reusing the tag brings its look back. A row with neither an
-- icon nor a colour says nothing and is not kept.
BEGIN;

ALTER TABLE public.documents
  ADD COLUMN color text,
  ADD COLUMN properties jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD CONSTRAINT documents_color_hex CHECK (color IS NULL OR color ~ '^#[0-9a-f]{6}$'),
  ADD CONSTRAINT documents_properties_limit
    CHECK (jsonb_typeof(properties) = 'array' AND jsonb_array_length(properties) <= 30);

CREATE TABLE public.document_tag_styles (
  user_id    uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  tag        text NOT NULL,
  icon       text,
  color      text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, tag),
  CONSTRAINT document_tag_styles_color_hex CHECK (color IS NULL OR color ~ '^#[0-9a-f]{6}$'),
  CONSTRAINT document_tag_styles_not_empty CHECK (icon IS NOT NULL OR color IS NOT NULL)
);

ALTER TABLE public.document_tag_styles ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE public.document_tag_styles FROM anon, authenticated;

-- Other tabs revalidate their copy of the workspace when its revision moves.
-- Both new columns change what a list row shows or where it sorts, and a tag
-- style is part of the navigation metadata itself.
DROP TRIGGER documents_workspace_revision ON public.documents;
CREATE TRIGGER documents_workspace_revision
  AFTER INSERT OR DELETE OR UPDATE OF title, folder_id, emoji, starred, tags, blocks, color, properties
  ON public.documents
  FOR EACH ROW EXECUTE FUNCTION public.bump_document_workspace_revision();

CREATE TRIGGER document_tag_styles_workspace_revision
  AFTER INSERT OR UPDATE OR DELETE ON public.document_tag_styles
  FOR EACH ROW EXECUTE FUNCTION public.bump_document_workspace_revision();

COMMIT;
