import { mergeStoredAndRequestMessages } from '@/features/chat/hooks/use-chat-history';

describe('mergeStoredAndRequestMessages', () => {
  it('prefers one copy of the request history when it already contains local storage', () => {
    const stored = [
      { role: 'user' as const, content: 'What is SKU-101?' },
      {
        role: 'assistant' as const,
        content: 'SKU-101 costs $14.50.',
      },
      { role: 'user' as const, content: 'Does it contain a battery?' },
    ];

    expect(mergeStoredAndRequestMessages(stored, stored)).toEqual(stored);
  });

  it('prepends missing local history to a newer request history', () => {
    const stored = [
      { role: 'user' as const, content: 'What is SKU-101?' },
      {
        role: 'assistant' as const,
        content: 'SKU-101 costs $14.50.',
      },
    ];
    const request = [
      {
        role: 'assistant' as const,
        content: 'SKU-101 costs $14.50.',
      },
      { role: 'user' as const, content: 'Did you mean July?' },
    ];

    expect(mergeStoredAndRequestMessages(stored, request)).toEqual([
      { role: 'user', content: 'What is SKU-101?' },
      {
        role: 'assistant',
        content: 'SKU-101 costs $14.50.',
      },
      { role: 'user', content: 'Did you mean July?' },
    ]);
  });

  it('limits merged conversation history to the configured maximum', () => {
    const result = mergeStoredAndRequestMessages(
      [{ role: 'user', content: 'oldest' }],
      [
        { role: 'assistant', content: 'middle' },
        { role: 'user', content: 'latest' },
      ],
      2
    );

    expect(result).toEqual([
      { role: 'assistant', content: 'middle' },
      { role: 'user', content: 'latest' },
    ]);
  });
});
