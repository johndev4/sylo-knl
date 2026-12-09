import {
  isMarkdownTableSeparator,
  splitMarkdownTableRow,
  type ParsedTable,
} from './table-parser';

export interface IndexedChunk {
  content: string;
  chunkIndex: number;
}

export interface ChunkDocumentInput {
  title: string;
  markdown: string;
  tables?: ParsedTable[];
  maxChunkSize?: number;
  overlap?: number;
}

type DocumentSegment =
  | {
      type: 'prose';
      sectionHeading: string | null;
      text: string;
    }
  | {
      type: 'table';
      sectionHeading: string | null;
      headers: string[];
      rows: string[][];
    };

function cleanCell(value: string): string {
  return value
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripHeaderFormatting(value: string): string {
  return cleanCell(
    value
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/__([^_]+)__/g, '$1')
      .replace(/\*([^*]+)\*/g, '$1')
      .replace(/_([^_]+)_/g, '$1')
  );
}

function formatMarkdownRow(cells: string[]): string {
  return `| ${cells.map((c) => c.replace(/\|/g, '\\|')).join(' | ')} |`;
}

function formatTableHeaderPrefix(
  title: string,
  sectionHeading: string | null,
  headers: string[]
): string {
  const lines: string[] = [];
  if (title.trim()) {
    lines.push(`Document: ${title.trim()}`);
  }
  if (sectionHeading) {
    lines.push(`Section: ${sectionHeading}`);
  }
  lines.push(formatMarkdownRow(headers));
  lines.push(`| ${headers.map(() => '---').join(' | ')} |`);
  return lines.join('\n');
}

function formatProsePrefix(
  title: string,
  sectionHeading: string | null
): string {
  const lines: string[] = [];
  if (title.trim()) {
    lines.push(`Document: ${title.trim()}`);
  }
  if (sectionHeading) {
    lines.push(`Section: ${sectionHeading}`);
  }
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

function parseMarkdownSegments(
  markdown: string,
  parsedTables?: ParsedTable[]
): DocumentSegment[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const segments: DocumentSegment[] = [];
  let currentSection: string | null = null;
  let proseBuffer: string[] = [];
  let tableIdx = 0;

  const flushProse = () => {
    const joined = proseBuffer.join('\n').trim();
    if (joined) {
      segments.push({
        type: 'prose',
        sectionHeading: currentSection,
        text: joined,
      });
    }
    proseBuffer = [];
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const headingMatch = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*$/);
    if (headingMatch) {
      flushProse();
      currentSection = stripHeaderFormatting(headingMatch[1]);
      proseBuffer.push(line.trim());
      i += 1;
      continue;
    }

    if (
      i + 1 < lines.length &&
      line.includes('|') &&
      isMarkdownTableSeparator(lines[i + 1])
    ) {
      flushProse();

      let headers = splitMarkdownTableRow(line).map(stripHeaderFormatting);
      i += 2;

      const rawRows: string[][] = [];
      while (i < lines.length) {
        const rowLine = lines[i];
        if (!rowLine.trim() || !rowLine.includes('|')) {
          break;
        }
        rawRows.push(splitMarkdownTableRow(rowLine));
        i += 1;
      }

      let dataStart = 0;
      if (headers.every((h) => h.length === 0) && rawRows.length > 0) {
        headers = rawRows[0].map(stripHeaderFormatting);
        dataStart = 1;
      }

      const dataRows = rawRows
        .slice(dataStart)
        .map((row) => headers.map((_, idx) => cleanCell(row[idx] ?? '')))
        .filter((row) => row.some((cell) => cell.length > 0));

      const matchedParsed = parsedTables?.[tableIdx];
      const finalHeaders =
        matchedParsed && matchedParsed.headers.length > 0
          ? matchedParsed.headers
          : headers;
      const finalRows =
        matchedParsed && matchedParsed.rows.length > 0
          ? matchedParsed.rows
          : dataRows;
      const finalSection = matchedParsed?.sectionHeading ?? currentSection;

      if (finalHeaders.length > 0 && finalRows.length > 0) {
        segments.push({
          type: 'table',
          sectionHeading: finalSection,
          headers: finalHeaders,
          rows: finalRows,
        });
      }
      tableIdx += 1;
      continue;
    }

    proseBuffer.push(line);
    i += 1;
  }

  flushProse();
  return segments;
}

