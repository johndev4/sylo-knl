jest.mock('../../src/lib/ai/core/llm', () => ({
  generateAnswer: jest.fn(),
}));

jest.mock('../../src/lib/supabase/server', () => ({
  createClient: jest.fn(),
}));

import { createClient } from '@/lib/supabase/server';
import { extractTablesFromMarkdown } from '@/lib/ai/table-parser';
import {
  evaluateStructuredTablesQuery,
  retrieveStructuredTableResults,
  type StoredDocumentTable,
} from '@/lib/ai/rag/structured-retrieve';
import { extractStructuredQueryFallback } from '@/lib/ai/rag/query-analyzer';
import {
  SYNTHETIC_COURSE_CATALOG_MD,
  SYNTHETIC_INCIDENT_LOG_MD,
  SYNTHETIC_PRODUCT_INVENTORY_MD,
} from './fixtures/synthetic-tables';

function loadStoredTable(
  markdown: string,
  meta: {
    documentId: string;
    documentTitle: string;
    libraryId?: string;
    libraryName?: string;
    tags?: string[];
  }
): StoredDocumentTable {
  const parsed = extractTablesFromMarkdown(markdown)[0];
  return {
    documentId: meta.documentId,
    documentTitle: meta.documentTitle,
    libraryId: meta.libraryId ?? 'lib-1',
    libraryName: meta.libraryName ?? 'Test Library',
    tags: meta.tags ?? [],
    tableIndex: parsed.tableIndex,
    sectionHeading: parsed.sectionHeading,
    headers: parsed.headers,
    rows: parsed.rows,
    rowCount: parsed.rowCount,
  };
}

