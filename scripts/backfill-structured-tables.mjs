import fs from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createClient } from '@supabase/supabase-js';
import { ServerBlockNoteEditor } from '@blocknote/server-util';
import { config as loadEnv } from 'dotenv';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.[a-z]+$/i.test(specifier) &&
      context.parentURL
    ) {
      const candidateUrl = new URL(`${specifier}.ts`, context.parentURL);
      if (fs.existsSync(fileURLToPath(candidateUrl))) {
        return { url: candidateUrl.href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
});

const { extractDocumentTables } = await import('../src/lib/ai/table-parser.ts');
const { chunkDocument } = await import('../src/lib/ai/chunking.ts');

const envStage = (() => {
  const idx = process.argv.indexOf('--env');
  return idx !== -1 ? process.argv[idx + 1] : null;
})();
loadEnv({ path: envStage ? `.env.${envStage}` : '.env.local' });
loadEnv({ path: '.env' });

function parseArgs(args) {
  const opts = {
    libraryId: null,
    apply: false,
    tablesOnly: false,
    help: false,
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--env') i += 1;
    else if (arg === '--library-id') opts.libraryId = args[++i] ?? null;
    else if (arg === '--apply') opts.apply = true;
    else if (arg === '--tables-only') opts.tablesOnly = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }

  return opts;
}

function showHelp() {
  console.log(
    [
      'Backfill document_tables and row-aware document_chunks from existing documents.content_json.',
      '',
      'Usage:',
      '  node --experimental-strip-types scripts/backfill-structured-tables.mjs [options]',
      '',
      'Options:',
      '  --env <stage>        Environment stage (.env.<stage>, default .env.local)',
      '  --library-id <uuid>  Limit backfill to one library',
      '  --tables-only        Only populate document_tables; do not re-chunk document_chunks',
      '  --apply              Write changes to Supabase (default: dry run)',
      '  -h, --help           Show help',
    ].join('\n')
  );
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    showHelp();
    return;
  }

  const supabaseUrl =
    process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SECRET_KEY;
  if (!supabaseUrl || !supabaseKey) {
    throw new Error(
      'SUPABASE_URL / NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SECRET_KEY are required.'
    );
  }

  const client = createClient(supabaseUrl, supabaseKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  let query = client
    .from('documents')
    .select('id, library_id, title, content_json, tags, author_ids')
    .is('deleted_at', null)
    .order('created_at', { ascending: true });

  if (opts.libraryId) {
    query = query.eq('library_id', opts.libraryId);
  }

  const { data: docs, error } = await query;
  if (error) {
    throw error;
  }

  const editor = ServerBlockNoteEditor.create();
  console.log(
    `Found ${(docs ?? []).length} active document(s). Mode: ${opts.apply ? 'APPLY' : 'DRY RUN'}`
  );

  let updatedTablesDocs = 0;
  let totalTables = 0;
  let totalChunks = 0;

  for (const doc of docs ?? []) {
    const markdown = await editor.blocksToMarkdownLossy(doc.content_json ?? []);
    const tables = extractDocumentTables({
      contentJson: doc.content_json,
      markdown,
    });
    const chunks = opts.tablesOnly
      ? []
      : chunkDocument({ title: doc.title, markdown, tables });

    totalTables += tables.length;
    totalChunks += chunks.length;

    console.log(
      `  - ${doc.title} (${doc.id}): tables=${tables.length} (${tables.map((t) => t.rowCount).join(', ') || '0'} rows), chunks=${opts.tablesOnly ? 'skipped' : chunks.length}`
    );

    if (!opts.apply) {
      if (tables.length > 0) updatedTablesDocs += 1;
      continue;
    }

    if (opts.tablesOnly) {
      const { error: delErr } = await client
        .from('document_tables')
        .delete()
        .eq('document_id', doc.id);
      if (delErr) throw delErr;

      if (tables.length > 0) {
        const { error: insErr } = await client.from('document_tables').insert(
          tables.map((t) => ({
            document_id: doc.id,
            table_index: t.tableIndex,
            section_heading: t.sectionHeading,
            headers: t.headers,
            rows: t.rows,
            row_count: t.rowCount,
          }))
        );
        if (insErr) throw insErr;
        updatedTablesDocs += 1;
      }
    } else {
      const { error: rpcErr } = await client.rpc('update_document_with_chunks', {
        p_doc_id: doc.id,
        p_title: doc.title,
        p_content_json: doc.content_json,
        p_tags: doc.tags ?? [],
        p_author_ids: doc.author_ids ?? [],
        p_chunks: chunks.map((c) => ({
          content: c.content,
          chunk_index: c.chunkIndex,
        })),
        p_tables: tables.map((t) => ({
          table_index: t.tableIndex,
          section_heading: t.sectionHeading,
          headers: t.headers,
          rows: t.rows,
          row_count: t.rowCount,
        })),
      });
      if (rpcErr) throw rpcErr;
      if (tables.length > 0) updatedTablesDocs += 1;
    }
  }

  console.log(
    `Summary: docs=${(docs ?? []).length}, docsWithTables=${updatedTablesDocs}, totalTables=${totalTables}, totalChunks=${totalChunks}`
  );
}

main().catch((err) => {
  console.error('Backfill failed:', err);
  process.exitCode = 1;
});
