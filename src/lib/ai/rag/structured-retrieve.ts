import { createClient } from '@/lib/supabase/server';
import { logger } from '@/lib/logging/logger';
import type {
  AnalyzedQuery,
  QueryIntent,
  StructuredFilter,
} from './query-analyzer';
import type { ScopedRetrievalFilters } from './retrieve';

export interface StoredDocumentTable {
  documentId: string;
  documentTitle: string;
  libraryId: string;
  libraryName: string;
  tags: string[];
  tableIndex: number;
  sectionHeading: string | null;
  headers: string[];
  rows: string[][];
  rowCount: number;
}

export interface StructuredRetrievalResult {
  intent: QueryIntent;
  documentId: string;
  documentTitle: string;
  documentUrl: string;
  libraryName: string;
  sectionHeading: string | null;
  headers: string[];
  totalTableRows: number;
  matchedCount: number;
  matchedRows: string[][];
  appliedFilters: StructuredFilter[];
  strictDocumentScoped: boolean;
  exists?: boolean;
}

const GENERIC_HINT_WORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'document',
  'doc',
  'does',
  'entries',
  'entry',
  'from',
  'guide',
  'have',
  'how',
  'in',
  'included',
  'is',
  'item',
  'items',
  'list',
  'listed',
  'many',
  'of',
  'on',
  'row',
  'rows',
  'table',
  'the',
  'to',
  'what',
  'which',
]);

