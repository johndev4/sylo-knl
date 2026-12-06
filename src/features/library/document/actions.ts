'use server';

import { createClient } from '@/lib/supabase/server';
import { chunkDocument } from '@/lib/ai/chunking';
import { extractDocumentTables } from '@/lib/ai/table-parser';
import { revalidatePath } from 'next/cache';
import { after } from 'next/server';
import { processDocumentChunksInBackground } from './utils/background-embedding';
import {
  CreateDocumentInput,
  CreateDocumentInputSchema,
  DocumentIdSchema,
  UpdateDocumentInput,
  UpdateDocumentInputSchema,
} from '@/features/library/document/document-schema';
import { getUser } from '@/lib/auth/get-user';
import { serverConvertBlocksToMarkdown } from '@/lib/blocknote/transformer';
import { logger } from '@/lib/logging/logger';
import { getRequestId } from '@/lib/logging/request';
import { AppError } from '@/lib/errors/app-error';
import { ERROR_CODES } from '@/lib/errors/error-codes';
import { withActionErrorHandling } from '@/lib/errors/error-handler';

// ---------------------------------------------------------------------------
// createDocument — mirrors POST /api/documents
// ---------------------------------------------------------------------------
/**
 * Creates a new document in a library with automatic chunking and embedding generation.
 * Ensures the user has appropriate permissions and creates a personal space if needed.
 * @param input - The document creation input
 * @param input.title - The title of the document (minimum 1 character)
 * @param input.content - The content of the document (minimum 10 characters)
 * @param input.libraryId - The UUID of the library where the document will be created
 * @param input.tags - Optional array of tags to associate with the document
 */
async function createDocumentImpl(
  input: CreateDocumentInput
): Promise<{ success: true; documentId: string; indexing: boolean }> {
  const supabase = await createClient();
  const user = await getUser();
  const correlationId = getRequestId();
  const startedAt = performance.now();
  logger.info('Create document action started', {
    correlationId,
    userId: user.id,
  });

  const parsed = CreateDocumentInputSchema.safeParse(input);
  if (!parsed.success) {
    throw parsed.error;
  }
  const { title, contentJson, libraryId, tags } = parsed.data;

  // Ensure personal space exists when targeting it
  if (libraryId === user.id) {
    const { data: existingSpace, error: existingSpaceError } = await supabase
      .from('libraries')
      .select('id')
      .eq('id', user.id)
      .maybeSingle();
    if (existingSpaceError) {
      throw new AppError(ERROR_CODES.DATABASE_ERROR, undefined, {
        cause: existingSpaceError,
      });
    }
    if (!existingSpace) {
      const { error: libraryError } = await supabase
        .from('libraries')
        .insert({ id: user.id, name: 'Personal Knowledge Base' });
      if (libraryError) {
        throw new AppError(ERROR_CODES.DATABASE_ERROR, undefined, {
          cause: libraryError,
        });
      }
      const { error: memberError } = await supabase
        .from('library_members')
        .insert({ library_id: user.id, user_id: user.id, role: 'OWNER' });
      if (memberError) {
        throw new AppError(ERROR_CODES.DATABASE_ERROR, undefined, {
          cause: memberError,
        });
      }
    }
  }

  const { data: membership, error: membershipError } = await supabase
    .from('library_members')
    .select('library_id, role')
    .eq('library_id', libraryId)
    .eq('user_id', user.id)
    .single();

  if (membershipError && membershipError.code !== 'PGRST116') {
    throw new AppError(ERROR_CODES.DATABASE_ERROR, undefined, {
      cause: membershipError,
    });
  }
  if (!membership || membership.role === 'VIEWER') {
    throw new AppError(ERROR_CODES.FORBIDDEN);
  }

  const markdown = await serverConvertBlocksToMarkdown(contentJson);
  if (markdown.trim().length < 10) {
    throw new AppError(
      ERROR_CODES.VALIDATION_ERROR,
      'Document content must be at least 10 characters long.'
    );
  }

  const tables = extractDocumentTables({ contentJson, markdown });
  const chunks = chunkDocument({ title, markdown, tables });

  // Store Document
  const { data: document, error: docError } = await supabase
    .from('documents')
    .insert({
      title,
      content_json: contentJson,
      library_id: libraryId,
      tags: tags || [],
      author_ids: [user.id],
    })
    .select('id')
    .single();

  if (docError || !document) {
    throw new AppError(ERROR_CODES.DATABASE_ERROR, undefined, {
      cause: docError,
    });
  }

  // Store Document, Chunks, and Structured Tables Atomically (embeddings generated asynchronously)
  const { error: saveError } = await supabase.rpc(
    'update_document_with_chunks',
    {
      p_doc_id: document.id,
      p_title: title,
      p_content_json: contentJson,
      p_tags: tags || [],
      p_author_ids: [user.id],
      p_chunks: chunks.map((chunk) => ({
        content: chunk.content,
        chunk_index: chunk.chunkIndex,
      })),
      p_tables: tables.map((table) => ({
        table_index: table.tableIndex,
        section_heading: table.sectionHeading,
        headers: table.headers,
        rows: table.rows,
        row_count: table.rowCount,
      })),
    }
  );

  if (saveError) {
    throw new AppError(ERROR_CODES.DATABASE_ERROR, undefined, {
      cause: saveError,
    });
  }

  // Schedule background embedding without blocking the user response (server-after-nonblocking)
  if (chunks.length > 0) {
    after(async () => {
      await processDocumentChunksInBackground(document.id);
    });
  }

  revalidatePath(`/hub/libraries/${libraryId}/documents`);
  logger.info('Create document action completed', {
    correlationId,
    userId: user.id,
    libraryId,
    documentId: document.id,
    duration: Math.round(performance.now() - startedAt),
  });

  return {
    success: true,
    documentId: document.id,
    indexing: chunks.length > 0,
  };
}

