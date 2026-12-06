jest.mock('../../src/lib/ai/core/llm', () => ({
  generateAnswer: jest.fn(),
}));

jest.mock('../../src/lib/supabase/server', () => ({
  createClient: jest.fn(),
}));

import fs from 'node:fs';
import path from 'node:path';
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

const FIXTURES_DIR = path.join(__dirname, 'fixtures');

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
  const selectionsMd = fs.readFileSync(
    path.join(FIXTURES_DIR, 'detective-conan-episode-selections.md'),
    'utf8'
  );
  const seriesMd = fs.readFileSync(
    path.join(FIXTURES_DIR, 'detective-conan-anime-series.md'),
    'utf8'
  );

  const selectionsTable = loadStoredTable(selectionsMd, {
    documentId: 'doc-selections',
    documentTitle: 'Detective Conan: Episode Selections',
    tags: ['DETECTIVE CONAN', 'CASE CLOSED', 'ANIME'],
  });
  const seriesTable = loadStoredTable(seriesMd, {
    documentId: 'doc-series',
    documentTitle: 'Detective Conan Anime Series',
    tags: ['DETECTIVE CONAN', 'CASE CLOSED', 'ANIME'],
  });
  const conanTables = [selectionsTable, seriesTable];

  it('answers negative existence check from Episode Selections only without mixing Anime Series', () => {
    const q = 'Is episode 195 included in the episode selections list?';
    const analysis = extractStructuredQueryFallback(q);
    const result = evaluateStructuredTablesQuery(conanTables, q, analysis);

    expect(result).not.toBeNull();
    expect(result!.documentId).toBe('doc-selections');
    expect(result!.intent).toBe('existence');
    expect(result!.exists).toBe(false);
    expect(result!.matchedCount).toBe(0);
    expect(result!.totalTableRows).toBe(70);
    expect(result!.strictDocumentScoped).toBe(true);
  });

  it('answers mapping lookup across columns in Episode Selections', () => {
    const q =
      "What is the anime episode equivalent of episode 1 of the 'Conan vs. the Black Organization' arc in the episode selections?";
    const analysis = extractStructuredQueryFallback(q);
    const result = evaluateStructuredTablesQuery(conanTables, q, analysis);

    expect(result).not.toBeNull();
    expect(result!.documentId).toBe('doc-selections');
    expect(result!.intent).toBe('lookup');
    expect(result!.matchedCount).toBe(1);
    expect(result!.matchedRows[0]).toEqual([
      '1',
      '1',
      'Conan vs. the Black Organization',
      '1',
      'The Roller Coaster Murder Case',
    ]);
  });

  it('computes exact whole-table count for Anime Series without mixing Episode Selections', () => {
    const q = 'How many manga canon episodes does the anime series have?';
    const analysis = extractStructuredQueryFallback(q);
    const result = evaluateStructuredTablesQuery(conanTables, q, analysis);

    expect(result).not.toBeNull();
    expect(result!.documentId).toBe('doc-series');
    expect(result!.intent).toBe('count');
    expect(result!.matchedCount).toBe(seriesTable.rowCount);
    expect(result!.totalTableRows).toBe(seriesTable.rowCount);
    expect(result!.strictDocumentScoped).toBe(true);
  });

  it('computes exact within-group count (14) for Conan vs. the Black Organization arc', () => {
    const q =
      "How many episodes are in the 'Conan vs. the Black Organization' arc of the episode selections?";
    const analysis = extractStructuredQueryFallback(q);
    const result = evaluateStructuredTablesQuery(conanTables, q, analysis);

    expect(result).not.toBeNull();
    expect(result!.documentId).toBe('doc-selections');
    expect(result!.intent).toBe('count');
    expect(result!.matchedCount).toBe(14);
    expect(result!.matchedRows).toHaveLength(14);
  });

  it('handles all 4 question types across 3 completely different synthetic tables', () => {
    const syntheticTables = [
      loadStoredTable(SYNTHETIC_PRODUCT_INVENTORY_MD, {
        documentId: 'doc-inv',
        documentTitle: 'Warehouse Product Inventory',
        tags: ['OPERATIONS', 'CATALOG'],
      }),
      loadStoredTable(SYNTHETIC_INCIDENT_LOG_MD, {
        documentId: 'doc-inc',
        documentTitle: 'Production Cloud Incident Log',
        tags: ['OPERATIONS', 'SRE'],
      }),
      loadStoredTable(SYNTHETIC_COURSE_CATALOG_MD, {
        documentId: 'doc-crs',
        documentTitle: 'Computer Science Course Catalog',
        tags: ['ACADEMICS', 'CATALOG'],
      }),
    ];

    // 1. Existence (negative): SKU WDG-999 not in Product Inventory
    const q1 = 'Is SKU WDG-999 listed in the product inventory?';
    const r1 = evaluateStructuredTablesQuery(
      syntheticTables,
      q1,
      extractStructuredQueryFallback(q1)
    );
    expect(r1?.documentId).toBe('doc-inv');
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
    expect(r2?.documentId).toBe('doc-crs');
    expect(r2?.matchedCount).toBe(1);
    expect(r2?.matchedRows[0][4]).toBe('Prof. Kim');

    // 3. Count whole table: How many outages in incident log?
    const q3 = 'How many entries are in the incident log?';
    const r3 = evaluateStructuredTablesQuery(
      syntheticTables,
      q3,
      extractStructuredQueryFallback(q3)
    );
    expect(r3?.documentId).toBe('doc-inc');
    expect(r3?.matchedCount).toBe(6);

    // 4. Count within group: How many P1 incidents in incident log?
    const q4 = 'How many P1 incidents are in the incident log?';
    const r4 = evaluateStructuredTablesQuery(
      syntheticTables,
      q4,
      {
        intent: 'count',
        targetDocumentHint: 'incident log',
        structuredFilters: [{ columnHint: 'severity', value: 'P1' }],
      }
    );
    expect(r4?.documentId).toBe('doc-inc');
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
