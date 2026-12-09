jest.mock('../../src/lib/ai/core/llm', () => ({
  generateAnswer: jest.fn(),
}));

import { generateAnswer } from '@/lib/ai/core/llm';
import { analyzeChatQuery } from '@/lib/ai/rag/query-analyzer';

describe('analyzeChatQuery', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it.each([
    'What is this library mainly about?',
    'What are the most important takeaways from this library?',
    'What are these libraries mainly about?',
    'What are the most important takeaways across these libraries?',
  ])('routes library overview prompts to retrieval: %s', async (content) => {
    await expect(
      analyzeChatQuery([{ role: 'user', content }])
    ).resolves.toMatchObject({
      isDocumentActionRequest: false,
      isOutOfScope: false,
      isConversationalOnly: false,
      needsClarification: false,
      standaloneQuery: content,
    });
  });

  it('returns needsClarification: true when LLM flags a missing subject', async () => {
    jest.mocked(generateAnswer).mockResolvedValue(
      JSON.stringify({
        isDocumentActionRequest: false,
        isOutOfScope: false,
        isConversationalOnly: false,
        needsClarification: true,
        clarificationQuestion: 'Which inventory are you asking about?',
        standaloneQuery: '',
        tagKeywords: [],
      })
    );

    const result = await analyzeChatQuery([
      { role: 'user', content: 'what does item 101 cost?' },
    ]);

    expect(result).toMatchObject({
      isDocumentActionRequest: false,
      isOutOfScope: false,
      isConversationalOnly: false,
      needsClarification: true,
      clarificationQuestion: expect.stringContaining('inventory'),
      standaloneQuery: '',
      tagKeywords: [],
    });
  });

  it('resolves needsClarification to false when follow-up turn provides the missing context', async () => {
    jest.mocked(generateAnswer).mockResolvedValue(
      JSON.stringify({
        isDocumentActionRequest: false,
        isOutOfScope: false,
        isUserCorrection: false,
        correctionSearchQuery: '',
        isConversationalOnly: false,
        needsClarification: false,
        clarificationQuestion: '',
        standaloneQuery:
          'What does SKU WDG-101 cost in the warehouse inventory?',
        tagKeywords: ['warehouse inventory', 'WDG-101'],
      })
    );

    const result = await analyzeChatQuery([
      { role: 'user', content: 'what does item 101 cost?' },
      {
        role: 'assistant',
        content: 'Which inventory are you asking about?',
      },
      { role: 'user', content: 'the warehouse inventory' },
    ]);

    expect(result).toMatchObject({
      needsClarification: false,
      standaloneQuery: 'What does SKU WDG-101 cost in the warehouse inventory?',
    });
  });

  it('returns isUserCorrection: true when user disputes an earlier assistant statement', async () => {
    jest.mocked(generateAnswer).mockResolvedValue(
      JSON.stringify({
        isDocumentActionRequest: false,
        isOutOfScope: false,
        isUserCorrection: true,
        correctionSearchQuery: 'SKU WDG-101 price',
        isConversationalOnly: false,
        needsClarification: false,
        clarificationQuestion: '',
        standaloneQuery: 'SKU WDG-101 price',
        tagKeywords: ['warehouse inventory', 'WDG-101'],
      })
    );

    const result = await analyzeChatQuery([
      { role: 'user', content: 'what does SKU WDG-101 cost?' },
      {
        role: 'assistant',
        content: 'SKU WDG-101 costs $14.50 according to the inventory.',
      },
      { role: 'user', content: 'WDG-101 costs $19.50, not $14.50' },
    ]);

    expect(result).toMatchObject({
      isUserCorrection: true,
      correctionSearchQuery: 'SKU WDG-101 price',
      isConversationalOnly: false,
      needsClarification: false,
    });
  });

  it('keeps isUserCorrection: false when there is no prior assistant statement to dispute', async () => {
    jest.mocked(generateAnswer).mockResolvedValue(
      JSON.stringify({
        isDocumentActionRequest: false,
        isOutOfScope: false,
        isUserCorrection: false,
        correctionSearchQuery: '',
        isConversationalOnly: false,
        needsClarification: false,
        clarificationQuestion: '',
        standaloneQuery: 'episode 195 was aired July not June',
        tagKeywords: [],
      })
    );

    const result = await analyzeChatQuery([
      { role: 'user', content: 'episode 195 was aired July not June' },
    ]);

    expect(result).toMatchObject({
      isUserCorrection: false,
      correctionSearchQuery: '',
    });
  });

  it('parses valid structured intent, targetDocumentHint, and structuredFilters', async () => {
    jest.mocked(generateAnswer).mockResolvedValue(
      JSON.stringify({
        isDocumentActionRequest: false,
        isOutOfScope: false,
        isUserCorrection: false,
        correctionSearchQuery: '',
        isConversationalOnly: false,
        needsClarification: false,
        clarificationQuestion: '',
        standaloneQuery: 'Who teaches course CS-204 in the course catalog?',
        tagKeywords: ['course catalog', 'CS-204'],
        intent: 'lookup',
        targetDocumentHint: 'course catalog',
        structuredFilters: [
          {
            columnHint: 'Course Code',
            value: 'CS-204',
          },
        ],
      })
    );

    const result = await analyzeChatQuery([
      {
        role: 'user',
        content: 'Who teaches course CS-204 in the course catalog?',
      },
    ]);

    expect(result).toMatchObject({
      intent: 'lookup',
      targetDocumentHint: 'course catalog',
      structuredFilters: [
        {
          columnHint: 'Course Code',
          value: 'CS-204',
        },
      ],
    });
  });

  it('recovers from malformed structured fields via Zod defaults and deterministic fallback', async () => {
    jest.mocked(generateAnswer).mockResolvedValue(
      JSON.stringify({
        isDocumentActionRequest: false,
        isOutOfScope: false,
        isUserCorrection: false,
        isConversationalOnly: false,
        needsClarification: false,
        standaloneQuery:
          'Is episode 195 included in the episode selections list?',
        intent: 'invalid-intent-value',
        targetDocumentHint: 123,
        structuredFilters: 'not-an-array',
      })
    );

    const result = await analyzeChatQuery([
      {
        role: 'user',
        content: 'Is episode 195 included in the episode selections list?',
      },
    ]);

    expect(result.intent).toBe('existence');
    expect(result.targetDocumentHint).toBe('episode selections');
    expect(result.structuredFilters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ columnHint: 'episode', value: '195' }),
      ])
    );
  });

  it('falls back to deterministic structured analysis when LLM throws or returns invalid JSON', async () => {
    jest.mocked(generateAnswer).mockResolvedValue('NOT VALID JSON {{{');

    const result = await analyzeChatQuery([
      {
        role: 'user',
        content: 'How many manga canon episodes does the anime series have?',
      },
    ]);

    expect(result.intent).toBe('count');
    expect(result.targetDocumentHint).toBe('anime series');
    expect(result.standaloneQuery).toBe(
      'How many manga canon episodes does the anime series have?'
    );
  });
});