// ---------------------------------------------------------------------------
// updateDocument — mirrors PUT /api/documents/[docId]
// ---------------------------------------------------------------------------
/**
 * Updates an existing document with new content, title, or tags.
 * Performs optimistic concurrency control and regenerates embeddings if content changes.
 * @param docId - The UUID of the document to update
 * @param input - The document update input
 * @param input.title - The new title of the document (minimum 1 character)
 * @param input.content - The new content of the document (minimum 10 characters)
 * @param input.tags - Optional array of tags to associate with the document
 * @param input.lastUpdatedAt - Optional timestamp for optimistic concurrency control
 */
async function updateDocumentImpl(
  docId: string,
  input: UpdateDocumentInput
): Promise<{
  success: true;
  document: { updated_at: string };
  indexing: boolean;
}> {
  const supabase = await createClient();
  const user = await getUser();
  const correlationId = getRequestId();
  const startedAt = performance.now();
  logger.info('Update document action started', {
    correlationId,
    userId: user.id,
    documentId: docId,
  });

  const parsedDocId = DocumentIdSchema.parse(docId);
  const parsed = UpdateDocumentInputSchema.safeParse(input);
  if (!parsed.success) {
    throw parsed.error;
  }
  const { title, contentJson, tags, lastUpdatedAt, contentModified } =
    parsed.data;

  const { data: currentDoc, error: docError } = await supabase
    .from('documents')
    .select('library_id, title, updated_at, author_ids, content_json')
    .eq('id', parsedDocId)
    .is('deleted_at', null)
    .single();

  if (docError && docError.code !== 'PGRST116') {
    throw new AppError(ERROR_CODES.DATABASE_ERROR, undefined, {
      cause: docError,
    });
  }
  if (!currentDoc) {
    throw new AppError(ERROR_CODES.RESOURCE_NOT_FOUND);
  }

  // Check RBAC
  const { data: membership, error: membershipError } = await supabase
    .from('library_members')
    .select('role')
    .eq('library_id', currentDoc.library_id)
    .eq('user_id', user.id)
    .single();

  if (membershipError && membershipError.code !== 'PGRST116') {
    throw new AppError(ERROR_CODES.DATABASE_ERROR, undefined, {
      cause: membershipError,
    });
  }
  if (!membership || membership.role === 'VIEWER') {
    throw new AppError(ERROR_CODES.FORBIDDEN);
  }

  // OCC check
  if (lastUpdatedAt) {
    const currentUpdated = new Date(currentDoc.updated_at).getTime();
    const clientUpdated = new Date(lastUpdatedAt).getTime();
    if (currentUpdated > clientUpdated) {
      throw new AppError(
        ERROR_CODES.CONFLICT,
        'Conflict: Document was edited by another user. Please refresh to get the latest version.'
      );
    }
  }

  let updatedAuthorIds = currentDoc.author_ids || [];
  if (!updatedAuthorIds.includes(user.id)) {
    updatedAuthorIds = [...updatedAuthorIds, user.id];
  }

  // Semantic content (or title) change detection (async-cheap-condition-before-await)
  let contentChanged = false;
  let markdown = '';
  let chunks: ReturnType<typeof chunkDocument> = [];
  let tables: ReturnType<typeof extractDocumentTables> = [];

  if (contentModified !== false || title.trim() !== currentDoc.title.trim()) {
    const incomingMarkdown = await serverConvertBlocksToMarkdown(contentJson);
    const currentMarkdown = await serverConvertBlocksToMarkdown(
      currentDoc.content_json
    );

    if (
      incomingMarkdown.trim() !== currentMarkdown.trim() ||
      title.trim() !== currentDoc.title.trim()
    ) {
      contentChanged = true;
      markdown = incomingMarkdown;

      if (markdown.trim().length < 10) {
        throw new AppError(
          ERROR_CODES.VALIDATION_ERROR,
          'Document content must be at least 10 characters long.'
        );
      }

      tables = extractDocumentTables({ contentJson, markdown });
      chunks = chunkDocument({ title, markdown, tables });
    }
  }

  // Save document, chunks, and structured tables atomically if content or title changed
  if (contentChanged) {
    const { error: saveError } = await supabase.rpc(
      'update_document_with_chunks',
      {
        p_doc_id: docId,
        p_title: title,
        p_content_json: contentJson,
        p_tags: tags || [],
        p_author_ids: updatedAuthorIds,
        p_chunks: chunks.map((chunk) => ({
          content: chunk.content,
          chunk_index: chunk.chunkIndex,
        })),
        p_tables: tables.map((table) => ({
          table_index: table.tableIndex,
          section_heading: table.sectionHeading,
          headers: table.headers,
          rows: table.rows,
          row_count: table.rowCount,
        })),
      }
    );

    if (saveError) {
      throw new AppError(ERROR_CODES.DATABASE_ERROR, undefined, {
        cause: saveError,
      });
    }
  } else {
    const { error: updateError } = await supabase
      .from('documents')
      .update({
        title,
        content_json: contentJson,
        tags: tags || [],
        author_ids: updatedAuthorIds,
        updated_at: new Date().toISOString(),
      })
      .eq('id', docId);

    if (updateError) {
      throw new AppError(ERROR_CODES.DATABASE_ERROR, undefined, {
        cause: updateError,
      });
    }
  }

  // Schedule background embedding without blocking the user response (server-after-nonblocking)
  if (contentChanged && chunks.length > 0) {
    after(async () => {
      await processDocumentChunksInBackground(docId);
    });
  }

  revalidatePath(`/hub/libraries/${currentDoc.library_id}/documents/${docId}`);
  logger.info('Update document action completed', {
    correlationId,
    userId: user.id,
    documentId: docId,
    duration: Math.round(performance.now() - startedAt),
  });

  return {
    success: true,
    document: { updated_at: new Date().toISOString() },
    indexing: contentChanged && chunks.length > 0,
  };
}

