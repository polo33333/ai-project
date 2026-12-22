'use strict';
// Document map summaries (src/backend/knowledge/rag/document_map.js) for documents
// already in the library: one model call per document whose summary is missing or
// belongs to an older revision. The model is the first one the document's AI-sharing
// policy allows (local first, or RAG_DOCUMENT_SUMMARY_PROVIDER).
//   node scripts/summarize_library.js --dry-run        what would be sent to which model; no call
//   node scripts/summarize_library.js [--document <id>] [--force]
// Runs only with RAG_DOCUMENT_SUMMARY_ENABLED=true unless --dry-run.
const fs = require('fs');
const path = require('path');

const envPath = path.join(__dirname, '..', '.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (match && !process.env[match[1]]) process.env[match[1]] = match[2].replace(/^["']|["']$/g, '');
  }
}

const storage = require('../src/backend/storage');
storage.loadEnvironment();
const args = process.argv.slice(2);
const option = name => { const index = args.indexOf(`--${name}`); return index >= 0 ? args[index + 1] : null; };
const dryRun = args.includes('--dry-run'), force = args.includes('--force');

async function main() {
  const library = require('../src/backend/knowledge/services/library_service');
  const map = require('../src/backend/knowledge/rag/document_map');
  if (!dryRun && !map.enabled()) throw new Error('RAG_DOCUMENT_SUMMARY_ENABLED is not true (use --dry-run to preview)');
  const only = option('document');
  const documents = library.getDocuments().filter(document => !only || String(document.id) === only);
  if (!documents.length) throw new Error(only ? `DOCUMENT_NOT_FOUND: ${only}` : 'LIBRARY_EMPTY');
  for (const listed of documents) {
    const document = library.findDocument(listed.id);
    const label = `${document.title} (${document.id})`;
    if (map.freshSummary(document) && !force) { process.stdout.write(`current   ${label}\n`); continue; }
    const provider = map.summaryProvider(document);
    if (dryRun) {
      process.stdout.write(provider ? `would use ${provider.name || provider.id} [${map.isLocal(provider) ? 'local' : 'cloud'}]  ${label}\n` : `no model  ${label}: its AI-sharing policy allows none of the enabled models\n`);
      continue;
    }
    if (force) delete document.summary;
    const result = await map.summarize(document.id);
    process.stdout.write(`${result.status.padEnd(9)} ${label}${result.providerId ? ` via ${result.providerId}` : ''}${result.total ? ` (read ${result.read}/${result.total} passages)` : ''}\n`);
  }
}

(async () => {
  await storage.bootstrapStorage();
  try { await storage.run(main); } finally { await storage.close(); }
})().catch(error => { console.error(error.code || error.message); process.exitCode = 1; });
