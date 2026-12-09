import { chunkDocument } from '@/lib/ai/chunking';
import { extractTablesFromMarkdown } from '@/lib/ai/table-parser';
import { SYNTHETIC_PRODUCT_INVENTORY_MD } from './fixtures/synthetic-tables';

describe('chunkDocument row-aware table chunking', () => {
  it('never splits table rows across punctuation and repeats headers + title in every chunk', () => {
    const md = SYNTHETIC_PRODUCT_INVENTORY_MD;
    const tables = extractTablesFromMarkdown(md);
    const chunks = chunkDocument({
      title: 'Warehouse Product Inventory',
      markdown: md,
      tables,
      maxChunkSize: 220,
    });

    expect(chunks.length).toBeGreaterThan(1);
    chunks.forEach((chunk, idx) => {
      expect(chunk.chunkIndex).toBe(idx);
      expect(chunk.content).toContain('Document: Warehouse Product Inventory');
    });

    const tableChunks = chunks.filter((c) =>
      c.content.includes('| SKU | Item Name | Category |')
    );
    expect(tableChunks.length).toBeGreaterThan(1);

    // Count total data rows across all table chunks (subtracting header + separator)
    let totalRowsInChunks = 0;
    for (const tc of tableChunks) {
      expect(tc.content).toContain('Section: Active SKU Catalog');
      const pipeLines = tc.content
        .split('\n')
        .filter((line) => line.trim().startsWith('|'));
      // First 2 pipe lines are header + separator
      expect(pipeLines.length).toBeGreaterThan(2);
      const dataLines = pipeLines.slice(2);
      for (const rowLine of dataLines) {
        // Every row must have all 5 columns intact (6 pipes including edges)
        const pipes = (rowLine.match(/\|/g) || []).length;
        expect(pipes).toBe(6);
      }
      totalRowsInChunks += dataLines.length;
    }

    expect(totalRowsInChunks).toBe(5);
    expect(tableChunks.map((c) => c.content).join('\n')).toContain(
      '| WDG-101 | Precision Bearing v1.2 | Hardware | North | $14.50 |'
    );
  });

  it('keeps punctuation inside synthetic table cells intact without splitting', () => {
    const tables = extractTablesFromMarkdown(SYNTHETIC_PRODUCT_INVENTORY_MD);
    const chunks = chunkDocument({
      title: 'Warehouse Product Inventory',
      markdown: SYNTHETIC_PRODUCT_INVENTORY_MD,
      tables,
      maxChunkSize: 320,
    });

    const tableChunks = chunks.filter((c) =>
      c.content.includes('| SKU | Item Name | Category |')
    );
    expect(tableChunks.length).toBeGreaterThan(1);

    const allTableContent = tableChunks.map((c) => c.content).join('\n');
    expect(allTableContent).toContain('Precision Bearing v1.2');
    expect(allTableContent).toContain('Optical Sensor Pro!');
    expect(allTableContent).toContain('Servo Controller Mini?');
    expect(allTableContent).toContain('$9.99');
  });

  it('keeps each FAQ question with its answer in separate retrieval chunks', () => {
    const markdown = `# Detective Conan Anime Episode Selections

Tags: Detective Conan, anime, episode selections

## Summary
This document lists selected Detective Conan anime episodes in broadcast order.

## Key Facts
- Episode number: anime broadcast order
- Information current as of 2026-12-09

## Glossary
- Ep #: episode number within the series

## Selection Notes
Detective Conan episode selections are organized by broadcast order.

## FAQ
**Which episode aired on June 19, 2000?**
Episode 1 aired on June 19, 2000.

**What does Ep # mean?**
Ep # means the episode number within the series.
`;
    const chunks = chunkDocument({
      title: 'Detective Conan Anime Episode Selections',
      markdown,
    });
    const faqChunks = chunks.filter((chunk) =>
      chunk.content.includes('Section: FAQ')
    );

    expect(faqChunks).toHaveLength(2);
    expect(faqChunks[0].content).toContain(
      '**Which episode aired on June 19, 2000?**'
    );
    expect(faqChunks[0].content).toContain('Episode 1 aired on June 19, 2000.');
    expect(faqChunks[0].content).not.toContain('What does Ep # mean?');
    expect(faqChunks[1].content).toContain('**What does Ep # mean?**');
    expect(faqChunks[1].content).toContain(
      'Ep # means the episode number within the series.'
    );
    expect(faqChunks[1].content).not.toContain(
      'Which episode aired on June 19, 2000?'
    );
  });
});
