export interface ParsedTable {
  tableIndex: number;
  sectionHeading: string | null;
  headers: string[];
  rows: string[][];
  rowCount: number;
}

interface InlineRun {
  text?: unknown;
  styles?: Record<string, unknown>;
  content?: unknown;
}

interface BlockLike {
  type?: unknown;
  content?: unknown;
  children?: unknown;
}

function normalizeCellText(value: string): string {
  return value
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripMarkdownEmphasis(value: string): string {
  return normalizeCellText(
    value
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/__([^_]+)__/g, '$1')
      .replace(/\*([^*]+)\*/g, '$1')
      .replace(/_([^_]+)_/g, '$1')
  );
}

function extractInlineRuns(node: unknown): {
  text: string;
  hasNonEmptyText: boolean;
  allBold: boolean;
} {
  if (typeof node === 'string') {
    const clean = normalizeCellText(node);
    return { text: clean, hasNonEmptyText: clean.length > 0, allBold: false };
  }

  if (!Array.isArray(node)) {
    return { text: '', hasNonEmptyText: false, allBold: false };
  }

  const parts: string[] = [];
  let hasNonEmpty = false;
  let allBold = true;

  for (const item of node) {
    if (typeof item === 'string') {
      const clean = normalizeCellText(item);
      if (clean) {
        parts.push(item);
        hasNonEmpty = true;
        allBold = false;
      }
      continue;
    }

    if (!item || typeof item !== 'object') {
      continue;
    }

    const run = item as InlineRun;
    if (typeof run.text === 'string') {
      parts.push(run.text);
      if (normalizeCellText(run.text).length > 0) {
        hasNonEmpty = true;
        if (!run.styles || run.styles.bold !== true) {
          allBold = false;
        }
      }
    } else if (Array.isArray(run.content)) {
      const nested = extractInlineRuns(run.content);
      if (nested.text) {
        parts.push(nested.text);
      }
      if (nested.hasNonEmptyText) {
        hasNonEmpty = true;
        if (!nested.allBold) {
          allBold = false;
        }
      }
    }
  }

  return {
    text: normalizeCellText(parts.join('')),
    hasNonEmptyText: hasNonEmpty,
    allBold: hasNonEmpty && allBold,
  };
}

function extractBlockNoteCell(cell: unknown): {
  text: string;
  allBold: boolean;
} {
  if (typeof cell === 'string') {
    return { text: normalizeCellText(cell), allBold: false };
  }

  if (Array.isArray(cell)) {
    const info = extractInlineRuns(cell);
    return { text: info.text, allBold: info.allBold };
  }

  if (cell && typeof cell === 'object') {
    const obj = cell as { content?: unknown };
    const info = extractInlineRuns(obj.content);
    return { text: info.text, allBold: info.allBold };
  }

  return { text: '', allBold: false };
}

function isRowAllEmpty(cells: string[]): boolean {
  return cells.every((cell) => cell.length === 0);
}

/**
 * Extract structured tables from BlockNote `content_json` blocks.
 * Handles both explicit `headerRows >= 1` tables and pasted tables where
 * `headerRows === 0` with bold labels in the first non-empty row.
 */
export function extractTablesFromBlockNote(
  contentJson: unknown
): ParsedTable[] {
  if (!Array.isArray(contentJson)) {
    return [];
  }

  const tables: ParsedTable[] = [];
  let currentSection: string | null = null;

  const visit = (blocks: unknown[]) => {
    for (const rawBlock of blocks) {
      if (!rawBlock || typeof rawBlock !== 'object') {
        continue;
      }

      const block = rawBlock as BlockLike;

      if (block.type === 'heading') {
        const headingText = extractInlineRuns(block.content).text;
        if (headingText) {
          currentSection = headingText;
        }
      } else if (
        block.type === 'table' &&
        block.content &&
        typeof block.content === 'object'
      ) {
        const tableContent = block.content as {
          rows?: Array<{ cells?: unknown[] }>;
          headerRows?: number;
        };

        const rawRows = Array.isArray(tableContent.rows)
          ? tableContent.rows
          : [];
        if (rawRows.length > 0) {
          const parsedRows = rawRows.map((row) => {
            const cells = Array.isArray(row?.cells) ? row.cells : [];
            return cells.map(extractBlockNoteCell);
          });

          const headerRowsCount =
            typeof tableContent.headerRows === 'number' &&
            tableContent.headerRows > 0
              ? tableContent.headerRows
              : 0;

          let headers: string[] = [];
          let dataStartIndex = 0;

          if (headerRowsCount > 0) {
            const headerRow = parsedRows[headerRowsCount - 1] ?? parsedRows[0];
            headers = headerRow.map((c) => c.text);
            dataStartIndex = headerRowsCount;

            if (isRowAllEmpty(headers) && parsedRows.length > headerRowsCount) {
              headers = parsedRows[headerRowsCount].map((c) => c.text);
              dataStartIndex = headerRowsCount + 1;
            }
          } else {
            // Skip leading empty row if present
            let candidateIdx = 0;
            while (
              candidateIdx < parsedRows.length &&
              isRowAllEmpty(parsedRows[candidateIdx].map((c) => c.text))
            ) {
              candidateIdx += 1;
            }

            if (candidateIdx < parsedRows.length) {
              const candidateRow = parsedRows[candidateIdx];
              const nextRow = parsedRows[candidateIdx + 1];
              const candidateNonEmpty = candidateRow.filter(
                (c) => c.text.length > 0
              );
              const candidateAllBold =
                candidateNonEmpty.length > 0 &&
                candidateNonEmpty.every((c) => c.allBold);
              const nextAllBold =
                nextRow &&
                nextRow
                  .filter((c) => c.text.length > 0)
                  .every((c) => c.allBold);

              if (candidateAllBold && (!nextRow || !nextAllBold)) {
                headers = candidateRow.map((c) => c.text);
                dataStartIndex = candidateIdx + 1;
              } else {
                const colCount = Math.max(
                  ...parsedRows.map((r) => r.length),
                  1
                );
                headers = Array.from(
                  { length: colCount },
                  (_, idx) => `Column ${idx + 1}`
                );
                dataStartIndex = candidateIdx;
              }
            }
          }

          const dataRows = parsedRows
            .slice(dataStartIndex)
            .map((row) => headers.map((_, idx) => row[idx]?.text ?? ''))
            .filter((row) => !isRowAllEmpty(row));

          if (headers.length > 0 && dataRows.length > 0) {
            tables.push({
              tableIndex: tables.length,
              sectionHeading: currentSection,
              headers,
              rows: dataRows,
              rowCount: dataRows.length,
            });
          }
        }
      }

      if (Array.isArray(block.children) && block.children.length > 0) {
        visit(block.children);
      }
    }
  };

  visit(contentJson);
  return tables;
}

