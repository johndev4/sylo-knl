-- Migration: Add chunk_index to document_chunks and structured document_tables store
-- 1. Adds deterministic chunk_index ordering to document_chunks and backfills existing rows.
-- 2. Creates public.document_tables with RLS policies matching document_chunks.
-- 3. Cleans up document_tables on document soft delete.
-- 4. Updates update_document_with_chunks (atomically saving chunk_index and p_tables),
--    match_document_chunks_by_tags (ordered by chunk_index), and adds get_ordered_document_chunks.

-- ---------------------------------------------------------------------------
-- 1. Add and backfill document_chunks.chunk_index
-- ---------------------------------------------------------------------------
ALTER TABLE public.document_chunks
  ADD COLUMN IF NOT EXISTS chunk_index INTEGER;

WITH ordered_chunks AS (
  SELECT
    id,
    ROW_NUMBER() OVER (
      PARTITION BY document_id
      ORDER BY created_at ASC, id ASC
    ) - 1 AS idx
  FROM public.document_chunks
)
UPDATE public.document_chunks dc
SET chunk_index = ordered_chunks.idx
FROM ordered_chunks
WHERE dc.id = ordered_chunks.id
  AND dc.chunk_index IS NULL;

ALTER TABLE public.document_chunks
  ALTER COLUMN chunk_index SET DEFAULT 0;

ALTER TABLE public.document_chunks
  ALTER COLUMN chunk_index SET NOT NULL;

CREATE INDEX IF NOT EXISTS idx_document_chunks_doc_chunk_index
  ON public.document_chunks (document_id, chunk_index ASC);

-- ---------------------------------------------------------------------------
-- 2. Create public.document_tables with RLS matching document_chunks
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.document_tables (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id UUID NOT NULL REFERENCES public.documents(id) ON DELETE CASCADE,
  table_index INTEGER NOT NULL,
  section_heading TEXT,
  headers JSONB NOT NULL DEFAULT '[]'::jsonb,
  rows JSONB NOT NULL DEFAULT '[]'::jsonb,
  row_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT document_tables_doc_table_idx_key UNIQUE (document_id, table_index)
);

CREATE INDEX IF NOT EXISTS idx_document_tables_document_id
  ON public.document_tables (document_id);

ALTER TABLE public.document_tables OWNER TO postgres;
ALTER TABLE public.document_tables ENABLE ROW LEVEL SECURITY;

GRANT ALL ON TABLE public.document_tables TO authenticated;
GRANT ALL ON TABLE public.document_tables TO service_role;

CREATE POLICY "Users view tables corresponding to documents they can see"
  ON public.document_tables
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.documents d
      WHERE d.id = document_tables.document_id
        AND public.get_user_library_role(d.library_id) IS NOT NULL
    )
  );

CREATE POLICY "Editors/Admins/Owners manage tables"
  ON public.document_tables
  FOR ALL
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.documents d
      WHERE d.id = document_tables.document_id
        AND public.get_user_library_role(d.library_id) = ANY (
          ARRAY[
            'OWNER'::public.user_role,
            'ADMIN'::public.user_role,
            'EDITOR'::public.user_role
          ]
        )
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.documents d
      WHERE d.id = document_tables.document_id
        AND public.get_user_library_role(d.library_id) = ANY (
          ARRAY[
            'OWNER'::public.user_role,
            'ADMIN'::public.user_role,
            'EDITOR'::public.user_role
          ]
        )
    )
  );

-- ---------------------------------------------------------------------------
-- 3. Clean up document_tables on document soft delete
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.delete_document_chunks_on_soft_delete()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  DELETE FROM public.document_chunks
  WHERE document_id = NEW.id;

  DELETE FROM public.document_tables
  WHERE document_id = NEW.id;

  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. Update update_document_with_chunks for chunk_index and p_tables
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.update_document_with_chunks(
  UUID,
  TEXT,
  JSONB,
  TEXT[],
  UUID[],
  JSONB
);