// ---------------------------------------------------------------------------
// deleteDocument — mirrors DELETE /api/documents/[docId]
// ---------------------------------------------------------------------------
/**
 * Soft deletes a document by setting its deleted_at timestamp.
 * Ensures the user has appropriate permissions before deletion.
 * @param docId - The UUID of the document to delete
 */
async function deleteDocumentImpl(docId: string): Promise<{ success: true }> {
  const supabase = await createClient();
  const user = await getUser();
  const parsedDocId = DocumentIdSchema.parse(docId);
  const correlationId = getRequestId();
  const startedAt = performance.now();
  logger.info('Delete document action started', {
    correlationId,
    userId: user.id,
    documentId: parsedDocId,
  });

  const { data: currentDoc, error: docError } = await supabase
    .from('documents')
    .select('library_id, author_ids')
    .eq('id', parsedDocId)
    .is('deleted_at', null)
    .single();

  if (docError && docError.code !== 'PGRST116') {
    throw new AppError(ERROR_CODES.DATABASE_ERROR, undefined, {
      cause: docError,
    });
  }
  if (!currentDoc) {
    throw new AppError(ERROR_CODES.RESOURCE_NOT_FOUND);
  }

  // Check RBAC
  const { data: membership, error: membershipError } = await supabase
    .from('library_members')
    .select('role')
    .eq('library_id', currentDoc.library_id)
    .eq('user_id', user.id)
    .single();

  if (membershipError && membershipError.code !== 'PGRST116') {
    throw new AppError(ERROR_CODES.DATABASE_ERROR, undefined, {
      cause: membershipError,
    });
  }
  if (!membership || membership.role === 'VIEWER') {
    throw new AppError(ERROR_CODES.FORBIDDEN);
  }

  // EDITORS cannot delete documents they did not author
  if (membership.role === 'EDITOR') {
    const isAuthor = (currentDoc.author_ids || []).includes(user.id);
    if (!isAuthor) {
      throw new AppError(
        ERROR_CODES.FORBIDDEN,
        'Editors can only delete documents they created.'
      );
    }
  }

  const { error: deleteError } = await supabase
    .from('documents')
    .update({ deleted_at: new Date().toISOString() })
    .eq('id', parsedDocId);

  if (deleteError) {
    throw new AppError(ERROR_CODES.DATABASE_ERROR, undefined, {
      cause: deleteError,
    });
  }

  revalidatePath(`/hub/libraries/${currentDoc.library_id}/documents`);
  logger.info('Delete document action completed', {
    correlationId,
    userId: user.id,
    documentId: parsedDocId,
    duration: Math.round(performance.now() - startedAt),
  });

  return { success: true };
}

export async function createDocument(input: CreateDocumentInput) {
  return withActionErrorHandling(() => createDocumentImpl(input), {
    action: 'createDocument',
  });
}

export async function updateDocument(
  docId: string,
  input: UpdateDocumentInput
) {
  return withActionErrorHandling(() => updateDocumentImpl(docId, input), {
    action: 'updateDocument',
    documentId: docId,
  });
}

export async function deleteDocument(docId: string) {
  return withActionErrorHandling(() => deleteDocumentImpl(docId), {
    action: 'deleteDocument',
    documentId: docId,
  });
}
