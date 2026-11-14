'use strict';

// Scans the documents already in the library for passages that read like instructions
// to an AI and for hidden characters. Reads the stored passages only: no model call,
// nothing is changed. Usage: node scripts/scan_library_injection.js [--json]
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');

const envPath = path.join(root, '.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (match && !process.env[match[1]]) process.env[match[1]] = match[2].replace(/^["']|["']$/g, '');
  }
}

const storage = require(path.join(root, 'src/backend/storage'));
storage.loadEnvironment();

async function main() {
  const guard = require(path.join(root, 'src/backend/assistant/security_guard'));
  const library = require(path.join(root, 'src/backend/knowledge/services/library_service'));
  const rows = [];
  for (const document of library.documents || []) {
    let chunks = [];
    try { chunks = library.getChunks(document.id) || []; }
    catch (error) { rows.push({ id: document.id, title: document.title, error: error.message }); continue; }
    const scan = guard.scanContent(chunks);
    rows.push({ id: document.id, title: document.title, chunks: scan.scannedChunks, flaggedChunks: scan.flaggedChunks,
      signals: scan.signals, hiddenCharacters: scan.hiddenCharacters, samples: scan.samples });
  }
  const totalChunks = rows.reduce((sum, row) => sum + (row.chunks || 0), 0);
  const flaggedChunks = rows.reduce((sum, row) => sum + (row.flaggedChunks || 0), 0);
  const summary = { documents: rows.length, flaggedDocuments: rows.filter(row => row.flaggedChunks).length, chunks: totalChunks, flaggedChunks,
    flaggedChunkRate: totalChunks ? Number((flaggedChunks / totalChunks).toFixed(4)) : 0, unreadable: rows.filter(row => row.error).length };

  if (process.argv.includes('--json')) { console.log(JSON.stringify({ summary, documents: rows }, null, 2)); return; }
  console.log(`Tài liệu: ${summary.documents} · có đoạn bị gắn cờ: ${summary.flaggedDocuments} · không đọc được: ${summary.unreadable}`);
  console.log(`Đoạn: ${summary.chunks} · bị gắn cờ: ${summary.flaggedChunks} (${(summary.flaggedChunkRate * 100).toFixed(2)}%)`);
  for (const row of rows.filter(item => item.flaggedChunks || item.hiddenCharacters))
    console.log(`- ${row.title || row.id}: ${row.flaggedChunks} đoạn [${row.signals.join(', ')}], ký tự ẩn: ${row.hiddenCharacters}, đoạn số: ${row.samples.map(item => item.chunkIndex).join(', ')}`);
}

(async () => {
  await storage.bootstrapStorage();
  try { await storage.run(main); } finally { await storage.close(); }
})().catch(error => { console.error(error.message); process.exitCode = 1; });
