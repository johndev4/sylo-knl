jest.mock('../../src/lib/ai/embeddings', () => ({
  generateEmbedding: jest.fn(async () => [0.1, 0.2, 0.3]),
}));

jest.mock('../../src/lib/ai/core/llm', () => ({
  generateAnswer: jest.fn(),
  streamAnswer: jest.fn(),
}));

jest.mock('../../src/lib/ai/rag/retrieve', () => ({
  attachDocumentLinks: jest.fn(async (chunks) =>
    chunks.map((chunk) => ({
      ...chunk,
      document_url: `/hub/libraries/lib-test/documents/${chunk.document_id}`,
    }))
  ),
  retrieveRelevantChunks: jest.fn(async () => []),
  retrieveChunksByTags: jest.fn(async () => []),
  retrieveChunksByKeywords: jest.fn(async () => []),
  retrieveOrderedDocumentChunks: jest.fn(async () => []),
  mergeAndRankChunks: jest.fn((v, t, k) => [...v, ...t, ...k]),
}));

jest.mock('../../src/lib/ai/rag/structured-retrieve', () => {
  const actual = jest.requireActual('../../src/lib/ai/rag/structured-retrieve');
  return {
    ...actual,
    retrieveStructuredTableResults: jest.fn(),
  };
});

import { generateAnswer, streamAnswer } from '@/lib/ai/core/llm';
import {
  retrieveChunksByKeywords,
  retrieveOrderedDocumentChunks,
} from '@/lib/ai/rag/retrieve';
import { extractTablesFromMarkdown } from '@/lib/ai/table-parser';
import {
  evaluateStructuredTablesQuery,
  retrieveStructuredTableResults,
  type StoredDocumentTable,
} from '@/lib/ai/rag/structured-retrieve';
import { executeRAGChat } from '@/lib/ai/rag/pipeline';
import {
  SYNTHETIC_COURSE_CATALOG_MD,
  SYNTHETIC_INCIDENT_LOG_MD,
  SYNTHETIC_PRODUCT_INVENTORY_MD,
} from './fixtures/synthetic-tables';

function loadTable(
  markdown: string,
  documentId: string,
  documentTitle: string,
  tags: string[]
): StoredDocumentTable {
  const parsed = extractTablesFromMarkdown(markdown)[0];
  return {
    documentId,
    documentTitle,
    libraryId: 'lib-test',
    libraryName: 'Knowledge Library',
    tags,
    tableIndex: parsed.tableIndex,
    sectionHeading: parsed.sectionHeading,
    headers: parsed.headers,
    rows: parsed.rows,
    rowCount: parsed.rowCount,
  };
}

