import {
  buildPromptContext,
  buildSystemPrompt,
  buildConversationalSystemPrompt,
  buildOutOfScopeSystemPrompt,
  buildClarificationSystemPrompt,
  buildDocumentActionSystemPrompt,
  buildCorrectionVerificationSystemPrompt,
} from '@/lib/ai/rag/context-builder';

describe('chat response date and time formatting', () => {
  it('instructs every chat response path to use human-readable dates and times', () => {
    const prompts = [
      buildConversationalSystemPrompt(['Library']),
      buildOutOfScopeSystemPrompt(['Library']),
      buildClarificationSystemPrompt(['Library'], 'the document title'),
      buildDocumentActionSystemPrompt(['Library']),
    ];

    for (const prompt of prompts) {
      expect(prompt).toContain('"January 15, 2000"');
      expect(prompt).toContain('"4:30 PM"');
      expect(prompt).toContain(
        'never infer or change a date, time, or time zone'
      );
    }
  });

  it('includes exact Sylo document links and requires citations for library facts', () => {
    const context = buildPromptContext([
      {
        id: 'chunk-1',
        document_id: 'document-1',
        content: 'Episode 195 aired on June 19, 2000.',
        title: 'Episode 195',
        library_name: 'Anime',
        similarity: 0.9,
        document_url: '/hub/libraries/library-1/documents/document-1',
      },
    ]);

    expect(context).toContain(
      'Source: [Episode 195](/hub/libraries/library-1/documents/document-1)'
    );
    expect(buildSystemPrompt(context, ['Anime'])).toContain(
      'cite each factual claim with the exact source link'
    );
    expect(
      buildCorrectionVerificationSystemPrompt(context, ['Anime'])
    ).toContain(
      'ALWAYS format the document name as an active clickable Markdown hyperlink: [Document Title](document_url)'
    );
    expect(buildConversationalSystemPrompt(['Anime'])).toContain(
      'preserve the clickable source links already present in the conversation'
    );
  });

  it('keeps the RAG system prompt compact while preserving grounding rules', () => {
    const prompt = buildSystemPrompt('Context', ['Library']);

    expect(prompt.length).toBeLessThan(850);
    expect(prompt).toContain('answer directly');
    expect(prompt).toContain(
      'cite each factual claim with the exact source link'
    );
    expect(prompt).toContain(
      'Do not say the context is insufficient when it contains the answer.'
    );
    expect(prompt).toContain(
      "I don't have enough information in the selected libraries to answer that."
    );
    expect(prompt).toContain('Context Documents:\nContext');
  });

  it('enforces non-teasing and anti-sycophancy rules in correction and clarification prompts', () => {
    const clarification = buildClarificationSystemPrompt(
      ['Library'],
      'which show or season'
    );
    expect(clarification).toContain('welcoming, non-teasing bookish librarian');
    expect(clarification).toContain(
      'Ask one brief, specific question to narrow the topic or request the missing detail'
    );

    const correction = buildCorrectionVerificationSystemPrompt('Context', [
      'Library',
    ]);
    expect(correction).toContain(
      'Drop humor and wit entirely: do not tease, banter, or joke when verifying disputed facts'
    );
    expect(correction).toContain(
      'DO NOT simply agree with the user, and do not reflexively reject their claim'
    );
    expect(correction).toContain(
      "FIRMLY AND RESPECTFULLY REBUT the user's claim without teasing"
    );
  });

  it('keeps shared citation, synthesis, quote, and calculation guardrails across all prompt builders', () => {
    const prompts = [
      buildConversationalSystemPrompt(['Library']),
      buildOutOfScopeSystemPrompt(['Library']),
      buildClarificationSystemPrompt(['Library'], 'missing topic'),
      buildCorrectionVerificationSystemPrompt('Context', ['Library']),
      buildDocumentActionSystemPrompt(['Library']),
    ];

    for (const prompt of prompts) {
      expect(prompt).toContain(
        'Keep direct quotes short and paraphrase everything else accurately.'
      );
      expect(prompt).toContain(
        'Clearly label cross-document synthesis as synthesis'
      );
      expect(prompt).toContain(
        'Show exact source values and formulas before presenting calculation results.'
      );
      expect(prompt).toContain(
        'Never invent document titles, URLs, page numbers, or quotes.'
      );
      expect(prompt).toContain(
        'Do not proactively suggest specific topics, entities, or documents based only on library contents unless the user asks for recommendations.'
      );
    }
  });
});
