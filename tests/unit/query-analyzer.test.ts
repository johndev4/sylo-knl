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
        clarificationQuestion:
          'Which show, series, or topic does episode 195 belong to?',
        standaloneQuery: '',
        tagKeywords: [],
      })
    );

    const result = await analyzeChatQuery([
      { role: 'user', content: 'when does episode 195 aired?' },
    ]);

    expect(result).toMatchObject({
      isDocumentActionRequest: false,
      isOutOfScope: false,
      isConversationalOnly: false,
      needsClarification: true,
      clarificationQuestion: expect.stringContaining('episode 195'),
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
        standaloneQuery: 'When did episode 195 of Naruto air?',
        tagKeywords: ['naruto', 'episode 195'],
      })
    );

    const result = await analyzeChatQuery([
      { role: 'user', content: 'when does episode 195 aired?' },
      {
        role: 'assistant',
        content: 'Which show, series, or topic does episode 195 belong to?',
      },
      { role: 'user', content: 'Naruto' },
    ]);

    expect(result).toMatchObject({
      needsClarification: false,
      standaloneQuery: 'When did episode 195 of Naruto air?',
    });
  });

  it('returns isUserCorrection: true when user disputes an earlier assistant statement', async () => {
    jest.mocked(generateAnswer).mockResolvedValue(
      JSON.stringify({
        isDocumentActionRequest: false,
        isOutOfScope: false,
        isUserCorrection: true,
        correctionSearchQuery: 'Detective Conan episode 195 air date',
        isConversationalOnly: false,
        needsClarification: false,
        clarificationQuestion: '',
        standaloneQuery: 'Detective Conan episode 195 air date',
        tagKeywords: ['detective conan', 'episode 195'],
      })
    );

    const result = await analyzeChatQuery([
      { role: 'user', content: 'when does episode 195 aired?' },
      {
        role: 'assistant',
        content:
          'Based on the information, Episode 195 of Detective Conan aired on June 19, 2000.',
      },
      { role: 'user', content: 'episode 195 was aired July not June' },
    ]);

    expect(result).toMatchObject({
      isUserCorrection: true,
      correctionSearchQuery: 'Detective Conan episode 195 air date',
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
        standaloneQuery:
          "How many episodes are in the 'Conan vs. the Black Organization' arc of the episode selections?",
        tagKeywords: ['detective conan', 'episode selections'],
        intent: 'count',
        targetDocumentHint: 'episode selections',
        structuredFilters: [
          {
            columnHint: 'Story Arc',
            value: 'Conan vs. the Black Organization',
          },
        ],
      })
    );

    const result = await analyzeChatQuery([
      {
        role: 'user',
        content:
          "How many episodes are in the 'Conan vs. the Black Organization' arc of the episode selections?",
      },
    ]);

    expect(result).toMatchObject({
      intent: 'count',
      targetDocumentHint: 'episode selections',
      structuredFilters: [
        {
          columnHint: 'Story Arc',
          value: 'Conan vs. the Black Organization',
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