# Structured Table Retrieval Recommendation

## 1. Investigation Summary & Observed Failure Modes

Probing the current RAG pipeline (`src/lib/ai/chunking.ts`, `src/lib/ai/rag/query-analyzer.ts`, `src/lib/ai/rag/retrieve.ts`, `src/lib/ai/rag/pipeline.ts`, and `src/lib/ai/rag/context-builder.ts`) against the two Detective Conan documents stored in the local Supabase database (`qwen3-embedding:0.6b` + `qwen3:8b`) revealed five concrete failure modes:

### Observed Data & Chunking State in Local DB
- **`Detective Conan: Episode Selections`**:
  - Stored BlockNote `content_json` has `headerRows: 0` with `71` total rows: row `0` holds bold header labels (`Watch Order`, `Anime Ep #`, `Story Arc`, `Arc Ep #`, `Episode Title`) and rows `1..70` are `70` data rows (`Conan vs. the Black Organization`: `14`, `Rivals of the Great Detective`: `19`, `FBI Intervention`: `25`, `Clash of the Red and Black`: `12`).
  - `serverConvertBlocksToMarkdown` emits an empty GFM header row (`| | | | | |`) above `| **Watch Order** | ... |` when `headerRows === 0`.
  - Stored as `17` chunks (`17,250` total chars, ~`4,313` estimated tokens), all sharing a single `created_at` timestamp (`1` distinct timestamp).
  - `chunkText` splits on `.`, `!`, and `?`, causing mid-cell splits on `Conan vs. the Black Organization` (splitting after `vs.`), mid-row splits at chunk boundaries, and loss of table column headers in chunks `1..16`.
- **`Detective Conan Anime Series`**:
  - Stored BlockNote `content_json` has `headerRows: 1` with `642` total rows (`1` header row `Anime Ep #`, `Episode Title`, `Air Date`, and `641` data rows).
  - Stored as `42` chunks (`103,171` total chars, ~`25,793` estimated tokens), all sharing a single `created_at` timestamp (`1` distinct timestamp).
  - Rows lacking `.`, `!`, or `?` accumulate into oversized chunks (e.g., Chunk `1` is `4,722` chars) until punctuation like `!` or `.` triggers a split mid-row.

### Observed Retrieval Probe Results (4 Question Types)
1. **Existence (negative check)**: *"Is episode 195 included in the episode selections list?"*
   - Keyword RPC returned `12` chunks: `7` from `Detective Conan Anime Series` (where episode `195` exists) and `5` from `Episode Selections`.
   - Vector RPC returned `8` chunks (`5` `Episode Selections`, `3` `Anime Series`); the top 3 vector hits (`0.5767`, `0.5462`, `0.4989`) were intro/note prose in `Episode Selections` rather than table rows.
   - Result: Episode `195` from `Anime Series` leaks into context while `Episode Selections` is incomplete, causing false positives or guessing from neighbors (`193`).
2. **Mapping lookup**: *"What is the anime episode equivalent of episode 1 of the 'Conan vs. the Black Organization' arc in the episode selections?"*
   - Keyword RPC returned `12` chunks (`8` `Anime Series`, `4` `Episode Selections`).
   - Top 3 vector hits (`0.6877`, `0.6454`, `0.6438`) were document overview/intro prose, not row `1`. Even when table chunks arrive, headers are missing and rows are split on `vs.`.
3. **Count (whole table)**: *"How many manga canon episodes does the anime series have?"*
   - Both documents share identical tags (`["DETECTIVE CONAN", "CASE CLOSED", "ANIME"]`). `match_document_chunks_by_tags` orders by `d.updated_at DESC`, so all `16` tag chunks came from `Episode Selections` (updated slightly later) and `0` came from `Anime Series`.
   - `Anime Series` has `42` chunks while `retrievalLimit` is `30`, and `mergeAndRankChunks(..., 30)` mixes `Anime Series`, `Episode Selections`, and unrelated documents (`Linux Permissions`, `Web App Version Info Placement`, `Nginx`) returned by keyword `OR` matching.
4. **Count (within group)**: *"How many episodes are in the 'Conan vs. the Black Organization' arc of the episode selections?"*
   - Keyword RPC returned `30` chunks split evenly (`15` `Anime Series`, `15` `Episode Selections`).
   - `Conan vs. the Black Organization` rows in `Episode Selections` were repeatedly split mid-cell on `vs.`, and the LLM must manually count across partial chunks.

---

## 2. Problem-by-Problem Options & Tradeoffs