describe('executeRAGChat golden structured retrieval tests', () => {
  const inventoryTable = loadTable(
    SYNTHETIC_PRODUCT_INVENTORY_MD,
    'doc-inventory',
    'Warehouse Product Inventory',
    ['OPERATIONS', 'CATALOG']
  );
  const courseTable = loadTable(
    SYNTHETIC_COURSE_CATALOG_MD,
    'doc-courses',
    'Computer Science Course Catalog',
    ['ACADEMICS', 'CATALOG']
  );
  const incidentTable = loadTable(
    SYNTHETIC_INCIDENT_LOG_MD,
    'doc-incidents',
    'Production Cloud Incident Log',
    ['SRE']
  );

  const allTables = [inventoryTable, courseTable, incidentTable];

  beforeEach(() => {
    jest.clearAllMocks();
    jest
      .mocked(retrieveStructuredTableResults)
      .mockImplementation(async (queryText, analysis, _libIds, scope) =>
        evaluateStructuredTablesQuery(allTables, queryText, analysis, scope)
      );
    jest.mocked(streamAnswer).mockImplementation(async function* () {
      yield { type: 'text', content: 'Verified response.' };
      yield { type: 'finish' };
    });
  });

  async function runGoldenQuestion(
    question: string,
    mockAnalyzerJson: Record<string, unknown>
  ): Promise<string> {
    jest
      .mocked(generateAnswer)
      .mockResolvedValueOnce(JSON.stringify(mockAnalyzerJson));

    const messages = [{ role: 'user' as const, content: question }];
    for await (const _chunk of executeRAGChat(
      question,
      ['lib-test'],
      messages,
      ['Knowledge Library']
    )) {
      // drain stream
    }

    expect(streamAnswer).toHaveBeenCalledTimes(1);
    return jest.mocked(streamAnswer).mock.calls[0][0];
  }

  it('1. Existence (negative check): an absent SKU is not mixed with other documents', async () => {
    const q = 'Is SKU WDG-999 listed in the product inventory?';
    const prompt = await runGoldenQuestion(q, {
      isDocumentActionRequest: false,
      isOutOfScope: false,
      isUserCorrection: false,
      isConversationalOnly: false,
      needsClarification: false,
      standaloneQuery: q,
      tagKeywords: ['warehouse inventory', 'WDG-999'],
      intent: 'existence',
      targetDocumentHint: 'product inventory',
      structuredFilters: [{ columnHint: 'SKU', value: 'WDG-999' }],
    });

    expect(prompt).toContain(
      '[Warehouse Product Inventory](/hub/libraries/lib-test/documents/doc-inventory)'
    );
    expect(prompt).toContain('reconcile');
    expect(prompt).toContain('0 (NOT FOUND)');
    expect(prompt).toContain('Total data rows in table: 5');
    expect(prompt).toContain('Do NOT present neighboring entries as matches');
    expect(prompt).not.toContain('Production Cloud Incident Log');
  });

  it('2. Mapping lookup: course code resolves to its instructor', async () => {
    const q = 'Who teaches course CS-204 in the course catalog?';
    const prompt = await runGoldenQuestion(q, {
      isDocumentActionRequest: false,
      isOutOfScope: false,
      isUserCorrection: false,
      isConversationalOnly: false,
      needsClarification: false,
      standaloneQuery: q,
      tagKeywords: ['course catalog', 'CS-204'],
      intent: 'lookup',
      targetDocumentHint: 'course catalog',
      structuredFilters: [{ columnHint: 'Course Code', value: 'CS-204' }],
    });

    expect(prompt).toContain(
      '[Computer Science Course Catalog](/hub/libraries/lib-test/documents/doc-courses)'
    );
    expect(prompt).toContain(
      'Exact matching row count (computed by server): 1'
    );
    expect(prompt).toContain(
      '| CS-204 | AI & ML | 4 | Applied Vector Search | Prof. Kim |'
    );
  });

  it('3. Count whole table: entries in the incident log', async () => {
    const q = 'How many entries are in the incident log?';
    const prompt = await runGoldenQuestion(q, {
      isDocumentActionRequest: false,
      isOutOfScope: false,
      isUserCorrection: false,
      isConversationalOnly: false,
      needsClarification: false,
      standaloneQuery: q,
      tagKeywords: ['incident log'],
      intent: 'count',
      targetDocumentHint: 'incident log',
      structuredFilters: [],
    });

    expect(prompt).toContain(
      '[Production Cloud Incident Log](/hub/libraries/lib-test/documents/doc-incidents)'
    );
    expect(prompt).toContain(
      'Exact matching row count (computed by server): 6'
    );
    expect(prompt).not.toContain('Warehouse Product Inventory');
  });

  it('4. Count within group: P1 incidents in the incident log', async () => {
    const q = 'How many P1 incidents are in the incident log?';
    const prompt = await runGoldenQuestion(q, {
      isDocumentActionRequest: false,
      isOutOfScope: false,
      isUserCorrection: false,
      isConversationalOnly: false,
      needsClarification: false,
      standaloneQuery: q,
      tagKeywords: ['incident log'],
      intent: 'count',
      targetDocumentHint: 'incident log',
      structuredFilters: [{ columnHint: 'Severity', value: 'P1' }],
    });

    expect(prompt).toContain(
      '[Production Cloud Incident Log](/hub/libraries/lib-test/documents/doc-incidents)'
    );
    expect(prompt).toContain(
      'Exact matching row count (computed by server): 3'
    );
  });

  it('5. Synthetic table golden check: count within group on Cloud Incident Log', async () => {
    const q = 'How many P1 incidents are in the incident log?';
    const prompt = await runGoldenQuestion(q, {
      isDocumentActionRequest: false,
      isOutOfScope: false,
      isUserCorrection: false,
      isConversationalOnly: false,
      needsClarification: false,
      standaloneQuery: q,
      tagKeywords: ['incident log'],
      intent: 'count',
      targetDocumentHint: 'incident log',
      structuredFilters: [{ columnHint: 'Severity', value: 'P1' }],
    });

    expect(prompt).toContain(
      '[Production Cloud Incident Log](/hub/libraries/lib-test/documents/doc-incidents)'
    );
    expect(prompt).toContain(
      'Exact matching row count (computed by server): 3'
    );
  });

  it('6. Token budget: includes an under-budget general document whole and caps an oversized document to row chunks', async () => {
    const q = 'Summarize the overview of the incident log';
    jest.mocked(retrieveStructuredTableResults).mockResolvedValueOnce(null);
    jest.mocked(retrieveChunksByKeywords).mockResolvedValueOnce([
      {
        id: 'c1',
        document_id: 'doc-incidents',
        content: 'Row chunk 1',
        title: 'Production Cloud Incident Log',
        library_name: 'Knowledge Library',
        similarity: 0.9,
      },
    ]);
    jest.mocked(retrieveOrderedDocumentChunks).mockResolvedValueOnce([
      {
        id: 'c0',
        document_id: 'doc-incidents',
        content: 'First section of incident log.',
        title: 'Production Cloud Incident Log',
        library_name: 'Knowledge Library',
        similarity: 1.0,
        chunk_index: 0,
      },
      {
        id: 'c1',
        document_id: 'doc-incidents',
        content: 'Second section of incident log.',
        title: 'Production Cloud Incident Log',
        library_name: 'Knowledge Library',
        similarity: 1.0,
        chunk_index: 1,
      },
    ]);

    const smallPrompt = await runGoldenQuestion(q, {
      isDocumentActionRequest: false,
      isOutOfScope: false,
      isUserCorrection: false,
      isConversationalOnly: false,
      needsClarification: false,
      standaloneQuery: q,
      tagKeywords: ['incident log'],
      intent: 'general',
      targetDocumentHint: 'incident log',
      structuredFilters: [],
    });

    expect(smallPrompt).toContain('First section of incident log.');
    expect(smallPrompt).toContain('Second section of incident log.');

    // Now test oversized document (> default 3000-token budget = 12,000 chars) falls back to ranked row chunks
    jest.clearAllMocks();
    jest.mocked(streamAnswer).mockImplementation(async function* () {
      yield { type: 'text', content: 'Verified response.' };
      yield { type: 'finish' };
    });
    jest.mocked(retrieveStructuredTableResults).mockResolvedValueOnce(null);
    jest.mocked(retrieveChunksByKeywords).mockResolvedValueOnce([
      {
        id: 'top-row',
        document_id: 'doc-courses',
        content: 'Top ranked row chunk for query.',
        title: 'Computer Science Course Catalog',
        library_name: 'Knowledge Library',
        similarity: 0.92,
      },
    ]);
    jest.mocked(retrieveOrderedDocumentChunks).mockResolvedValueOnce(
      Array.from({ length: 15 }, (_, idx) => ({
        id: `big-${idx}`,
        document_id: 'doc-courses',
        content: `Chunk ${idx}: ${'Z'.repeat(1100)}`,
        title: 'Computer Science Course Catalog',
        library_name: 'Knowledge Library',
        similarity: 1.0,
        chunk_index: idx,
      }))
    );

    const largePrompt = await runGoldenQuestion(
      'Tell me about the Computer Science Course Catalog',
      {
        isDocumentActionRequest: false,
        isOutOfScope: false,
        isUserCorrection: false,
        isConversationalOnly: false,
        needsClarification: false,
        standaloneQuery: 'Tell me about the Computer Science Course Catalog',
        tagKeywords: ['course catalog'],
        intent: 'general',
        targetDocumentHint: 'course catalog',
        structuredFilters: [],
      }
    );

    expect(largePrompt).toContain('Top ranked row chunk for query.');
    expect(largePrompt).not.toContain('Chunk 14:');
  });
});
