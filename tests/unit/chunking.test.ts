import fs from 'node:fs';
import path from 'node:path';
import { chunkDocument } from '@/lib/ai/chunking';
import { extractTablesFromMarkdown } from '@/lib/ai/table-parser';
import { SYNTHETIC_PRODUCT_INVENTORY_MD } from './fixtures/synthetic-tables';

const FIXTURES_DIR = path.join(__dirname, 'fixtures');

describe('chunkDocument row-aware table chunking', () => {
  it('never splits table rows across punctuation and repeats headers + title in every chunk', () => {
    const md = fs.readFileSync(
      path.join(FIXTURES_DIR, 'detective-conan-episode-selections.md'),
      'utf8'
    );
    const tables = extractTablesFromMarkdown(md);
    const chunks = chunkDocument({
      title: 'Detective Conan: Episode Selections',
      markdown: md,
      tables,
      maxChunkSize: 800,
    });

    expect(chunks.length).toBeGreaterThan(2);
    chunks.forEach((chunk, idx) => {
      expect(chunk.chunkIndex).toBe(idx);
      expect(chunk.content).toContain(
        'Document: Detective Conan: Episode Selections'
      );
    });

    const tableChunks = chunks.filter((c) =>
      c.content.includes('| Watch Order | Anime Ep # | Story Arc |')
    );
    expect(tableChunks.length).toBeGreaterThan(1);

    // Count total data rows across all table chunks (subtracting header + separator)
    let totalRowsInChunks = 0;
    for (const tc of tableChunks) {
      expect(tc.content).toContain(
        'Section: Chronological List of Episode Selections:'
      );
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

    expect(totalRowsInChunks).toBe(70);

    // Verify "Conan vs." rows (e.g. Black Organization, Kid the Phantom Thief) are never split on "vs."
    const vsChunks = tableChunks.filter((c) => c.content.includes('Conan vs.'));
    expect(vsChunks.length).toBeGreaterThan(0);
    for (const vc of vsChunks) {
      for (const line of vc.content.split('\n')) {
        if (line.includes('Conan vs.')) {
          expect(
            line.includes('Conan vs. the Black Organization') ||
              line.includes('Conan vs. Kid the Phantom Thief')
          ).toBe(true);
        }
      }
    }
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
});
