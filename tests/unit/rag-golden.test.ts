import fs from 'node:fs';
import path from 'node:path';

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
      document_url: `/hub/libraries/lib-conan/documents/${chunk.document_id}`,
    }))
  ),
  retrieveRelevantChunks: jest.fn(async () => []),
  retrieveChunksByTags: jest.fn(async () => []),
  retrieveChunksByKeywords: jest.fn(async () => []),
  retrieveOrderedDocumentChunks: jest.fn(async () => []),
  mergeAndRankChunks: jest.fn((v, t, k) => [...v, ...t, ...k]),
}));

jest.mock('../../src/lib/ai/rag/structured-retrieve', () => {
  const actual = jest.requireActual(
    '../../src/lib/ai/rag/structured-retrieve'
  );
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
import { SYNTHETIC_INCIDENT_LOG_MD } from './fixtures/synthetic-tables';

const FIXTURES_DIR = path.join(__dirname, 'fixtures');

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
    libraryId: 'lib-conan',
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
  const selectionsMd = fs.readFileSync(
    path.join(FIXTURES_DIR, 'detective-conan-episode-selections.md'),
    'utf8'
  );
  const seriesMd = fs.readFileSync(
    path.join(FIXTURES_DIR, 'detective-conan-anime-series.md'),
    'utf8'
  );

  const selectionsTable = loadTable(
    selectionsMd,
    'doc-selections',
    'Detective Conan: Episode Selections',
    ['DETECTIVE CONAN', 'CASE CLOSED', 'ANIME']
  );
  const seriesTable = loadTable(
    seriesMd,
    'doc-series',
    'Detective Conan Anime Series',
    ['DETECTIVE CONAN', 'CASE CLOSED', 'ANIME']
  );
  const incidentTable = loadTable(
    SYNTHETIC_INCIDENT_LOG_MD,
    'doc-incidents',
    'Production Cloud Incident Log',
    ['SRE']
  );

  const allTables = [selectionsTable, seriesTable, incidentTable];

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
      ['lib-conan'],
      messages,
      ['Knowledge Library']
    )) {
      // drain stream
    }

    expect(streamAnswer).toHaveBeenCalledTimes(1);
    return jest.mocked(streamAnswer).mock.calls[0][0];
  }

  it('1. Existence (negative check): Episode 195 in Episode Selections passes 0-match verification without Anime Series leakage', async () => {
    const q = 'Is episode 195 included in the episode selections list?';
    const prompt = await runGoldenQuestion(q, {
      isDocumentActionRequest: false,
      isOutOfScope: false,
      isUserCorrection: false,
      isConversationalOnly: false,
      needsClarification: false,
      standaloneQuery: q,
      tagKeywords: ['detective conan', 'episode selections'],
      intent: 'existence',
      targetDocumentHint: 'episode selections',
      structuredFilters: [{ columnHint: 'Anime Ep #', value: '195' }],
    });

    expect(prompt).toContain(
      '[Detective Conan: Episode Selections](/hub/libraries/lib-conan/documents/doc-selections)'
    );
    expect(prompt).toContain('0 (NOT FOUND)');
    expect(prompt).toContain('Total data rows in table: 70');
    expect(prompt).toContain('Do NOT present neighboring entries as matches');
    expect(prompt).not.toContain('The Significant Music Box');
  });

  it('2. Mapping lookup: Episode 1 of Conan vs. the Black Organization arc in Episode Selections', async () => {
    const q =
      "What is the anime episode equivalent of episode 1 of the 'Conan vs. the Black Organization' arc in the episode selections?";
    const prompt = await runGoldenQuestion(q, {
      isDocumentActionRequest: false,
      isOutOfScope: false,
      isUserCorrection: false,
      isConversationalOnly: false,
      needsClarification: false,
      standaloneQuery: q,
      tagKeywords: ['detective conan', 'episode selections'],
      intent: 'lookup',
      targetDocumentHint: 'episode selections',
      structuredFilters: [
        { columnHint: 'Story Arc', value: 'Conan vs. the Black Organization' },
        { columnHint: 'Arc Ep #', value: '1' },
      ],
    });

    expect(prompt).toContain(
      '[Detective Conan: Episode Selections](/hub/libraries/lib-conan/documents/doc-selections)'
    );
    expect(prompt).toContain('Exact matching row count (computed by server): 1');
    expect(prompt).toContain(
      '| 1 | 1 | Conan vs. the Black Organization | 1 | The Roller Coaster Murder Case |'
    );
  });

  it('3. Count whole table: Manga canon episodes in Anime Series', async () => {
    const q = 'How many manga canon episodes does the anime series have?';
    const prompt = await runGoldenQuestion(q, {
      isDocumentActionRequest: false,
      isOutOfScope: false,
      isUserCorrection: false,
      isConversationalOnly: false,
      needsClarification: false,
      standaloneQuery: q,
      tagKeywords: ['detective conan', 'anime series'],
      intent: 'count',
      targetDocumentHint: 'anime series',
      structuredFilters: [],
    });

    expect(prompt).toContain(
      '[Detective Conan Anime Series](/hub/libraries/lib-conan/documents/doc-series)'
    );
    expect(prompt).toContain(
      `Exact matching row count (computed by server): ${seriesTable.rowCount}`
    );
    expect(prompt).not.toContain('Episode Selections');
  });

  it('4. Count within group: 14 episodes in Conan vs. the Black Organization arc', async () => {
    const q =
      "How many episodes are in the 'Conan vs. the Black Organization' arc of the episode selections?";
    const prompt = await runGoldenQuestion(q, {
      isDocumentActionRequest: false,
      isOutOfScope: false,
      isUserCorrection: false,
      isConversationalOnly: false,
      needsClarification: false,
      standaloneQuery: q,
      tagKeywords: ['detective conan', 'episode selections'],
      intent: 'count',
      targetDocumentHint: 'episode selections',
      structuredFilters: [
        { columnHint: 'Story Arc', value: 'Conan vs. the Black Organization' },
      ],
    });

    expect(prompt).toContain(
      '[Detective Conan: Episode Selections](/hub/libraries/lib-conan/documents/doc-selections)'
    );
    expect(prompt).toContain(
      'Exact matching row count (computed by server): 14'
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
      '[Production Cloud Incident Log](/hub/libraries/lib-conan/documents/doc-incidents)'
    );
    expect(prompt).toContain('Exact matching row count (computed by server): 3');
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
        document_id: 'doc-series',
        content: 'Top ranked row chunk for query.',
        title: 'Detective Conan Anime Series',
        library_name: 'Knowledge Library',
        similarity: 0.92,
      },
    ]);
    jest.mocked(retrieveOrderedDocumentChunks).mockResolvedValueOnce(
      Array.from({ length: 15 }, (_, idx) => ({
        id: `big-${idx}`,
        document_id: 'doc-series',
        content: `Chunk ${idx}: ${'Z'.repeat(1100)}`,
        title: 'Detective Conan Anime Series',
        library_name: 'Knowledge Library',
        similarity: 1.0,
        chunk_index: idx,
      }))
    );

    const largePrompt = await runGoldenQuestion(
      'Tell me about Detective Conan Anime Series',
      {
        isDocumentActionRequest: false,
        isOutOfScope: false,
        isUserCorrection: false,
        isConversationalOnly: false,
        needsClarification: false,
        standaloneQuery: 'Tell me about Detective Conan Anime Series',
        tagKeywords: ['detective conan'],
        intent: 'general',
        targetDocumentHint: 'anime series',
        structuredFilters: [],
      }
    );

    expect(largePrompt).toContain('Top ranked row chunk for query.');
    expect(largePrompt).not.toContain('Chunk 14:');
  });
});
