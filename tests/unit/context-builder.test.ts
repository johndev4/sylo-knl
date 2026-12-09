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
      buildSystemPrompt('Context', ['Library']),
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
      'ALWAYS format the document name as an active clickable Markdown hyperlink: [Document Title](document_url)'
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

  it('enforces concise, relevant answers with answer-first and citation rules', () => {
    const prompt = buildSystemPrompt('Context', ['Library']);

    expect(prompt).toContain('Direct answer and sources first');
    expect(prompt).toContain(
      'Do not add humor, banter, or generic opening or closing lines unless the user invites them'
    );
    expect(prompt).toContain('Never tease or mock the user');
    expect(prompt).toContain(
      'For a request for one fact, command, definition, or step, give the single best direct answer'
    );
    expect(prompt).toContain(
      'do not add alternatives, background, examples, adjacent facts, recommendations, or follow-up offers unless requested or necessary'
    );
    expect(prompt).toContain(
      'Do not turn a narrow request into a list of related commands, options, or facts'
    );
    expect(prompt).toContain(
      'Drop humor and wit entirely when addressing legal, medical, financial, urgent, or sensitive topics'
    );
    expect(prompt).toContain(
      'Never put jokes or puns inside numbers, dates, rules, calculations, document titles, or citations'
    );
    expect(prompt).toContain(
      'Cite the document title as a link only. Never invent, infer, or append page numbers, sections, or paragraph anchors'
    );
    expect(prompt).toContain(
      'state clearly when a list may be incomplete due to retrieval limits, and never claim exhaustive coverage'
    );
    expect(prompt).toContain(
      'Show exact source values and formulas before presenting calculation results'
    );
    expect(prompt).toContain(
      'When giving that insufficient-information response, do not add suggestions, examples, or topics inferred from unrelated library documents.'
    );
    expect(prompt).toContain('Respond with only the sentence above.');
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
      buildSystemPrompt('Context', ['Library']),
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