function splitFaqEntries(text: string): string[] {
  const lines = text.split('\n');
  if (/^\s{0,3}#{1,6}\s+faq\s*#*\s*$/i.test(lines[0] ?? '')) {
    lines.shift();
  }
  const entries: string[] = [];
  let currentEntry: string[] = [];
  let foundQuestion = false;

  const flushEntry = () => {
    const entry = currentEntry.join('\n').trim();
    if (entry) {
      entries.push(entry);
    }
    currentEntry = [];
  };

  for (const line of lines) {
    if (/^\s*\*\*.+\?\*\*\s*$/.test(line)) {
      if (foundQuestion) {
        flushEntry();
      } else if (currentEntry.join('\n').trim()) {
        flushEntry();
      }
      foundQuestion = true;
    }
    currentEntry.push(line);
  }
  flushEntry();

  return foundQuestion ? entries : [text];
}

function chunkFaqEntry(
  entry: string,
  maxChunkSize: number,
  overlap: number
): string[] {
  const lines = entry.split('\n');
  const questionIndex = lines.findIndex((line) =>
    /^\s*\*\*.+\?\*\*\s*$/.test(line)
  );
  if (questionIndex < 0) {
    return chunkText(entry, maxChunkSize, overlap);
  }

  const question = lines[questionIndex].trim();
  const answer = lines
    .slice(questionIndex + 1)
    .join('\n')
    .trim();
  if (!answer) {
    return [question];
  }

  const answerChunkSize = Math.max(200, maxChunkSize - question.length - 1);
  return chunkText(answer, answerChunkSize, overlap).map(
    (answerChunk) => `${question}\n${answerChunk}`
  );
}

/**
 * Legacy sentence-based prose chunker preserved for backwards compatibility.
 */
export function chunkText(
  text: string,
  maxChunkSize: number = 1000,
  overlap: number = 200
): string[] {
  if (!text.trim()) return [];

  const chunks: string[] = [];

  const sentences = (text.match(/[^.!?]+(?:[.!?]+|$)/g) || [text])
    .map((sentence) => sentence.trim())
    .filter(Boolean);

  let currentChunk = '';

  for (const sentence of sentences) {
    if (currentChunk.length + sentence.length > maxChunkSize) {
      if (currentChunk.length > 0) {
        chunks.push(currentChunk.trim());
        // Keep overlap from the end of the previous chunk
        const overlapStart = Math.max(0, currentChunk.length - overlap);
        currentChunk = currentChunk.substring(overlapStart) + sentence;
      } else {
        // If a single sentence is larger than maxChunkSize, just push it
        chunks.push(sentence.trim());
        currentChunk = '';
      }
    } else {
      currentChunk += ' ' + sentence;
    }
  }

  if (currentChunk.trim().length > 0) {
    chunks.push(currentChunk.trim());
  }

  return chunks;
}

/**
 * Chunk a document into ordered chunks without splitting table rows or losing
 * column headers, section headings, or document titles.
 */
export function chunkDocument(input: ChunkDocumentInput): IndexedChunk[] {
  const maxChunkSize = input.maxChunkSize ?? 1000;
  const overlap = input.overlap ?? 200;

  if (!input.markdown.trim()) {
    return [];
  }

  const segments = parseMarkdownSegments(input.markdown, input.tables);
  const rawChunks: string[] = [];

  for (const segment of segments) {
    if (segment.type === 'prose') {
      const prefix = formatProsePrefix(input.title, segment.sectionHeading);
      const effectiveMax = Math.max(200, maxChunkSize - prefix.length);
      const proseParts = /^faqs?$/i.test(segment.sectionHeading ?? '')
        ? splitFaqEntries(segment.text).flatMap((entry) =>
            chunkFaqEntry(entry, effectiveMax, overlap)
          )
        : chunkText(segment.text, effectiveMax, overlap);
      for (const part of proseParts) {
        rawChunks.push(`${prefix}${part}`.trim());
      }
    } else {
      const tablePrefix = formatTableHeaderPrefix(
        input.title,
        segment.sectionHeading,
        segment.headers
      );
      let currentRows: string[] = [];
      let currentLen = tablePrefix.length;

      for (const row of segment.rows) {
        const formattedRow = formatMarkdownRow(row);
        const addition = formattedRow.length + 1;

        if (currentRows.length > 0 && currentLen + addition > maxChunkSize) {
          rawChunks.push(`${tablePrefix}\n${currentRows.join('\n')}`);
          currentRows = [formattedRow];
          currentLen = tablePrefix.length + addition;
        } else {
          currentRows.push(formattedRow);
          currentLen += addition;
        }
      }

      if (currentRows.length > 0) {
        rawChunks.push(`${tablePrefix}\n${currentRows.join('\n')}`);
      }
    }
  }

  return rawChunks.map((content, chunkIndex) => ({
    content,
    chunkIndex,
  }));
}
