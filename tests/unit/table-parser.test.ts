import fs from 'node:fs';
import path from 'node:path';
import {
  extractDocumentTables,
  extractTablesFromBlockNote,
  extractTablesFromMarkdown,
} from '@/lib/ai/table-parser';
import {
  SYNTHETIC_COURSE_CATALOG_MD,
  SYNTHETIC_INCIDENT_LOG_MD,
  SYNTHETIC_PRODUCT_INVENTORY_MD,
} from './fixtures/synthetic-tables';

const FIXTURES_DIR = path.join(__dirname, 'fixtures');

function countMarkdownPipeRows(markdown: string): number {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  let tableStarted = false;
  let dataRows = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!tableStarted && line.includes('|') && lines[i + 1]?.includes('---')) {
      tableStarted = true;
      i += 1; // skip divider
      continue;
    }
    if (tableStarted) {
      if (!line || !line.includes('|')) break;
      dataRows += 1;
    }
  }
  return dataRows;
}

describe('table-parser', () => {
  it('parses Detective Conan Episode Selections fixture including empty markdown header row', () => {
    const md = fs.readFileSync(
      path.join(FIXTURES_DIR, 'detective-conan-episode-selections.md'),
      'utf8'
    );
    const tables = extractTablesFromMarkdown(md);
    // Total pipe rows after divider is 71 (1 bold header row + 70 data rows)
    const rawPipeRowsAfterDivider = countMarkdownPipeRows(md);
    expect(rawPipeRowsAfterDivider).toBe(71);

    expect(tables).toHaveLength(1);
    expect(tables[0].sectionHeading).toBe(
      'Chronological List of Episode Selections:'
    );
    expect(tables[0].headers).toEqual([
      'Watch Order',
      'Anime Ep #',
      'Story Arc',
      'Arc Ep #',
      'Episode Title',
    ]);
    expect(tables[0].rowCount).toBe(70);
    expect(tables[0].rows).toHaveLength(70);
    expect(tables[0].rows[0]).toEqual([
      '1',
      '1',
      'Conan vs. the Black Organization',
      '1',
      'The Roller Coaster Murder Case',
    ]);
  });

  it('parses Detective Conan Anime Series fixture accurately', () => {
    const md = fs.readFileSync(
      path.join(FIXTURES_DIR, 'detective-conan-anime-series.md'),
      'utf8'
    );
    const expectedRows = countMarkdownPipeRows(md);
    const tables = extractTablesFromMarkdown(md);

    expect(tables).toHaveLength(1);
    expect(tables[0].sectionHeading).toBe('List of Manga Canon Episodes:');
    expect(tables[0].headers).toEqual([
      'Anime Ep #',
      'Episode Title',
      'Air Date',
    ]);
    expect(tables[0].rowCount).toBe(expectedRows);
    expect(tables[0].rows).toHaveLength(expectedRows);
  });

  it('extracts BlockNote tables with headerRows=0 and bold header cells', () => {
    const contentJson = [
      {
        type: 'heading',
        content: [{ type: 'text', text: 'Chronological List' }],
      },
      {
        type: 'table',
        content: {
          type: 'tableContent',
          headerRows: 0,
          rows: [
            {
              cells: [
                {
                  type: 'tableCell',
                  content: [
                    { type: 'text', text: 'Watch Order', styles: { bold: true } },
                  ],
                },
                {
                  type: 'tableCell',
                  content: [
                    { type: 'text', text: 'Anime Ep #', styles: { bold: true } },
                  ],
                },
              ],
            },
            {
              cells: [
                {
                  type: 'tableCell',
                  content: [{ type: 'text', text: '1', styles: {} }],
                },
                {
                  type: 'tableCell',
                  content: [{ type: 'text', text: '128', styles: {} }],
                },
              ],
            },
          ],
        },
      },
    ];

    const tables = extractTablesFromBlockNote(contentJson);
    expect(tables).toHaveLength(1);
    expect(tables[0].sectionHeading).toBe('Chronological List');
    expect(tables[0].headers).toEqual(['Watch Order', 'Anime Ep #']);
    expect(tables[0].rows).toEqual([['1', '128']]);
    expect(tables[0].rowCount).toBe(1);
  });

  it('parses synthetic tables across varied schemas', () => {
    const productTables = extractDocumentTables({
      markdown: SYNTHETIC_PRODUCT_INVENTORY_MD,
    });
    expect(productTables).toHaveLength(1);
    expect(productTables[0].headers).toEqual([
      'SKU',
      'Item Name',
      'Category',
      'Warehouse Zone',
      'Unit Price',
    ]);
    expect(productTables[0].rowCount).toBe(5);

    const incidentTables = extractDocumentTables({
      markdown: SYNTHETIC_INCIDENT_LOG_MD,
    });
    expect(incidentTables).toHaveLength(1);
    expect(incidentTables[0].headers).toEqual([
      'Incident ID',
      'Severity',
      'Service',
      'Owner Team',
      'Duration Mins',
    ]);
    expect(incidentTables[0].rowCount).toBe(6);

    const courseTables = extractDocumentTables({
      markdown: SYNTHETIC_COURSE_CATALOG_MD,
    });
    expect(courseTables).toHaveLength(1);
    expect(courseTables[0].headers).toEqual([
      'Course Code',
      'Department',
      'Credits',
      'Course Title',
      'Instructor',
    ]);
    expect(courseTables[0].rowCount).toBe(4);
  });
});
