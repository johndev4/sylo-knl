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
  it('parses a product inventory table and its values', () => {
    const md = SYNTHETIC_PRODUCT_INVENTORY_MD;
    const tables = extractTablesFromMarkdown(md);
    const rawPipeRowsAfterDivider = countMarkdownPipeRows(md);
    expect(rawPipeRowsAfterDivider).toBe(5);

    expect(tables).toHaveLength(1);
    expect(tables[0].sectionHeading).toBe('Active SKU Catalog');
    expect(tables[0].headers).toEqual([
      'SKU',
      'Item Name',
      'Category',
      'Warehouse Zone',
      'Unit Price',
    ]);
    expect(tables[0].rowCount).toBe(5);
    expect(tables[0].rows).toHaveLength(5);
    expect(tables[0].rows[0]).toEqual([
      'WDG-101',
      'Precision Bearing v1.2',
      'Hardware',
      'North',
      '$14.50',
    ]);
  });

  it('parses an incident log table accurately', () => {
    const md = SYNTHETIC_INCIDENT_LOG_MD;
    const expectedRows = countMarkdownPipeRows(md);
    const tables = extractTablesFromMarkdown(md);

    expect(tables).toHaveLength(1);
    expect(tables[0].sectionHeading).toBe('Q4 Outage Tracker');
    expect(tables[0].headers).toEqual([
      'Incident ID',
      'Severity',
      'Service',
      'Owner Team',
      'Duration Mins',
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
                    {
                      type: 'text',
                      text: 'Watch Order',
                      styles: { bold: true },
                    },
                  ],
                },
                {
                  type: 'tableCell',
                  content: [
                    {
                      type: 'text',
                      text: 'Anime Ep #',
                      styles: { bold: true },
                    },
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
