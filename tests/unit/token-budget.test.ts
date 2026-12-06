import {
  DEFAULT_RAG_CONTEXT_TOKEN_BUDGET,
  canChunksFitBudget,
  estimateTokens,
  fitChunksWithinBudget,
  getContextTokenBudget,
} from '@/lib/ai/rag/token-budget';

describe('token-budget', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.RAG_CONTEXT_TOKEN_BUDGET;
    delete process.env.OLLAMA_NUM_CTX;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('uses DEFAULT_RAG_CONTEXT_TOKEN_BUDGET (3000) when no env vars are set', () => {
    expect(getContextTokenBudget()).toBe(DEFAULT_RAG_CONTEXT_TOKEN_BUDGET);
    expect(getContextTokenBudget()).toBe(3000);
  });

  it('derives 60% of OLLAMA_NUM_CTX when RAG_CONTEXT_TOKEN_BUDGET is unset', () => {
    process.env.OLLAMA_NUM_CTX = '8192';
    expect(getContextTokenBudget()).toBe(Math.floor(8192 * 0.6));
  });

  it('prefers explicit RAG_CONTEXT_TOKEN_BUDGET over OLLAMA_NUM_CTX', () => {
    process.env.OLLAMA_NUM_CTX = '8192';
    process.env.RAG_CONTEXT_TOKEN_BUDGET = '2000';
    expect(getContextTokenBudget()).toBe(2000);
  });

  it('includes an under-budget document whole and falls back to capped chunks when over budget', () => {
    const smallDocChunks = [
      { id: 'c1', content: 'A'.repeat(400), chunk_index: 0 },
      { id: 'c2', content: 'B'.repeat(400), chunk_index: 1 },
    ];
    expect(canChunksFitBudget(smallDocChunks, 300)).toBe(true);
    const fullFit = fitChunksWithinBudget(smallDocChunks, 300);
    expect(fullFit.truncated).toBe(false);
    expect(fullFit.chunks).toHaveLength(2);

    const largeDocChunks = Array.from({ length: 10 }, (_, idx) => ({
      id: `c${idx}`,
      content: `Row ${idx}: ${'X'.repeat(390)}`,
      chunk_index: idx,
    }));
    expect(canChunksFitBudget(largeDocChunks, 300)).toBe(false);
    const partialFit = fitChunksWithinBudget(largeDocChunks, 300);
    expect(partialFit.truncated).toBe(true);
    expect(partialFit.chunks.length).toBeLessThan(largeDocChunks.length);
    expect(partialFit.estimatedTokens).toBeLessThanOrEqual(300);
    expect(estimateTokens('abcd')).toBe(1);
  });
});