### Problem 1: Table rows are split or lose their headers

| Option | Accuracy | Latency (Ollama) | Storage | Complexity | Migration Risk | Guardrail Impact |
|---|---|---|---|---|---|---|
| **A. Grouped row-aware chunks (title + section + headers repeated per ~1,000-char chunk)** | High for semantic/general queries; zero mid-row/mid-cell splits | Low (keeps chunk count moderate, e.g., ~50–110 chunks vs 641) | Low (~1.1x current chunk rows) | Low–Medium | Low (additive re-chunking) | Neutral; preserves untrusted-data framing |
| **B. One chunk per row (title + section + headers repeated in every row)** | Very high single-row recall | Very high save/embed latency (641+ embeddings per large doc; >2 min on rate-limited APIs) | High (10x–15x chunk rows) | Low | Low | Neutral |
| **C. Keep each entire table as 1 chunk** | Low for large tables (dilutes vector similarity; exceeds embedding model context) | Low embed count, risks embedding failure on 103 KB tables | Minimal | Low | Low | High risk of truncation |

**Chosen Option: Option A (Grouped row-aware chunks) paired with structured table extraction (Problem 3).**  
It prevents all mid-row/mid-cell `.!?` splits and keeps column headers + document title + section heading attached to every chunk, without creating 641+ embedding calls per save.

---

### Problem 2: Chunk order is arbitrary

| Option | Accuracy | Latency (Ollama) | Storage | Complexity | Migration Risk | Guardrail Impact |
|---|---|---|---|---|---|---|
| **A. Add `chunk_index INTEGER NOT NULL` to `document_chunks` + backfill + ordered RPCs** | Deterministic document order for whole-doc and tag scans | Negligible (indexed `(document_id, chunk_index)`) | +4 bytes/row + index | Low | Low (single `ALTER TABLE` + `ROW_NUMBER()` backfill) | Preserves RLS and soft-delete filters |
| **B. Stagger `created_at` per row on insert** | Fragile; breaks if rows are updated or copied | Negligible | None | Low | Medium (hacky) | Neutral |
| **C. Reconstruct order at read time from `content_json`** | Accurate but ignores chunk table | Extra DB fetch + BlockNote transform per query | None | Medium | None | Neutral |

**Chosen Option: Option A (`chunk_index` column + backfill + `(document_id, chunk_index)` index).**  
Clean, idiomatic Postgres ordering that makes `match_document_chunks_by_tags` and ordered document scans deterministic.

---

### Problem 3: Top-k retrieval cannot count (and Problem 4: Negative answers are unreliable)

| Option | Accuracy | Latency (Ollama) | Storage | Complexity | Migration Risk | Guardrail Impact |
|---|---|---|---|---|---|---|
| **A. Structured store `public.document_tables` (JSONB headers + rows) with RLS + code-side filtering & counting** | Exact (`100%` deterministic counts, strict numeric/column matching, explicit `0`-match negative proofs) | Fast (<5 ms filtering in TS; eliminates multi-chunk LLM counting errors) | Low (1 row per table; ~70 KB for 641 rows) | Medium | Low (new table with RLS matching `document_chunks`) | Fully respects user RLS, `libraryIds`, `mentionScope`, and `deleted_at IS NULL` |
| **B. Normalized `document_table_rows` SQL table + dynamic SQL/JSONB queries** | High, but rigid for fuzzy header aliases (`ep #` vs `Anime Ep #`) | Fast SQL, multiple round-trips for candidate matching | High (1 row per table cell/row; up to 500k rows/library) | High | Medium | Requires careful RPC scoping & RLS |
| **C. Whole-document scan + LLM counting** | Unreliable on local 8B models (hallucinates counts on 70–641 rows; fails token budget on 25.8K-token docs) | High prefill latency on Ollama | None | Low | None | Weak negative answers when doc exceeds budget |

**Chosen Option: Option A (`public.document_tables` + TypeScript deterministic filtering/counting + extended Query Analyzer).**  
Given Sylo's MVP limits (`500` docs/library, `1,000` blocks/doc), storing parsed tables per document in `document_tables` protected by RLS matching `document_chunks` keeps Postgres schema simple while giving TypeScript full flexibility to normalize headers (including `headerRows: 0` BlockNote tables), scope strictly to the named document, compute exact counts in code, and pass verified `0`-match facts for negative checks.

---

### Problem 5: Local model context is limited

