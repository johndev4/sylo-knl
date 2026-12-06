/**
 * Query analysis and conversation memory integration for RAG.
 * Analyzes conversation history to:
 * 1. Detect document creation/modification requests (prompting to use Library Document Editor).
 * 2. Detect out-of-scope requests (unrelated general knowledge, external tasks).
 * 3. Identify purely conversational messages (greetings, meta-chat questions, Sylo help).
 * 4. Reformulate follow-up questions into standalone semantic queries.
 * 5. Extract relevant tag keywords for tag-based document matching.
 * 6. Classify structured table intent, target document hints, and column filters.
 */

import { z } from 'zod';
import { generateAnswer } from '@/lib/ai/core/llm';
import { logger } from '@/lib/logging/logger';

export const QueryIntentSchema = z.enum([
  'lookup',
  'count',
  'existence',
  'list',
  'general',
]);

export type QueryIntent = z.infer<typeof QueryIntentSchema>;

export const StructuredFilterSchema = z.object({
  columnHint: z.string().trim().optional(),
  value: z.string().trim().min(1),
});

export type StructuredFilter = z.infer<typeof StructuredFilterSchema>;

export interface AnalyzedQuery {
  isDocumentActionRequest: boolean;
  isOutOfScope: boolean;
  isUserCorrection: boolean;
  correctionSearchQuery: string;
  isConversationalOnly: boolean;
  needsClarification: boolean;
  clarificationQuestion: string;
  standaloneQuery: string;
  tagKeywords: string[];
  intent: QueryIntent;
  targetDocumentHint: string;
  structuredFilters: StructuredFilter[];
}

const RawAnalyzedQuerySchema = z.object({
  isDocumentActionRequest: z.boolean().catch(false),
  isOutOfScope: z.boolean().catch(false),
  isUserCorrection: z.boolean().catch(false),
  correctionSearchQuery: z.string().catch(''),
  isConversationalOnly: z.boolean().catch(false),
  needsClarification: z.boolean().catch(false),
  clarificationQuestion: z.string().catch(''),
  standaloneQuery: z.string().catch(''),
  tagKeywords: z.array(z.string()).catch([]),
  intent: QueryIntentSchema.catch('general'),
  targetDocumentHint: z.string().catch(''),
  structuredFilters: z
    .array(
      z.object({
        columnHint: z.string().nullable().optional(),
        value: z.union([z.string(), z.number()]),
      })
    )
    .catch([]),
});

const COMMON_STOPWORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'by',
  'for',
  'from',
  'has',
  'he',
  'in',
  'is',
  'it',
  'its',
  'of',
  'on',
  'that',
  'the',
  'to',
  'was',
  'were',
  'will',
  'with',
  'this',
  'what',
  'when',
  'where',
  'which',
  'who',
  'why',
  'how',
  'can',
  'could',
  'would',
  'should',
  'about',
  'tell',
  'me',
  'you',
  'your',
  'i',
  'my',
]);

/**
 * Fallback keyword extraction from text when LLM analysis is skipped or fails.
 */
export function extractSimpleKeywords(text: string, max: number = 4): string[] {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length > 2 && !COMMON_STOPWORDS.has(w));

  return Array.from(new Set(words)).slice(0, max);
}

/**
 * Deterministic fallback extractor for structured table queries when LLM
 * analysis omits structured fields or returns malformed JSON.
 */
