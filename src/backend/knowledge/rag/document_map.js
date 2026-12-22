'use strict';

// Document map: one entry per document, so questions about a whole document or about
// the library get an answer that covers all of it, not only the passages that fit.
//   outline  section headings, deterministic, kept by library_service at indexing;
//   summary  a few sentences written once per document revision by a model the
//            document's AI-sharing policy allows it to be sent to.
// Unlike GraphRAG community summaries, an entry never mixes documents: it is shown only
// where its own document may be read and sent, so per-document permissions still hold.
// The summary is off unless RAG_DOCUMENT_SUMMARY_ENABLED=true (one model call per
// document revision); `npm run library:summarize -- --dry-run` lists what would be sent where.
const libraryService = require('../services/library_service');

const enabled = () => process.env.RAG_DOCUMENT_SUMMARY_ENABLED === 'true';
const LOCAL = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::|\/|$)/i;
const isLocal = provider => LOCAL.test(provider?.baseUrl || '');
const SUMMARY_CHARS = 1200;

// A summary belongs to the revision it was written from; a re-indexed document has none.
function freshSummary(document) {
  const summary = document?.summary;
  return summary?.text && summary.revision && summary.revision === document.revision ? summary : null;
}

function entry(document) {
  const summary = freshSummary(document);
  return { documentId: String(document.id), title: document.title || 'Không tên', outline: Array.isArray(document.outline) ? document.outline : [],
    summary: summary ? summary.text : null, pageCount: document.pageCount || null, chunksCount: document.chunksCount || null };
}

// The entry as a passage: title, what it covers and its sections. Packed and cited like a
// passage; the marker says it is a summary, not the document's own words.
function asPassage(document) {
  const item = entry(document);
  const lines = [`Tài liệu: ${item.title}`];
  if (item.summary) lines.push(`Tóm tắt toàn bộ tài liệu (AI viết khi nạp tài liệu): ${item.summary}`);
  else if (document.description) lines.push(`Mô tả: ${String(document.description).trim()}`);
  if (item.outline.length) lines.push(`Các mục: ${item.outline.join('; ')}`);
  if (item.pageCount) lines.push(`Số trang: ${item.pageCount}`);
  return { id: `${item.documentId}:map`, score: 1, retrievalSources: ['document_map'],
    payload: { documentId: item.documentId, chunkIndex: -1, chunkId: `${item.documentId}:map:${document.revision || ''}`, revision: document.revision || null,
      title: item.title, section: item.summary ? 'Bản đồ tài liệu · tóm tắt' : 'Bản đồ tài liệu', fullText: lines.join('\n'), documentMap: true } };
}

// The model that writes the summary: RAG_DOCUMENT_SUMMARY_PROVIDER when set, otherwise
// the enabled models by priority, local first. Only one the document may be sent to.
function summaryProvider(document, { providers = null } = {}) {
  const governance = require('../../governance/context');
  const manager = require('../../services/ai_provider_manager');
  const pinned = String(process.env.RAG_DOCUMENT_SUMMARY_PROVIDER || '').trim();
  const usable = (providers || manager.getProvidersForExecution())
    .filter(provider => provider && provider.enabled !== false && provider.isEnabled !== false && provider.apiFormat !== 'ollama-decision')
    .filter(provider => !pinned || provider.id === pinned)
    .sort((a, b) => Number(isLocal(b)) - Number(isLocal(a)) || (Number(a.priority) || 99) - (Number(b.priority) || 99));
  return usable.find(provider => governance.canSend(document, provider.id, isLocal(provider))) || null;
}