function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\bvs\./g, 'vs')
    .replace(/[^a-z0-9\s'/-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenizeMeaningful(value: string): string[] {
  return normalizeText(value)
    .split(/\s+/)
    .filter((token) => token.length > 1 && !GENERIC_HINT_WORDS.has(token));
}

function expandColumnTokens(tokens: string[]): Set<string> {
  const expanded = new Set(tokens);
  for (const token of tokens) {
    if (token === 'ep' || token === 'episode' || token === 'episodes') {
      expanded.add('ep');
      expanded.add('episode');
    }
    if (token === 'num' || token === 'no' || token === 'number') {
      expanded.add('num');
      expanded.add('number');
    }
    if (token === 'dept' || token === 'department') {
      expanded.add('dept');
      expanded.add('department');
    }
    if (token === 'qty' || token === 'quantity') {
      expanded.add('qty');
      expanded.add('quantity');
    }
  }
  return expanded;
}

function scoreColumnHeaderMatch(header: string, columnHint: string): number {
  const headerNorm = normalizeText(header);
  const hintNorm = normalizeText(columnHint);
  if (!headerNorm || !hintNorm) return 0;

  if (headerNorm === hintNorm) return 100;

  const headerTokens = expandColumnTokens(
    headerNorm.split(/\s+/).filter(Boolean)
  );
  const hintTokens = hintNorm.split(/\s+/).filter(Boolean);
  if (hintTokens.length === 0) return 0;

  let matched = 0;
  for (const token of hintTokens) {
    const tokenExpanded = expandColumnTokens([token]);
    let found = false;
    for (const candidate of tokenExpanded) {
      if (headerTokens.has(candidate)) {
        found = true;
        break;
      }
    }
    if (found) matched += 1;
  }

  if (matched === 0) return 0;
  if (matched === hintTokens.length) {
    return 70 + Math.min(20, matched * 5);
  }
  return Math.round((matched / hintTokens.length) * 50);
}

function resolveColumnIndices(
  headers: string[],
  columnHint?: string
): number[] {
  if (!columnHint || !columnHint.trim()) {
    return headers.map((_, idx) => idx);
  }

  const scored = headers
    .map((header, idx) => ({
      idx,
      score: scoreColumnHeaderMatch(header, columnHint),
    }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score);

  if (scored.length === 0) {
    return headers.map((_, idx) => idx);
  }

  const topScore = scored[0].score;
  return scored
    .filter((entry) => entry.score >= topScore - 10)
    .map((entry) => entry.idx);
}

function cellMatchesValue(cell: string, filterValue: string): boolean {
  const cellNorm = normalizeText(cell);
  const valNorm = normalizeText(filterValue);
  if (!cellNorm || !valNorm) return false;

  if (/^\d+(?:\.\d+)?$/.test(valNorm)) {
    if (/^\d+(?:\.\d+)?$/.test(cellNorm)) {
      return Number(cellNorm) === Number(valNorm);
    }
    const tokenBoundary = new RegExp(
      `(?:^|\\b)${valNorm.replace('.', '\\.')}(?:\\b|$)`
    );
    return tokenBoundary.test(cellNorm);
  }

  if (/^[a-z]{1,4}-?\d+$/i.test(valNorm) || valNorm.length <= 4) {
    const escaped = valNorm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const codeBoundary = new RegExp(`(?:^|\\b)${escaped}(?:\\b|$)`, 'i');
    return codeBoundary.test(cellNorm);
  }

  return cellNorm === valNorm || cellNorm.includes(valNorm);
}

function rowMatchesFilters(
  row: string[],
  headers: string[],
  filters: StructuredFilter[]
): boolean {
  for (const filter of filters) {
    const candidateCols = resolveColumnIndices(headers, filter.columnHint);
    const matchedAnyCol = candidateCols.some((colIdx) =>
      cellMatchesValue(row[colIdx] ?? '', filter.value)
    );
    if (!matchedAnyCol) {
      return false;
    }
  }
  return true;
}

function pruneDocumentLevelFilters(
  table: StoredDocumentTable,
  filters: StructuredFilter[]
): StructuredFilter[] {
  const titleAndSection = normalizeText(
    `${table.documentTitle} ${table.sectionHeading ?? ''}`
  );

  return filters.filter((filter) => {
    const valNorm = normalizeText(filter.value);
    if (!valNorm) return false;

    const matchesAnyCell = table.rows.some((row) =>
      resolveColumnIndices(table.headers, filter.columnHint).some((colIdx) =>
        cellMatchesValue(row[colIdx] ?? '', filter.value)
      )
    );

    if (
      !matchesAnyCell &&
      !filter.columnHint &&
      titleAndSection.includes(valNorm)
    ) {
      return false;
    }

    return true;
  });
}

function scoreTableCandidate(
  table: StoredDocumentTable,
  queryText: string,
  targetDocumentHint: string,
  filters: StructuredFilter[],
  mentionScope?: ScopedRetrievalFilters
): {
  titleSectionScore: number;
  headerScore: number;
  matchedRowCount: number;
  totalScore: number;
  effectiveFilters: StructuredFilter[];
} {
  let titleSectionScore = 0;

  if (mentionScope?.documentIds.includes(table.documentId)) {
    titleSectionScore += 150;
  }

  const titleNorm = normalizeText(table.documentTitle);
  const sectionNorm = normalizeText(table.sectionHeading ?? '');
  const hintNorm = normalizeText(targetDocumentHint);

  if (hintNorm && hintNorm.length >= 3) {
    if (titleNorm.includes(hintNorm)) {
      titleSectionScore += 70;
    }
    if (sectionNorm && sectionNorm.includes(hintNorm)) {
      titleSectionScore += 45;
    }
    const hintTokens = tokenizeMeaningful(targetDocumentHint);
    for (const token of hintTokens) {
      if (titleNorm.includes(token)) titleSectionScore += 25;
      if (sectionNorm.includes(token)) titleSectionScore += 18;
    }
  }

  const queryTokens = tokenizeMeaningful(queryText);
  for (const token of queryTokens) {
    if (titleNorm.includes(token)) titleSectionScore += 12;
    if (sectionNorm.includes(token)) titleSectionScore += 10;
  }

  let headerScore = 0;
  const headerJoined = normalizeText(table.headers.join(' '));
  for (const token of queryTokens) {
    if (headerJoined.includes(token)) headerScore += 8;
  }
  for (const f of filters) {
    if (f.columnHint) {
      for (const h of table.headers) {
        if (scoreColumnHeaderMatch(h, f.columnHint) >= 50) {
          headerScore += 12;
        }
      }
    }
  }

  const effectiveFilters = pruneDocumentLevelFilters(table, filters);
  const matchedRows =
    effectiveFilters.length > 0
      ? table.rows.filter((row) =>
          rowMatchesFilters(row, table.headers, effectiveFilters)
        )
      : table.rows;

  // For queries with filters, give a small tie-breaker when title/section scores are tied
  const rowAffinity =
    effectiveFilters.length > 0 && matchedRows.length > 0 ? 5 : 0;

  return {
    titleSectionScore,
    headerScore,
    matchedRowCount: matchedRows.length,
    totalScore: titleSectionScore + headerScore + rowAffinity,
    effectiveFilters,
  };
}

/**
 * Pure deterministic structured query evaluation over preloaded tables.
 * Exported separately so unit tests can exercise both fixture and
 * synthetic schemas without requiring a live Postgres instance.
 */
export function evaluateStructuredTablesQuery(
  tables: StoredDocumentTable[],
  queryText: string,
  analysis: Pick<
    AnalyzedQuery,
    'intent' | 'targetDocumentHint' | 'structuredFilters'
  >,
  mentionScope?: ScopedRetrievalFilters
): StructuredRetrievalResult | null {
  if (tables.length === 0) {
    return null;
  }

  const intent = analysis.intent ?? 'general';
  if (intent === 'general') {
    return null;
  }

  const filters = analysis.structuredFilters ?? [];
  const targetHint = analysis.targetDocumentHint ?? '';

  const scored = tables
    .map((table) => ({
      table,
      score: scoreTableCandidate(
        table,
        queryText,
        targetHint,
        filters,
        mentionScope
      ),
    }))
    .sort((a, b) => {
      // Strongly prefer document title/section scoping first when present
      if (b.score.titleSectionScore !== a.score.titleSectionScore) {
        return b.score.titleSectionScore - a.score.titleSectionScore;
      }
      if (b.score.totalScore !== a.score.totalScore) {
        return b.score.totalScore - a.score.totalScore;
      }
      return a.table.tableIndex - b.table.tableIndex;
    });

  const best = scored[0];
  if (!best) {
    return null;
  }

  const normalizedTargetHint = normalizeText(targetHint);
  const normalizedDocumentTitle = normalizeText(best.table.documentTitle);
  const normalizedSectionHeading = normalizeText(
    best.table.sectionHeading ?? ''
  );
  const strictDocumentScoped =
    mentionScope?.documentIds.includes(best.table.documentId) === true ||
    (normalizedTargetHint.length >= 3 &&
      (normalizedDocumentTitle.includes(normalizedTargetHint) ||
        normalizedSectionHeading.includes(normalizedTargetHint)));

  if (
    !strictDocumentScoped &&
    best.score.headerScore === 0 &&
    filters.length === 0
  ) {
    return null;
  }

  const chosen = best.table;
  const effectiveFilters = best.score.effectiveFilters;
  const matchedRows =
    effectiveFilters.length > 0
      ? chosen.rows.filter((row) =>
          rowMatchesFilters(row, chosen.headers, effectiveFilters)
        )
      : chosen.rows;

  const documentUrl = `/hub/libraries/${encodeURIComponent(chosen.libraryId)}/documents/${encodeURIComponent(chosen.documentId)}`;

  return {
    intent,
    documentId: chosen.documentId,
    documentTitle: chosen.documentTitle,
    documentUrl,
    libraryName: chosen.libraryName,
    sectionHeading: chosen.sectionHeading,
    headers: chosen.headers,
    totalTableRows: chosen.rowCount,
    matchedCount: matchedRows.length,
    matchedRows,
    appliedFilters: effectiveFilters,
    strictDocumentScoped,
    ...(intent === 'existence' ? { exists: matchedRows.length > 0 } : {}),
  };
}

interface JoinedTableRow {
  table_index: number;
  section_heading: string | null;
  headers: unknown;
  rows: unknown;
  row_count: number;
  documents: {
    id: string;
    title: string;
    library_id: string;
    tags: string[] | null;
    deleted_at: string | null;
    libraries: { name: string } | Array<{ name: string }> | null;
  } | null;
}

/**
 * Retrieve and evaluate structured document tables using the authenticated
 * server Supabase client (respecting RLS, libraryIds, mentionScope, and soft deletes).
 */
export async function retrieveStructuredTableResults(
  queryText: string,
  analysis: Pick<
    AnalyzedQuery,
    'intent' | 'targetDocumentHint' | 'structuredFilters'
  >,
  libraryIds: string[],
  mentionScope?: ScopedRetrievalFilters
): Promise<StructuredRetrievalResult | null> {
  if (libraryIds.length === 0) {
    return null;
  }

  const intent = analysis.intent ?? 'general';
  if (intent === 'general') {
    return null;
  }

  try {
    const supabase = await createClient();
    let query = supabase
      .from('document_tables')
      .select(
        `
        table_index,
        section_heading,
        headers,
        rows,
        row_count,
        documents!inner (
          id,
          title,
          library_id,
          tags,
          deleted_at,
          libraries!inner (name)
        )
      `
      )
      .in('documents.library_id', libraryIds)
      .is('documents.deleted_at', null);

    if (mentionScope && mentionScope.documentIds.length > 0) {
      query = query.in('document_id', mentionScope.documentIds);
    }

    const { data, error } = await query;
    if (error) {
      logger.warn('Structured table retrieval query failed', { error });
      return null;
    }

    const scopeTagsLower = new Set(
      (mentionScope?.tags ?? []).map((t) => t.toLowerCase())
    );
    const hasTagOnlyScope =
      (mentionScope?.documentIds.length ?? 0) === 0 && scopeTagsLower.size > 0;

    const storedTables: StoredDocumentTable[] = [];
    for (const raw of (data ?? []) as unknown as JoinedTableRow[]) {
      const doc = raw.documents;
      if (!doc || doc.deleted_at !== null) continue;
      if (!libraryIds.includes(doc.library_id)) continue;

      const docTags = doc.tags ?? [];
      if (hasTagOnlyScope) {
        const hasMatchingTag = docTags.some((tag) =>
          scopeTagsLower.has(tag.toLowerCase())
        );
        if (!hasMatchingTag) continue;
      }

      const libObj = doc.libraries;
      const libraryName = Array.isArray(libObj)
        ? (libObj[0]?.name ?? 'Library')
        : (libObj?.name ?? 'Library');

      const headers = Array.isArray(raw.headers)
        ? raw.headers.map((h) => String(h ?? ''))
        : [];
      const rows = Array.isArray(raw.rows)
        ? raw.rows.map((r) =>
            Array.isArray(r) ? r.map((cell) => String(cell ?? '')) : []
          )
        : [];

      storedTables.push({
        documentId: doc.id,
        documentTitle: doc.title,
        libraryId: doc.library_id,
        libraryName,
        tags: docTags,
        tableIndex: raw.table_index,
        sectionHeading: raw.section_heading,
        headers,
        rows,
        rowCount:
          typeof raw.row_count === 'number' ? raw.row_count : rows.length,
      });
    }

    return evaluateStructuredTablesQuery(
      storedTables,
      queryText,
      analysis,
      mentionScope
    );
  } catch (error: unknown) {
    logger.warn('Structured table retrieval failed unexpectedly', { error });
    return null;
  }
}