/**
 * Split a Markdown pipe-table row into trimmed cell strings.
 * Supports escaped pipes `\|`.
 */
export function splitMarkdownTableRow(line: string): string[] {
  const trimmed = line.trim();
  const stripped = trimmed.replace(/^\|/, '').replace(/\|$/, '');

  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    if (ch === '\\' && stripped[i + 1] === '|') {
      current += '|';
      i += 1;
      continue;
    }
    if (ch === '|') {
      cells.push(normalizeCellText(current));
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(normalizeCellText(current));
  return cells;
}

export function isMarkdownTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) {
    return false;
  }
  const cells = splitMarkdownTableRow(trimmed);
  return (
    cells.length > 0 &&
    cells.every((cell) => /^:?-{3,}:?$/.test(cell.replace(/\s+/g, '')))
  );
}

/**
 * Extract structured tables from Markdown text.
 * Handles standard GFM tables and BlockNote-exported tables with an empty
 * placeholder header row above a bold label row.
 */
export function extractTablesFromMarkdown(markdown: string): ParsedTable[] {
  if (!markdown || !markdown.trim()) {
    return [];
  }

  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const tables: ParsedTable[] = [];
  let currentSection: string | null = null;

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const headingMatch = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*$/);
    if (headingMatch) {
      currentSection = stripMarkdownEmphasis(headingMatch[1]);
      i += 1;
      continue;
    }

    if (
      i + 1 < lines.length &&
      line.includes('|') &&
      isMarkdownTableSeparator(lines[i + 1])
    ) {
      let headers = splitMarkdownTableRow(line).map(stripMarkdownEmphasis);
      i += 2; // Skip header and separator

      const rawDataRows: string[][] = [];
      while (i < lines.length) {
        const rowLine = lines[i];
        if (!rowLine.trim() || !rowLine.includes('|')) {
          break;
        }
        rawDataRows.push(splitMarkdownTableRow(rowLine));
        i += 1;
      }

      let dataStart = 0;
      if (isRowAllEmpty(headers) && rawDataRows.length > 0) {
        headers = rawDataRows[0].map(stripMarkdownEmphasis);
        dataStart = 1;
      }

      const dataRows = rawDataRows
        .slice(dataStart)
        .map((row) =>
          headers.map((_, idx) => normalizeCellText(row[idx] ?? ''))
        )
        .filter((row) => !isRowAllEmpty(row));

      if (headers.length > 0 && dataRows.length > 0) {
        tables.push({
          tableIndex: tables.length,
          sectionHeading: currentSection,
          headers,
          rows: dataRows,
          rowCount: dataRows.length,
        });
      }
      continue;
    }

    i += 1;
  }

  return tables;
}

/**
 * Extract structured tables preferring BlockNote `content_json` metadata
 * and falling back to Markdown parsing when `content_json` is unavailable.
 */
export function extractDocumentTables(input: {
  contentJson?: unknown;
  markdown?: string;
}): ParsedTable[] {
  const fromBlocks = input.contentJson
    ? extractTablesFromBlockNote(input.contentJson)
    : [];
  if (fromBlocks.length > 0) {
    return fromBlocks;
  }

  if (input.markdown) {
    return extractTablesFromMarkdown(input.markdown);
  }

  return [];
}