const clean = text => require('../../agent/harness/visible_answer').visibleAnswer(String(text || ''))
  .replace(/^\s*(?:#+\s*)?(?:tóm tắt|summary)\s*[:：]\s*/i, '').replace(/\s+/g, ' ').trim();
// A long answer is cut at its last full sentence within the limit, never mid-sentence.
function fit(text, limit = SUMMARY_CHARS) {
  if (text.length <= limit) return text;
  const head = text.slice(0, limit);
  const end = Math.max(...['. ', '! ', '? ', '… '].map(mark => head.lastIndexOf(mark)));
  return (end > limit / 2 ? head.slice(0, end + 1) : head).trim();
}

// One model call per document revision. Returns { status, ... }; never throws for a
// document that may not be summarized (that is a status, not an error).
async function summarize(documentId, { dispatch = null, providers = null, signal = null, revision = null } = {}) {
  const document = libraryService.findDocument(documentId);
  if (!document) return { status: 'missing' };
  if (revision && document.revision !== revision) return { status: 'stale_job' };
  if (freshSummary(document)) return { status: 'current' };
  if (!document.revision || !document.chunksCount) return { status: 'not_indexed' };
  const provider = summaryProvider(document, { providers });
  if (!provider) return { status: 'no_permitted_model' };
  const written = document.revision;
  const rag = require('./index');
  const budget = Math.max(1500, Number(process.env.RAG_DOCUMENT_SUMMARY_TOKENS) || 8000);
  const read = rag.overview([String(document.id)], budget);
  if (!read.results.length) return { status: 'not_indexed' };
  const outside = require('../../agent/harness/untrusted_content');
  const envelope = outside.createEnvelope();
  const coverage = read.coverage[0] || { read: read.results.length, total: read.results.length };
  const partial = coverage.read < coverage.total;
  const messages = [
    { role: 'system', content: `Bạn viết bản tóm tắt một tài liệu nội bộ cho hệ thống hỏi đáp tài liệu. ${outside.RULE}\n`
      + 'Viết 4–8 câu tiếng Việt, văn xuôi, không tiêu đề, không gạch đầu dòng: tài liệu nói về gì, dành cho ai hoặc dùng vào việc gì, các phần chính, '
      + 'và các mốc, con số hoặc tên riêng quan trọng nếu có. Chỉ dùng nội dung trong tài liệu, không suy đoán, không thêm nhận xét.'
      + (partial ? ' Tài liệu dài nên chỉ có các đoạn đại diện theo thứ tự đọc; tóm tắt những gì các đoạn này cho thấy.' : '') },
    { role: 'user', content: envelope.withQuestion(envelope.wrap('document', read.results.map(hit => hit.payload.fullText).join('\n\n')),
      `Tóm tắt tài liệu “${document.title}”.`) }];
  const call = dispatch || ((model, list, abort) => require('../../llm').dispatch('document_summary',
    { ...model, outputReserve: 600, numPredict: 600, maxTokens: 600, temperature: 0.1, think: false, responseFormat: null }, list, [], abort, { purpose: 'document_summary' }));
  const response = await call(provider, messages, signal || AbortSignal.timeout(120000));
  const text = response?.tool_calls?.length ? '' : fit(clean(response?.content));
  if (!text) return { status: 'empty_answer', providerId: provider.id };
  // The document may have been re-indexed while the model wrote: keep the summary only for its revision.
  const current = libraryService.findDocument(documentId);
  if (!current || current.revision !== written) return { status: 'stale_job' };
  current.summary = { text, revision: written, providerId: provider.id, local: isLocal(provider),
    read: coverage.read, total: coverage.total, createdAt: new Date().toISOString() };
  libraryService.persist();
  return { status: 'summarized', providerId: provider.id, local: isLocal(provider), read: coverage.read, total: coverage.total };
}

// After indexing: a database job, so a restart does not lose it. Without the database
// (JSON storage), summaries are written by npm run library:summarize.
function queue(document) {
  if (!enabled() || !document?.revision || freshSummary(document)) return false;
  const storage = require('../../storage');
  if (!storage.enabled()) return false;
  storage.enqueue('document.summarize', document.id, { revision: document.revision });
  return true;
}

module.exports = { enabled, entry, asPassage, freshSummary, summaryProvider, summarize, queue, isLocal, fit };
