jest.mock('../../src/lib/ai/embeddings', () => ({
  generateEmbedding: jest.fn(),
}));

jest.mock('../../src/lib/ai/core/llm', () => ({
  streamAnswer: jest.fn(),
}));

jest.mock('../../src/lib/ai/rag/retrieve', () => ({
  attachDocumentLinks: jest.fn(async (chunks) =>
    chunks.map((chunk) => ({
      ...chunk,
      document_url: `/hub/libraries/library-id/documents/${chunk.document_id}`,
    }))
  ),
  retrieveRelevantChunks: jest.fn(),
  retrieveChunksByTags: jest.fn(),
  retrieveChunksByKeywords: jest.fn(),
  retrieveOrderedDocumentChunks: jest.fn(async () => []),
  mergeAndRankChunks: jest.fn((vector, tags, keywords) => [
    ...vector,
    ...tags,
    ...keywords,
  ]),
}));

jest.mock('../../src/lib/ai/rag/structured-retrieve', () => ({
  retrieveStructuredTableResults: jest.fn(async () => null),
}));

jest.mock('../../src/lib/ai/rag/query-analyzer', () => ({
  analyzeChatQuery: jest.fn(),
}));

jest.mock('../../src/lib/ai/rag/context-builder', () => ({
  buildPromptContext: jest.fn(() => 'retrieved library context'),
  buildStructuredPromptContext: jest.fn(() => 'structured library context'),
  buildSystemPrompt: jest.fn(() => 'library answer prompt'),
  buildConversationalSystemPrompt: jest.fn(),
  buildOutOfScopeSystemPrompt: jest.fn(() => 'out-of-scope prompt'),
  buildDocumentActionSystemPrompt: jest.fn(),
  buildClarificationSystemPrompt: jest.fn(() => 'clarification prompt'),
  buildCorrectionVerificationSystemPrompt: jest.fn(
    () => 'correction verification prompt'
  ),
}));

import { generateEmbedding } from '@/lib/ai/embeddings';
import { streamAnswer } from '@/lib/ai/core/llm';
import {
  attachDocumentLinks,
  retrieveRelevantChunks,
  retrieveChunksByTags,
  retrieveChunksByKeywords,
  retrieveOrderedDocumentChunks,
} from '@/lib/ai/rag/retrieve';
import { retrieveStructuredTableResults } from '@/lib/ai/rag/structured-retrieve';
import { analyzeChatQuery } from '@/lib/ai/rag/query-analyzer';
import {
  buildOutOfScopeSystemPrompt,
  buildSystemPrompt,
  buildClarificationSystemPrompt,
  buildCorrectionVerificationSystemPrompt,
} from '@/lib/ai/rag/context-builder';
import { executeRAGChat } from '@/lib/ai/rag/pipeline';
import type { RetrievedChunk } from '@/lib/ai/rag/retrieve';

const BASE_ANALYSIS = {
  isDocumentActionRequest: false,
  isOutOfScope: false,
  isUserCorrection: false,
  correctionSearchQuery: '',
  isConversationalOnly: false,
  needsClarification: false,
  clarificationQuestion: '',
  standaloneQuery: 'what category is SKU WDG-101',
  tagKeywords: [],
  intent: 'general' as const,
  targetDocumentHint: '',
  structuredFilters: [],
};