CREATE OR REPLACE FUNCTION public.update_document_with_chunks(
  p_doc_id UUID,
  p_title TEXT,
  p_content_json JSONB,
  p_tags TEXT[],
  p_author_ids UUID[],
  p_chunks JSONB,
  p_tables JSONB DEFAULT NULL
) RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF auth.uid() IS NOT NULL AND NOT EXISTS (
    SELECT 1
    FROM public.documents d
    WHERE d.id = p_doc_id
      AND public.get_user_library_role(d.library_id) = ANY (
        ARRAY[
          'OWNER'::public.user_role,
          'ADMIN'::public.user_role,
          'EDITOR'::public.user_role
        ]
      )
  ) THEN
    RAISE EXCEPTION 'Forbidden';
  END IF;

  UPDATE public.documents
  SET
    title        = p_title,
    content_json = p_content_json,
    tags         = p_tags,
    author_ids   = p_author_ids,
    updated_at   = NOW()
  WHERE id = p_doc_id;

  DELETE FROM public.document_chunks
  WHERE document_id = p_doc_id;

  INSERT INTO public.document_chunks (
    document_id,
    content,
    embedding,
    embedding_status,
    chunk_index
  )
  SELECT
    p_doc_id,
    (chunk_elem->>'content'),
    CASE
      WHEN (chunk_elem->>'embedding') IS NOT NULL AND (chunk_elem->>'embedding') <> ''
        THEN (chunk_elem->>'embedding')::extensions.vector
      ELSE NULL
    END,
    CASE
      WHEN (chunk_elem->>'embedding') IS NOT NULL AND (chunk_elem->>'embedding') <> ''
        THEN 'done'
      ELSE 'pending'
    END,
    COALESCE((chunk_elem->>'chunk_index')::int, (chunk_ord - 1)::int)
  FROM jsonb_array_elements(COALESCE(p_chunks, '[]'::jsonb))
    WITH ORDINALITY AS t(chunk_elem, chunk_ord);

  IF p_tables IS NOT NULL THEN
    DELETE FROM public.document_tables
    WHERE document_id = p_doc_id;

    INSERT INTO public.document_tables (
      document_id,
      table_index,
      section_heading,
      headers,
      rows,
      row_count
    )
    SELECT
      p_doc_id,
      COALESCE((tbl->>'table_index')::int, (tbl_ord - 1)::int),
      NULLIF(tbl->>'section_heading', ''),
      COALESCE(tbl->'headers', '[]'::jsonb),
      COALESCE(tbl->'rows', '[]'::jsonb),
      COALESCE(
        (tbl->>'row_count')::int,
        jsonb_array_length(COALESCE(tbl->'rows', '[]'::jsonb))
      )
    FROM jsonb_array_elements(p_tables)
      WITH ORDINALITY AS t(tbl, tbl_ord);
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.update_document_with_chunks(
  UUID,
  TEXT,
  JSONB,
  TEXT[],
  UUID[],
  JSONB,
  JSONB
) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.update_document_with_chunks(
  UUID,
  TEXT,
  JSONB,
  TEXT[],
  UUID[],
  JSONB,
  JSONB
) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 5. Deterministic ordering in match_document_chunks_by_tags
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.match_document_chunks_by_tags(
  filter_library_ids uuid[] DEFAULT NULL::uuid[],
  filter_tags text[] DEFAULT NULL::text[],
  match_count integer DEFAULT 5
) RETURNS TABLE(
  id uuid,
  document_id uuid,
  content text,
  similarity double precision,
  title text,
  library_name text
)
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  RETURN QUERY
  SELECT
    dc.id,
    dc.document_id,
    dc.content,
    0.95::double precision AS similarity,
    d.title,
    l.name AS library_name
  FROM public.documents d
  JOIN public.libraries l ON d.library_id = l.id
  JOIN public.document_chunks dc ON dc.document_id = d.id
  WHERE
    (
      filter_library_ids IS NULL
      OR array_length(filter_library_ids, 1) = 0
      OR d.library_id = ANY(filter_library_ids)
    )
    AND d.deleted_at IS NULL
    AND filter_tags IS NOT NULL
    AND array_length(filter_tags, 1) > 0
    AND EXISTS (
      SELECT 1
      FROM unnest(d.tags) t
      WHERE lower(t) = ANY (
        SELECT lower(ft) FROM unnest(filter_tags) ft
      )
    )
  ORDER BY
    d.updated_at DESC,
    dc.chunk_index ASC,
    dc.created_at ASC
  LIMIT match_count;
END;
$$;

-- ---------------------------------------------------------------------------
-- 6. Ordered full-document chunk retrieval (under-budget whole-doc scan)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_ordered_document_chunks(
  p_document_id uuid,
  p_filter_library_ids uuid[]
) RETURNS TABLE(
  id uuid,
  document_id uuid,
  content text,
  chunk_index integer,
  similarity double precision,
  title text,
  library_name text,
  tags text[]
)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT
    dc.id,
    dc.document_id,
    dc.content,
    dc.chunk_index,
    1.0::double precision AS similarity,
    d.title,
    l.name AS library_name,
    coalesce(d.tags, '{}'::text[]) AS tags
  FROM public.document_chunks dc
  JOIN public.documents d ON d.id = dc.document_id
  JOIN public.libraries l ON l.id = d.library_id
  WHERE dc.document_id = p_document_id
    AND d.deleted_at IS NULL
    AND p_filter_library_ids IS NOT NULL
    AND cardinality(p_filter_library_ids) > 0
    AND d.library_id = ANY(p_filter_library_ids)
  ORDER BY dc.chunk_index ASC;
$$;

REVOKE ALL ON FUNCTION public.get_ordered_document_chunks(uuid, uuid[])
  FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.get_ordered_document_chunks(uuid, uuid[])
  TO authenticated;