| Option | Accuracy | Latency (Ollama) | Storage | Complexity | Migration Risk | Guardrail Impact |
|---|---|---|---|---|---|---|
| **A. Configurable `RAG_CONTEXT_TOKEN_BUDGET` (default `3000`, or `60%` of `OLLAMA_NUM_CTX` when set) + optional `OLLAMA_NUM_CTX` passthrough** | Prevents silent Ollama context truncation; small docs fit whole, large docs fall back to row chunks / capped matched rows | Predictable bounded prefill time on `qwen3:8b` | None | Low | None | Keeps system prompt, guardrails, and citations intact |
| **B. Fixed character cap (e.g. `12,000` chars) without env config** | Works for `4096` `num_ctx`, cannot scale for `8192+` or Gemini | Predictable | None | Very low | None | Neutral |
| **C. Provider-specific hardcoded budgets only** | Harder to tune per deployment | Varies | None | Low | None | Neutral |

**Chosen Option: Option A (`RAG_CONTEXT_TOKEN_BUDGET` with `3000` default / `OLLAMA_NUM_CTX` derivation + passthrough).**  
`3,000` context tokens (~`12,000` chars) leaves ~`1,096` tokens for system instructions, conversation history, and generation inside Ollama's default `4096` context window while letting operators scale up when `OLLAMA_NUM_CTX` (e.g., `8192` or `16384`) or Google Gemini is configured.

---

## 3. Evaluation of Initial Ideas

| Idea | Verdict | Evidence & Rationale |
|---|---|---|
| **Idea 1: Keep each table as one unit vs. index rows separately with headers & title repeated** | **Changed → Hybrid (Grouped row chunks + structured table store)** | A single chunk per table fails on `Detective Conan Anime Series` (`103,171` chars), exceeding embedding context limits and diluting semantic similarity. Conversely, 1 chunk per row generates `641` embeddings for one document save. Grouping rows into ~`1,000`-char boundary-safe chunks with document title, section heading, and table headers repeated gives clean vector/keyword retrieval, while `document_tables` handles exact row lookups. |
| **Idea 2: Hybrid retrieval to pick candidate docs, then scan whole doc if under token budget** | **Kept as bounded fallback for `list`/`general`, Rejected as primary for `count`/`lookup`/`existence`** | Empirical measurements show `Detective Conan Anime Series` is ~`25,793` tokens (exceeds local Ollama `num_ctx`), and both Conan docs share identical tags (`["DETECTIVE CONAN", "CASE CLOSED", "ANIME"]`). Tag-based candidate selection picked the wrong document on the whole-table count probe, and local 8B models cannot reliably count dozens/hundreds of rows. Whole-doc scan is retained only for `list`/`general` queries when a scoped document fits `RAG_CONTEXT_TOKEN_BUDGET`. |
| **Idea 3: Parse table rows into a structured store at save time; answer 4 question types in code, LLM phrases** | **Kept (Core Solution)** | Solves all 4 question types deterministically: exact whole-table and group counts computed in code, strict numeric matching prevents neighbor hallucination on negative checks, and document-title scoring prevents cross-document mixing when tags overlap. |
| **Idea 4: Extend query analyzer to return intent (`lookup`, `count`, `list`, `general` + `existence`), column filters, and target document hint** | **Kept with Zod + deterministic fallback** | Small local models (`qwen3:8b`) occasionally emit malformed JSON or omit a column hint. Validating analyzer output with Zod and layering a deterministic regex/fuzzy fallback guarantees structured queries still route accurately even when LLM analysis degrades. |

---

## 4. Guardrail & Security Alignment

- **Fast paths & precedence**: `isDocumentActionRequest` → `isUserCorrection` → `isConversationalOnly` → `needsClarification && !hasMentionScope` → retrieval → `isOutOfScope` decline (only when both chunk retrieval and structured retrieval find nothing and `!hasMentionScope`).
- **RLS & Authorization**: All runtime reads in `structured-retrieve.ts` and `retrieve.ts` use the user-scoped server Supabase client (`createClient()`), never the service-role key. `document_tables` RLS mirrors `document_chunks`, and `deleted_at IS NULL` is enforced on every query and cleaned up by the soft-delete trigger.
- **Untrusted-data fence, citations, & tone**: Structured results are rendered inside the untrusted-data section with exact `[Document Title](document_url)` hyperlinks, `DATE_TIME_FORMAT_GUIDELINES`, and Sylo's concise librarian persona.
- **Zero new dependencies**: Implemented using existing `@blocknote/core` types, Zod, and TypeScript.
