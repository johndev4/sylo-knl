# Document Save & Retrieval Architecture

This document describes how Sylo saves documents, creates searchable chunks,
and embeds those chunks asynchronously.

## 1. Stored Data

Documents use several stores:

- **Canonical editor data (`documents.content_json`)**: The BlockNote JSON array
  is the source of truth for the editor.
- **Search chunks (`document_chunks`)**: Each chunk stores its text,
  `chunk_index`, optional vector `embedding`, and `embedding_status`
  (`pending`, `done`, or `failed`).
- **Structured tables (`document_tables`)**: Extracted table headers and rows
  are stored separately for structured retrieval.
- **Legacy `documents.content` column**: Removed by the Phase 3 migration.

## 2. Save Flow

Document saving is decoupled from embedding generation so the user does not
wait for an embedding-provider request.

### Sequence Diagram

```mermaid
sequenceDiagram
    autonumber
    participant Client as Web Client
    participant Server as Server Action
    participant DB as Supabase Postgres
    participant BgWorker as Next.js after() Worker
    participant AI as Embedding Provider

    Client->>Server: Save title, contentJson, tags
    Server->>Server: Convert JSON to Markdown
    Server->>Server: Extract tables and build chunks
    Server->>DB: Insert initial document row
    Server->>DB: RPC update_document_with_chunks
    Note over DB: Atomically update metadata, replace chunks,<br/>and replace structured tables
    DB-->>Server: OK
    Server->>BgWorker: Schedule processDocumentChunksInBackground()
    Server-->>Client: Return success and indexing flag

    Note over BgWorker: Runs after the response
    BgWorker->>DB: Fetch pending or failed chunks for this document
    loop Batches of 5, with a 1-second delay
        BgWorker->>AI: generateEmbeddings(batch)
        AI-->>BgWorker: Vector embeddings
        BgWorker->>DB: Write embeddings and mark chunks done
    end
```

### Create

The `createDocument` server action:

1. Validates the input and checks library permissions.
2. Converts the BlockNote JSON to Markdown.
3. Rejects Markdown shorter than 10 characters.
4. Extracts structured tables and creates indexed chunks.
5. Inserts the initial `documents` row.
6. Calls `update_document_with_chunks` with `p_chunks` and `p_tables`.

The initial row insert and the RPC are separate operations. The RPC is atomic
for document metadata, chunks, and structured tables, but it is not a transaction
that includes the initial insert.

### Update

The `updateDocument` server action:

1. Loads the document and checks permissions and optimistic-concurrency input.
2. Determines whether content or title changed semantically.
3. If content or title changed, converts the incoming and current content to
   Markdown, extracts tables, and creates chunks.
4. If content or title changed, calls `update_document_with_chunks`; this
   atomically replaces the document metadata, chunks, and structured tables.
5. If only tags or other metadata changed, updates the `documents` row directly
   without replacing chunks or tables.

The `contentModified` input is used as an optimization. When it is `false`, the
action skips content conversion unless the title also changed.

### Chunking

`chunkDocument` uses a default maximum chunk size of 1000 characters and a
default overlap of 200 characters.

- Prose chunks include the document title and current section heading as a
  prefix. The prefix is included in the chunk-size budget.
- FAQ sections are split into entries before applying FAQ-specific chunking.
- Tables are parsed separately. Table chunks repeat the title, section heading,
  and column headers, but do not split individual rows or use prose overlap.
- `chunk_index` is stored so chunks can be returned in deterministic order.

The chunker can produce a chunk larger than the configured maximum when a
prefix or a single table row cannot be shortened without losing context.

### Atomic Database Write

`update_document_with_chunks`:

- Updates `documents.content_json`, title, tags, author IDs, and `updated_at`.
- Deletes existing `document_chunks`.
- Inserts the new chunks with `embedding_status = 'pending'` and a null
  embedding.
- If `p_tables` is supplied, deletes existing `document_tables` and inserts
  the new table records.

The RPC sets `chunk_index` from each chunk's input and uses the array position
as a fallback.

## 3. Background Embedding

When the save creates chunks, the server action schedules
`processDocumentChunksInBackground(documentId)` with Next.js `after()`.

The worker:

- Fetches pending or previously failed chunks for that document.
- Processes chunks in batches of 5.
- Adds a 1-second delay between batches.
- Writes embeddings and sets `embedding_status = 'done'` concurrently.
- Stops after 50 seconds and marks the current and remaining chunks pending so
  the cron worker can continue them later.
- Marks the current batch `failed` when embedding generation fails with a
  non-rate-limit error.
- On a rate-limit error, marks the current and remaining chunks pending.
- Fetches failed chunks for the same document on a later invocation, allowing
  the worker to self-heal.

The `after()` task is asynchronous and is not awaited by the client response.
The action returns `indexing: true` when chunks were created and scheduled.

## 4. Search Behavior

Vector-search RPCs (`match_document_chunks`, `match_document_chunks_multi`,
and `match_document_chunks_scoped`) only match chunks whose
`embedding_status = 'done'`. Pending and failed chunks are therefore excluded
from vector similarity.

Tag and keyword search operate on chunk text and document metadata, so title
and tag matching remain available while embeddings are pending.

## 5. Dedicated Worker API

The optional `POST /api/embed-pending` route is a server-to-server fallback for
pending chunks:

- Authentication: `Authorization: Bearer <CRON_SECRET>`
- Processing: oldest 5 pending chunks across any document
- Recovery: if no pending chunks exist, oldest 5 failed chunks
- Response: `{ "processed": count }`

The route is normally invoked once per minute by `pg_cron`. See
[Embedding Worker Setup](EMBEDDING_API_GUIDE.md) for configuration and testing.