export function extractStructuredQueryFallback(queryText: string): {
  intent: QueryIntent;
  targetDocumentHint: string;
  structuredFilters: StructuredFilter[];
} {
  const normalized = queryText.trim();
  if (!normalized) {
    return { intent: 'general', targetDocumentHint: '', structuredFilters: [] };
  }

  let intent: QueryIntent = 'general';
  if (
    /\bhow\s+many\b|\bcount\s+of\b|\btotal\s+(?:number\s+of\s+)?\b|\bnumber\s+of\b/i.test(
      normalized
    )
  ) {
    intent = 'count';
  } else if (
    /^(?:is|are|does|do|was|were|has|have)\b.*\b(?:in|included|listed|present|part\s+of|contained)\b/i.test(
      normalized
    )
  ) {
    intent = 'existence';
  } else if (
    /\b(?:equivalent\s+of|what\s+is\s+(?:the\s+)?[a-z0-9\s#-]+?\s+(?:of|for)\b|which\s+(?:episode|row|item|entry|record)\b)/i.test(
      normalized
    )
  ) {
    intent = 'lookup';
  } else if (/^(?:list|show|give\s+me)\s+(?:all|every)\b/i.test(normalized)) {
    intent = 'list';
  }

  let targetDocumentHint = '';
  const docHintPatterns = [
    /\b(?:in|from|on)\s+the\s+([a-z0-9][a-z0-9\s:'"-]{1,60}?)(?:\s+(?:list|table|document|doc|guide|catalog|log|inventory|schedule))?(?:\?|$)/i,
    /\bof\s+the\s+([a-z0-9][a-z0-9\s:'"-]{1,60}?)(?:\s+(?:list|table|document|doc|guide|catalog|log|inventory|schedule))?(?:\?|$)/i,
    /\bdoes\s+the\s+([a-z0-9][a-z0-9\s:'"-]{1,60}?)\s+(?:have|contain|include|list)\b/i,
  ];

  for (const pattern of docHintPatterns) {
    const match = normalized.match(pattern);
    if (match?.[1]) {
      const candidate = match[1]
        .replace(/^['"]|['"]$/g, '')
        .replace(/\b(?:arc|group|category|section)\b$/i, '')
        .trim();
      if (candidate.length >= 3) {
        targetDocumentHint = candidate;
        break;
      }
    }
  }

  const structuredFilters: StructuredFilter[] = [];
  const seenValues = new Set<string>();
  const addFilter = (value: string, columnHint?: string) => {
    const cleanVal = value.trim();
    if (!cleanVal) return;
    const key = cleanVal.toLowerCase();
    if (seenValues.has(key)) return;
    seenValues.add(key);
    structuredFilters.push({
      ...(columnHint ? { columnHint: columnHint.trim() } : {}),
      value: cleanVal,
    });
  };

  // 1. Extract quoted values (e.g., 'Conan vs. the Black Organization')
  const quotedPattern = /(['"])([^'"]{2,120})\1(?:\s+([a-z]+))?/gi;
  for (const match of normalized.matchAll(quotedPattern)) {
    const quotedVal = match[2].trim();
    const trailingWord = match[3]?.trim();
    const hint =
      trailingWord &&
      /^(?:arc|category|group|department|team|severity|status|type)$/i.test(
        trailingWord
      )
        ? trailingWord
        : undefined;
    addFilter(quotedVal, hint);
  }

  // 2. Extract arc/group-qualified episode numbers (e.g., "episode 1 of the '...' arc")
  const groupEpMatch = normalized.match(
    /\b(?:episode|ep)\s*#?\s*(\d+)\s+of\s+(?:the\s+)?['"][^'"]+['"]\s+arc\b/i
  );
  if (groupEpMatch?.[1]) {
    addFilter(groupEpMatch[1], 'arc ep');
  }

  // 3. Extract labeled identifiers/numbers (e.g., "episode 195", "SKU WDG-102", "course CS-204")
  const labeledIdPattern =
    /\b(episode|ep|watch\s+order|arc\s+ep|sku|course|ticket|incident|id|code|item)\s*#?\s*([A-Za-z0-9]+(?:-[A-Za-z0-9]+)+|\d+)\b/gi;
  for (const match of normalized.matchAll(labeledIdPattern)) {
    const label = match[1].toLowerCase();
    const value = match[2];
    addFilter(value, label);
  }

  // 4. Extract standalone alphanumeric codes (e.g., WDG-102, INC-404, P1, P2)
  const codePattern = /\b([A-Z]{2,}-\d+|P[0-4])\b/g;
  for (const match of normalized.matchAll(codePattern)) {
    addFilter(match[1]);
  }

  // 5. Fallback: standalone numbers in existence/lookup queries
  if (
    structuredFilters.length === 0 &&
    (intent === 'existence' || intent === 'lookup')
  ) {
    const numMatch = normalized.match(/\b(\d+)\b/);
    if (numMatch?.[1]) {
      addFilter(numMatch[1]);
    }
  }

  return { intent, targetDocumentHint, structuredFilters };
}

const QUERY_ANALYSIS_SYSTEM_PROMPT = `You are a query analysis assistant for a RAG knowledge base.
Analyze the user's latest message in context of the ongoing conversation history.

Tasks:
1. "isDocumentActionRequest": Set to true IF the user's message is asking to create a document, add or save content as a document, insert information into a document, or update an existing document in a library (e.g. "Create a document called X", "Add this note to the library", "Save our conversation as a document", "Insert this section into doc Y").
2. "isOutOfScope": Set to true only when the user explicitly requests external general knowledge or an unrelated task (e.g., recipes, weather, celebrity gossip, unrelated general news, or writing code from scratch). A short factual question or a question about a named subject is NOT automatically out of scope: assume it may refer to the selected library and allow retrieval to check. Set to false if isDocumentActionRequest is true or if it asks about documents/topics/facts in their libraries, including broad library overviews and key takeaways, asks about using Sylo/library chat, or is conversational dialogue.
3. "isUserCorrection": Set to true ONLY when ALL of the following hold:
   - isDocumentActionRequest and isOutOfScope are both false.
   - The user's latest message contradicts, disputes, or corrects a specific factual claim that the assistant made earlier in this conversation (e.g., "episode 195 was aired July not June", "it was July not June", "actually the date is X", "you're wrong, it's Y", "no, that's incorrect").
   - The conversation history clearly establishes the subject and fact being disputed (e.g. prior assistant turn already mentioned "Episode 195 of Detective Conan aired on June 19, 2000").
   - If there is no prior assistant factual claim being disputed in the conversation history, set this to false.
4. "correctionSearchQuery": When isUserCorrection is true, provide a concise standalone search query designed to retrieve the true facts about the disputed item from the libraries (e.g., "Detective Conan episode 195 air date"). Otherwise return an empty string.
5. "isConversationalOnly": Set to true IF AND ONLY IF the user's message is a greeting, small talk, pleasantry, acknowledgment, question about how to use Sylo, or asking about the conversation history itself (e.g. "summarize what we discussed", "repeat your last point", "hello", "thank you") that requires NO external knowledge base document retrieval. Questions asking for summaries, main topics, or key takeaways from library documents require retrieval and are NOT conversational-only. If isDocumentActionRequest, isOutOfScope, or isUserCorrection is true, set this to false.
6. "needsClarification": Set to true ONLY when ALL of the following are true:
   - isDocumentActionRequest, isOutOfScope, isUserCorrection, and isConversationalOnly are all false.
   - Either (a) the request is too broad or underspecified to search effectively without narrowing, OR (b) the question contains a specific entity or reference (e.g. an episode number, a chapter, a character name fragment, a product SKU, a date) that cannot be resolved to a subject/topic/series from conversation history or the selected libraries.
   - The conversation history does NOT already establish the missing subject or scope (e.g. if a prior assistant message already identified the show, needsClarification must be false).
   - The query is NOT a broad library overview request (e.g. "What is this library about?" or "List all documents") — those proceed to retrieval even without a named subject.
   - If the user's latest message looks like a direct answer to a clarifying question the assistant just asked (e.g. a single proper noun reply such as "Naruto" or "Detective Conan" after the assistant asked which show they meant), set needsClarification to false.
7. "clarificationQuestion": When needsClarification is true, provide one concise, brief question asking for the missing context or narrowing the overly broad topic so the pipeline can ask the user (e.g. "Which show, series, or topic does episode 195 belong to?"). Otherwise return an empty string.
8. "standaloneQuery": A standalone, clear search query rewritten to resolve pronouns ("it", "they", "the first one", "that project") and conversational references using prior messages, suitable for vector search. When the user's latest message answers a prior clarifying question from the assistant, merge the original question and the clarification into one complete query here. If isUserCorrection is true, provide the correctionSearchQuery here as well. If isDocumentActionRequest, isConversationalOnly, isOutOfScope, or needsClarification is true, provide an empty string.
9. "tagKeywords": Array of 1 to 5 concise, lowercase topic keywords or potential document tags (e.g. ["architecture", "auth", "onboarding"]) extracted from the user's question or disputed subject. If isDocumentActionRequest, isConversationalOnly, isOutOfScope, or needsClarification is true or no clear topics exist, return an empty array.
10. "intent": Classify the query type for table/structured retrieval:
   - "existence": asking whether an item/entry is included/present/listed in a table or list (e.g., "Is episode 195 included in the episode selections list?").
   - "lookup": matching a row by one or more columns and reading another column (e.g., "What is the anime episode equivalent of episode 1 of the 'Conan vs. the Black Organization' arc?").
   - "count": asking "how many" items exist in a whole table or within a group/category (e.g., "How many manga canon episodes...", "How many episodes are in the '...' arc?").
   - "list": asking to list/enumerate matching rows from a table.
   - "general": any non-tabular question, summary, or broad overview.
11. "targetDocumentHint": Optional concise name/phrase of the document or list named or implied by the user (e.g., "episode selections", "anime series", "product inventory"), or "" if none.
12. "structuredFilters": Array of { "columnHint"?: string, "value": string } representing row-level filter criteria from the query (e.g., [{"columnHint": "arc", "value": "Conan vs. the Black Organization"}, {"columnHint": "arc ep", "value": "1"}]). Do NOT put the document name itself in structuredFilters. Return [] if counting a whole table or for general queries.

Return ONLY a valid JSON object in this exact shape without extra commentary:
{
  "isDocumentActionRequest": boolean,
  "isOutOfScope": boolean,
  "isUserCorrection": boolean,
  "correctionSearchQuery": string,
  "isConversationalOnly": boolean,
  "needsClarification": boolean,
  "clarificationQuestion": string,
  "standaloneQuery": string,
  "tagKeywords": string[],
  "intent": "lookup" | "count" | "existence" | "list" | "general",
  "targetDocumentHint": string,
  "structuredFilters": [{ "columnHint": string, "value": string }]
}`;

function sanitizeStructuredFilters(
  rawFilters: Array<{ columnHint?: string | null; value: string | number }>
): StructuredFilter[] {
  const sanitized: StructuredFilter[] = [];
  for (const item of rawFilters) {
    const val = String(item.value ?? '').trim();
    if (!val) continue;
    const hint =
      typeof item.columnHint === 'string' && item.columnHint.trim().length > 0
        ? item.columnHint.trim()
        : undefined;
    sanitized.push({ ...(hint ? { columnHint: hint } : {}), value: val });
  }
  return sanitized;
}

/**
 * Analyze the user query with conversation history.
 */
export async function analyzeChatQuery(
  messages: Array<{ role: 'user' | 'assistant'; content: string }>
): Promise<AnalyzedQuery> {
  const latestMessage = messages[messages.length - 1];
  if (!latestMessage || !latestMessage.content.trim()) {
    return {
      isDocumentActionRequest: false,
      isOutOfScope: false,
      isUserCorrection: false,
      correctionSearchQuery: '',
      isConversationalOnly: true,
      needsClarification: false,
      clarificationQuestion: '',
      standaloneQuery: '',
      tagKeywords: [],
      intent: 'general',
      targetDocumentHint: '',
      structuredFilters: [],
    };
  }

  const queryText = latestMessage.content.trim();
  const history = messages.slice(0, -1);

  if (
    history.length === 0 &&
    /\b(?:library|libraries|documents?)\b/i.test(queryText) &&
    /\b(?:mainly about|main topics?|(?:key|important) takeaways)\b/i.test(
      queryText
    )
  ) {
    return {
      isDocumentActionRequest: false,
      isOutOfScope: false,
      isUserCorrection: false,
      correctionSearchQuery: '',
      isConversationalOnly: false,
      needsClarification: false,
      clarificationQuestion: '',
      standaloneQuery: queryText,
      tagKeywords: [],
      intent: 'general',
      targetDocumentHint: '',
      structuredFilters: [],
    };
  }

  // Quick check for obvious greetings on a fresh session
  if (
    history.length === 0 &&
    /^(hi|hello|hey|greetings|good morning|good afternoon|good evening)[!.]*$/i.test(
      queryText
    )
  ) {
    return {
      isDocumentActionRequest: false,
      isOutOfScope: false,
      isUserCorrection: false,
      correctionSearchQuery: '',
      isConversationalOnly: true,
      needsClarification: false,
      clarificationQuestion: '',
      standaloneQuery: '',
      tagKeywords: [],
      intent: 'general',
      targetDocumentHint: '',
      structuredFilters: [],
    };
  }

  try {
    // Format conversation history for analyzer prompt (keeping up to last 8 turns)
    const recentHistory = history.slice(-8).map((m) => ({
      role: m.role,
      content: m.content,
    }));

    const analysisInput = [
      ...recentHistory,
      {
        role: 'user' as const,
        content: `Analyze this latest message for RAG retrieval:\n"${queryText}"`,
      },
    ];

    const response = await generateAnswer(
      QUERY_ANALYSIS_SYSTEM_PROMPT,
      analysisInput,
      {
        temperature: 0.1,
        maxTokens: 350,
      }
    );

    // Strip markdown code fences if returned by LLM
    const cleaned = response
      .replace(/^```json\s*/i, '')
      .replace(/^```\s*/i, '')
      .replace(/```\s*$/i, '')
      .trim();

    const jsonParsed: unknown = JSON.parse(cleaned);
    const validated = RawAnalyzedQuerySchema.safeParse(jsonParsed);
    if (!validated.success) {
      throw new Error('Query analyzer output failed schema validation');
    }
    const parsed = validated.data;

    const isDocumentActionRequest = parsed.isDocumentActionRequest;
    const isOutOfScope = !isDocumentActionRequest && parsed.isOutOfScope;
    const isUserCorrection =
      !isDocumentActionRequest && !isOutOfScope && parsed.isUserCorrection;
    const correctionSearchQuery =
      isUserCorrection && parsed.correctionSearchQuery.trim().length > 0
        ? parsed.correctionSearchQuery.trim()
        : '';
    const isConversationalOnly =
      !isDocumentActionRequest &&
      !isOutOfScope &&
      !isUserCorrection &&
      parsed.isConversationalOnly;
    const isSpecialBranch =
      isDocumentActionRequest ||
      isOutOfScope ||
      isUserCorrection ||
      isConversationalOnly;
    const needsClarification = !isSpecialBranch && parsed.needsClarification;
    const isAnySpecialBranch = isSpecialBranch || needsClarification;

    const standaloneQuery = isUserCorrection
      ? correctionSearchQuery || queryText
      : !isAnySpecialBranch && parsed.standaloneQuery.trim().length > 0
        ? parsed.standaloneQuery.trim()
        : isAnySpecialBranch
          ? ''
          : queryText;

    const fallback = extractStructuredQueryFallback(
      standaloneQuery || queryText
    );
    const sanitizedLlmFilters = sanitizeStructuredFilters(
      parsed.structuredFilters
    );

    const intent: QueryIntent = isAnySpecialBranch
      ? 'general'
      : parsed.intent !== 'general'
        ? parsed.intent
        : fallback.intent;

    const targetDocumentHint = isAnySpecialBranch
      ? ''
      : parsed.targetDocumentHint.trim() || fallback.targetDocumentHint;

    const structuredFilters = isAnySpecialBranch
      ? []
      : sanitizedLlmFilters.length > 0
        ? sanitizedLlmFilters
        : fallback.structuredFilters;

    return {
      isDocumentActionRequest,
      isOutOfScope,
      isUserCorrection,
      correctionSearchQuery,
      isConversationalOnly,
      needsClarification,
      clarificationQuestion:
        needsClarification && parsed.clarificationQuestion.trim().length > 0
          ? parsed.clarificationQuestion.trim()
          : '',
      standaloneQuery,
      tagKeywords:
        !isAnySpecialBranch || isUserCorrection
          ? parsed.tagKeywords.length > 0
            ? parsed.tagKeywords
                .map((t) => t.trim().toLowerCase())
                .filter((t) => t.length > 0)
            : extractSimpleKeywords(standaloneQuery || queryText)
          : [],
      intent,
      targetDocumentHint,
      structuredFilters,
    };
  } catch {
    logger.warn('Chat query analysis failed; using the original query');
    const fallback = extractStructuredQueryFallback(queryText);
    return {
      isDocumentActionRequest: false,
      isOutOfScope: false,
      isUserCorrection: false,
      correctionSearchQuery: '',
      isConversationalOnly: false,
      needsClarification: false,
      clarificationQuestion: '',
      standaloneQuery: queryText,
      tagKeywords: extractSimpleKeywords(queryText),
      intent: fallback.intent,
      targetDocumentHint: fallback.targetDocumentHint,
      structuredFilters: fallback.structuredFilters,
    };
  }
}