describe('structured-retrieve evaluation', () => {
  const productTable = loadStoredTable(SYNTHETIC_PRODUCT_INVENTORY_MD, {
    documentId: 'doc-inventory',
    documentTitle: 'Warehouse Product Inventory',
    tags: ['OPERATIONS', 'CATALOG'],
  });
  const incidentTable = loadStoredTable(SYNTHETIC_INCIDENT_LOG_MD, {
    documentId: 'doc-incidents',
    documentTitle: 'Production Cloud Incident Log',
    tags: ['OPERATIONS', 'SRE'],
  });
  const courseTable = loadStoredTable(SYNTHETIC_COURSE_CATALOG_MD, {
    documentId: 'doc-courses',
    documentTitle: 'Computer Science Course Catalog',
    tags: ['ACADEMICS', 'CATALOG'],
  });
  const syntheticTables = [productTable, incidentTable, courseTable];

  it('answers negative existence check from the named inventory only', () => {
    const q = 'Is SKU WDG-999 listed in the product inventory?';
    const analysis = extractStructuredQueryFallback(q);
    const result = evaluateStructuredTablesQuery(syntheticTables, q, analysis);

    expect(result).not.toBeNull();
    expect(result!.documentId).toBe('doc-inventory');
    expect(result!.intent).toBe('existence');
    expect(result!.exists).toBe(false);
    expect(result!.matchedCount).toBe(0);
    expect(result!.totalTableRows).toBe(5);
    expect(result!.strictDocumentScoped).toBe(true);
  });

  it('answers a course lookup across columns in the course catalog', () => {
    const q =
      "What is the instructor of course 'CS-204' in the course catalog?";
    const analysis = extractStructuredQueryFallback(q);
    const result = evaluateStructuredTablesQuery(syntheticTables, q, analysis);

    expect(result).not.toBeNull();
    expect(result!.documentId).toBe('doc-courses');
    expect(result!.intent).toBe('lookup');
    expect(result!.matchedCount).toBe(1);
    expect(result!.matchedRows[0]).toEqual([
      'CS-204',
      'AI & ML',
      '4',
      'Applied Vector Search',
      'Prof. Kim',
    ]);
  });

  it('computes exact whole-table count for the incident log', () => {
    const q = 'How many entries are in the incident log?';
    const analysis = extractStructuredQueryFallback(q);
    const result = evaluateStructuredTablesQuery(syntheticTables, q, analysis);

    expect(result).not.toBeNull();
    expect(result!.documentId).toBe('doc-incidents');
    expect(result!.intent).toBe('count');
    expect(result!.matchedCount).toBe(6);
    expect(result!.totalTableRows).toBe(incidentTable.rowCount);
    expect(result!.strictDocumentScoped).toBe(true);
  });

  it('computes an exact within-group incident count', () => {
    const q = 'How many P1 incidents are in the incident log?';
    const analysis = extractStructuredQueryFallback(q);
    const result = evaluateStructuredTablesQuery(syntheticTables, q, analysis);

    expect(result).not.toBeNull();
    expect(result!.documentId).toBe('doc-incidents');
    expect(result!.intent).toBe('count');
    expect(result!.matchedCount).toBe(3);
    expect(result!.matchedRows).toHaveLength(3);
  });

  it('handles all 4 question types across 3 completely different synthetic tables', () => {
    // 1. Existence (negative): SKU WDG-999 not in Product Inventory
    const q1 = 'Is SKU WDG-999 listed in the product inventory?';
    const r1 = evaluateStructuredTablesQuery(
      syntheticTables,
      q1,
      extractStructuredQueryFallback(q1)
    );
    expect(r1?.documentId).toBe('doc-inventory');
    expect(r1?.exists).toBe(false);
    expect(r1?.matchedCount).toBe(0);

    // 2. Mapping lookup: Instructor for course CS-204 in Course Catalog
    const q2 =
      "What is the instructor of course 'CS-204' in the course catalog?";
    const r2 = evaluateStructuredTablesQuery(
      syntheticTables,
      q2,
      extractStructuredQueryFallback(q2)
    );
    expect(r2?.documentId).toBe('doc-courses');
    expect(r2?.matchedCount).toBe(1);
    expect(r2?.matchedRows[0][4]).toBe('Prof. Kim');

    // 3. Count whole table: How many outages in incident log?
    const q3 = 'How many entries are in the incident log?';
    const r3 = evaluateStructuredTablesQuery(
      syntheticTables,
      q3,
      extractStructuredQueryFallback(q3)
    );
    expect(r3?.documentId).toBe('doc-incidents');
    expect(r3?.matchedCount).toBe(6);

    // 4. Count within group: How many P1 incidents in incident log?
    const q4 = 'How many P1 incidents are in the incident log?';
    const r4 = evaluateStructuredTablesQuery(syntheticTables, q4, {
      intent: 'count',
      targetDocumentHint: 'incident log',
      structuredFilters: [{ columnHint: 'severity', value: 'P1' }],
    });
    expect(r4?.documentId).toBe('doc-incidents');
    expect(r4?.matchedCount).toBe(3);
  });

  it('scopes database query to libraryIds and excludes soft-deleted documents', async () => {
    const query = {
      select: jest.fn(),
      in: jest.fn(),
      is: jest.fn(),
    };
    query.select.mockReturnValue(query);
    query.in.mockReturnValue(query);
    query.is.mockResolvedValue({
      data: [
        {
          table_index: 0,
          section_heading: 'Q4 Outage Tracker',
          headers: ['Incident ID', 'Severity'],
          rows: [
            ['INC-401', 'P1'],
            ['INC-402', 'P2'],
          ],
          row_count: 2,
          documents: {
            id: 'doc-inc',
            title: 'Production Cloud Incident Log',
            library_id: 'lib-1',
            tags: ['SRE'],
            deleted_at: null,
            libraries: { name: 'Engineering' },
          },
        },
      ],
      error: null,
    });
    const supabase = { from: jest.fn(() => query) };
    jest.mocked(createClient).mockResolvedValue(supabase as never);

    const res = await retrieveStructuredTableResults(
      'How many P1 incidents are in the incident log?',
      {
        intent: 'count',
        targetDocumentHint: 'incident log',
        structuredFilters: [{ columnHint: 'Severity', value: 'P1' }],
      },
      ['lib-1']
    );

    expect(supabase.from).toHaveBeenCalledWith('document_tables');
    expect(query.in).toHaveBeenCalledWith('documents.library_id', ['lib-1']);
    expect(query.is).toHaveBeenCalledWith('documents.deleted_at', null);
    expect(res?.matchedCount).toBe(1);
    expect(res?.totalTableRows).toBe(2);
  });
});
