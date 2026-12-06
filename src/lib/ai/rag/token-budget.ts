export const DEFAULT_RAG_CONTEXT_TOKEN_BUDGET = 3000;
export const CHARS_PER_TOKEN_ESTIMATE = 4;

function parsePositiveInt(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Number.parseInt(value.trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return null;
  }
  return parsed;
}

/**
 * Optional Ollama `num_ctx` configured via OLLAMA_NUM_CTX.
 */
export function getConfiguredOllamaNumCtx(): number | undefined {
  return parsePositiveInt(process.env.OLLAMA_NUM_CTX) ?? undefined;
}

/**
 * Resolve the maximum token budget allocated for retrieved document context.
 * Priority:
 * 1. RAG_CONTEXT_TOKEN_BUDGET (explicit override)
 * 2. 60% of OLLAMA_NUM_CTX when OLLAMA_NUM_CTX is configured
 * 3. DEFAULT_RAG_CONTEXT_TOKEN_BUDGET (3000 tokens, safe for default 4096 num_ctx)
 */
export function getContextTokenBudget(): number {
  const explicitBudget = parsePositiveInt(process.env.RAG_CONTEXT_TOKEN_BUDGET);
  if (explicitBudget !== null) {
    return explicitBudget;
  }

  const numCtx = getConfiguredOllamaNumCtx();
  if (numCtx !== undefined) {
    return Math.max(512, Math.floor(numCtx * 0.6));
  }

  return DEFAULT_RAG_CONTEXT_TOKEN_BUDGET;
}

/**
 * Deterministic token estimator (~4 chars per token).
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / CHARS_PER_TOKEN_ESTIMATE);
}

/**
 * Check whether all chunks together fit inside the given token budget.
 */
export function canChunksFitBudget(
  chunks: Array<{ content: string }>,
  budgetTokens: number
): boolean {
  let total = 0;
  for (const chunk of chunks) {
    total += estimateTokens(chunk.content);
    if (total > budgetTokens) {
      return false;
    }
  }
  return true;
}

/**
 * Select ordered/ranked chunks up to the token budget.
 */
export function fitChunksWithinBudget<T extends { content: string }>(
  chunks: T[],
  budgetTokens: number
): { chunks: T[]; truncated: boolean; estimatedTokens: number } {
  const selected: T[] = [];
  let usedTokens = 0;
  let truncated = false;

  for (const chunk of chunks) {
    const chunkTokens = estimateTokens(chunk.content);
    if (selected.length > 0 && usedTokens + chunkTokens > budgetTokens) {
      truncated = true;
      break;
    }
    selected.push(chunk);
    usedTokens += chunkTokens;
    if (usedTokens > budgetTokens) {
      truncated = chunks.length > selected.length;
      break;
    }
  }

  return {
    chunks: selected,
    truncated,
    estimatedTokens: usedTokens,
  };
}