describe('executeRAGChat', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(analyzeChatQuery).mockResolvedValue({
      ...BASE_ANALYSIS,
      isOutOfScope: true,
    });
    jest.mocked(generateEmbedding).mockResolvedValue([]);
    jest.mocked(retrieveRelevantChunks).mockResolvedValue([]);
    jest.mocked(retrieveChunksByTags).mockResolvedValue([
      {
        id: 'sku-101',
        document_id: 'product-inventory',
        content: 'SKU WDG-101 is a hardware item.',
        title: 'Warehouse Product Inventory',
        library_name: 'Operations',
        similarity: 0.95,
      } satisfies RetrievedChunk,
    ]);
    jest.mocked(retrieveChunksByKeywords).mockResolvedValue([]);
    jest.mocked(retrieveOrderedDocumentChunks).mockResolvedValue([]);
    jest.mocked(retrieveStructuredTableResults).mockResolvedValue(null);
    jest.mocked(streamAnswer).mockImplementation(async function* () {
      yield { type: 'text', content: 'The date from the library.' };
    });
  });

  it('searches a mentioned library source before considering an out-of-scope refusal', async () => {
    const messages = [
      { role: 'user' as const, content: 'what category is SKU WDG-101?' },
    ];
    const output = [];

    for await (const chunk of executeRAGChat(
      messages[0].content,
      ['library-id'],
      messages,
      ['Operations'],
      { documentIds: [], tags: ['Warehouse Inventory'] }
    )) {
      output.push(chunk);
    }

    expect(retrieveChunksByTags).toHaveBeenCalledWith(
      ['library-id'],
      ['Warehouse Inventory'],
      12
    );
    expect(buildSystemPrompt).toHaveBeenCalledWith(
      'retrieved library context',
      ['Operations']
    );
    expect(attachDocumentLinks).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ document_id: 'product-inventory' }),
      ]),
      ['library-id']
    );
    expect(buildOutOfScopeSystemPrompt).not.toHaveBeenCalled();
    expect(output).toContainEqual({
      type: 'text',
      content: 'The date from the library.',
    });
  });

  it('streams a clarifying question when query needs clarification and no mention scope is set', async () => {
    jest.mocked(analyzeChatQuery).mockResolvedValue({
      ...BASE_ANALYSIS,
      needsClarification: true,
      clarificationQuestion: 'Which inventory are you asking about?',
      standaloneQuery: '',
    });

    const messages = [
      { role: 'user' as const, content: 'what does item 101 cost?' },
    ];
    const output = [];

    for await (const chunk of executeRAGChat(
      messages[0].content,
      ['library-id'],
      messages,
      ['Operations']
    )) {
      output.push(chunk);
    }

    expect(buildClarificationSystemPrompt).toHaveBeenCalledWith(
      ['Operations'],
      'Which inventory are you asking about?'
    );
    expect(generateEmbedding).not.toHaveBeenCalled();
    expect(retrieveRelevantChunks).not.toHaveBeenCalled();
    expect(retrieveChunksByTags).not.toHaveBeenCalled();
    expect(retrieveChunksByKeywords).not.toHaveBeenCalled();
    expect(output).toContainEqual({
      type: 'text',
      content: 'The date from the library.',
    });
  });

  it('bypasses clarification and runs hybrid search when mention scope is provided', async () => {
    jest.mocked(analyzeChatQuery).mockResolvedValue({
      ...BASE_ANALYSIS,
      needsClarification: true,
      clarificationQuestion: 'Which inventory are you asking about?',
      standaloneQuery: '',
    });

    const messages = [
      { role: 'user' as const, content: 'what does item 101 cost?' },
    ];
    const output = [];

    for await (const chunk of executeRAGChat(
      messages[0].content,
      ['library-id'],
      messages,
      ['Operations'],
      { documentIds: [], tags: ['Warehouse Inventory'] }
    )) {
      output.push(chunk);
    }

    expect(buildClarificationSystemPrompt).not.toHaveBeenCalled();
    expect(retrieveChunksByTags).toHaveBeenCalled();
    expect(output.length).toBeGreaterThan(0);
  });

  it('runs retrieval and invokes correction verification prompt when isUserCorrection is true', async () => {
    jest.mocked(analyzeChatQuery).mockResolvedValue({
      ...BASE_ANALYSIS,
      isUserCorrection: true,
      correctionSearchQuery: 'SKU WDG-101 price',
      standaloneQuery: 'SKU WDG-101 price',
      tagKeywords: ['warehouse inventory'],
    });

    const messages = [
      { role: 'user' as const, content: 'what does SKU WDG-101 cost?' },
      {
        role: 'assistant' as const,
        content: 'SKU WDG-101 costs $14.50 according to the inventory.',
      },
      {
        role: 'user' as const,
        content: 'WDG-101 costs $19.50, not $14.50',
      },
    ];
    const output = [];

    for await (const chunk of executeRAGChat(
      messages[2].content,
      ['library-id'],
      messages,
      ['Operations']
    )) {
      output.push(chunk);
    }

    expect(generateEmbedding).toHaveBeenCalledWith('SKU WDG-101 price');
    expect(retrieveRelevantChunks).toHaveBeenCalled();
    expect(retrieveChunksByTags).toHaveBeenCalledWith(
      ['library-id'],
      ['warehouse inventory'],
      8
    );
    expect(retrieveChunksByKeywords).toHaveBeenCalledWith(
      'SKU WDG-101 price',
      ['library-id'],
      12,
      undefined
    );
    expect(buildCorrectionVerificationSystemPrompt).toHaveBeenCalledWith(
      'retrieved library context',
      ['Operations']
    );
    expect(attachDocumentLinks).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ document_id: 'product-inventory' }),
      ]),
      ['library-id']
    );
    expect(output).toContainEqual({
      type: 'text',
      content: 'The date from the library.',
    });
  });
});
