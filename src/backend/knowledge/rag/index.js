'use strict';

// One document RAG service for every path (v2 document answer, the agent
// loop's search tool, selected documents in core.js):
//   understand question -> retrieve (vector + BM25, RRF) -> rank -> pack -> answer (caller) -> verify.
// See docs/RAG_REVIEW_261026.html; eval: npm run eval:retrieval.
const retrievalService = require('../services/retrieval_service');
const libraryService = require('../services/library_service');
const { understand } = require('./query');
const { verifyClaims } = require('./verify');
const { isValid } = require('../../memory/reference_store');

const WHOLE_MAX_DOCUMENTS = 3;

// Passages spread over whole documents, in reading order, within the token budget. A
// document that fits is read completely; a longer one contributes the opening of every
// section first and then evenly spaced passages, and the caller is told what share was read.
function overview(documentIds, tokenBudget) {
  const { estimateTokens } = require('../../agent/harness/context_budget');
  const titles = new Map(libraryService.getDocuments().map(document => [String(document.id), document.title]));
  const share = Math.floor(tokenBudget / Math.max(1, documentIds.length));
  const results = [], coverage = [];
  for (const documentId of documentIds) {
    let chunks;
    try { chunks = libraryService.getChunks(documentId); } catch (_) { chunks = []; }
    const cost = chunk => estimateTokens(chunk.text) + 40;
    const chosen = new Set();
    let used = 0;
    const take = index => {
      if (chosen.has(index) || used + cost(chunks[index]) > share) return false;
      chosen.add(index); used += cost(chunks[index]); return true;
    };
    if (chunks.reduce((sum, chunk) => sum + cost(chunk), 0) <= share) chunks.forEach((_, index) => take(index));
    else {
      let section;
      chunks.forEach((chunk, index) => { if (index === 0 || (chunk.section || null) !== section) take(index); section = chunk.section || null; });
      // Halving steps fill the gaps evenly instead of reading only the beginning.
      for (let step = Math.ceil(chunks.length / 2); step >= 1 && used < share; step = step === 1 ? 0 : Math.ceil(step / 2))
        for (let index = 0; index < chunks.length; index += step) take(index);
    }
    for (const index of [...chosen].sort((a, b) => a - b)) {
      const chunk = chunks[index];
      results.push({ id: `${documentId}:${chunk.chunkIndex}`, score: 1, retrievalSources: ['whole_document'],
        payload: { ...chunk, documentId, title: titles.get(String(documentId)) || 'Không tên', fullText: chunk.text } });
    }
    coverage.push({ documentId: String(documentId), title: titles.get(String(documentId)) || null, read: chosen.size, total: chunks.length });
  }
  return { results, coverage };
}

// userSelected: documentIds are sources the user picked, not merely everything permitted.
async function retrieve({ question, previous = null, documentIds = [], scopeMode = null, limit = 6, tokenBudget = null, userSelected = false }) {
  const scope = retrievalService.resolveScope(documentIds, scopeMode);
  const allowed = new Set(scope.documentIds);
  const understanding = understand({ question, previous,
    documents: libraryService.getDocuments().filter(document => allowed.has(String(document.id))) });
  // Whole-document questions over a few known documents: the named ones, the previous
  // answer's, or the sources the user selected.
  const target = understanding.documentIds.length ? understanding.documentIds
    : userSelected && scope.mode === 'selected' ? scope.documentIds : [];
  if (understanding.whole && target.length && target.length <= WHOLE_MAX_DOCUMENTS) {
    const read = overview(target, tokenBudget || budgetFor());
    if (read.results.length) return { results: read.results, candidateIds: read.results.map(hit => String(hit.id)), mode: 'whole_document',
      graphActivated: false, scope, understanding, coverage: read.coverage, vectorStatus: 'not_used', rerankFallback: false };
  }
  const retrieval = await retrievalService.search(understanding.searchQuery, understanding.documentIds.length
    ? { limit, documentIds: understanding.documentIds, scopeMode: 'selected' } : { limit, documentIds, scopeMode });
  return { ...retrieval, scope, understanding };
}

// A short passage is read together with its neighbours of the same section, so
// an idea split across chunks reaches the model whole. Table rows stand alone.
function expandNeighbours(results, { shortChars = 400, maxChars = 1200 } = {}) {
  const taken = new Set(results.map(hit => `${hit.payload?.documentId}:${hit.payload?.chunkIndex}`));
  return results.map(hit => {
    const payload = hit.payload || {};
    let text = String(payload.fullText || '');
    if (text.length >= shortChars || payload.rowStart || !Number.isInteger(Number(payload.chunkIndex))) return hit;
    let chunks;
    try { chunks = libraryService.getChunks(payload.documentId); } catch (_) { return hit; }
    const added = [];
    for (const index of [Number(payload.chunkIndex) + 1, Number(payload.chunkIndex) - 1]) {
      const neighbour = chunks.find(chunk => chunk.chunkIndex === index);
      const id = `${payload.documentId}:${index}`;
      if (!neighbour || taken.has(id) || (neighbour.section || null) !== (payload.section || null)
        || (neighbour.page || null) !== (payload.page || null) || text.length + neighbour.text.length > maxChars) continue;
      text = index > payload.chunkIndex ? `${text}\n${neighbour.text}` : `${neighbour.text}\n${text}`;
      taken.add(id);
      added.push(index);
    }
    return added.length ? { ...hit, payload: { ...payload, fullText: text, expandedWith: added } } : hit;
  });
}

// Document tokens for one answer: AI_DOCUMENT_CONTEXT_TOKENS at least, more for a
// model with a large window (up to AI_DOCUMENT_CONTEXT_MAX_TOKENS).
function budgetFor(provider = null) {
  const base = Number(process.env.AI_DOCUMENT_CONTEXT_TOKENS) || 3000;
  if (!provider) return base;
  return require('../../agent/harness/context_budget').referenceTokens(provider, base,
    Math.max(base, Number(process.env.AI_DOCUMENT_CONTEXT_MAX_TOKENS) || 12000));
}
// More room means more passages are worth retrieving.
const limitFor = budget => budget >= 9000 ? 12 : budget >= 6000 ? 9 : 6;

function pack(results, tokenBudget = Number(process.env.AI_DOCUMENT_CONTEXT_TOKENS || 3000)) {
  return retrievalService.packContext(expandNeighbours(results), tokenBudget);
}

// The document state saved after a cited answer, as the previous turn for retrieve().
function previousFromState(state, { accountId = null, now = Date.now() } = {}) {
  if (!state?.sources?.length || !isValid(state, now) || (state.accountId || null) !== (accountId || null)) return null;
  return { question: state.question, documentIds: state.sources.map(source => String(source.documentId)) };
}

// Compact trace of one retrieval for diagnostics and pipeline metrics.
function summarize(retrieval, packed = null) {
  return { mode: retrieval.mode, vectorStatus: retrieval.vectorStatus || null, degraded: /_degraded$/.test(retrieval.mode || ''),
    rerankFallback: Boolean(retrieval.rerankFallback), method: retrieval.understanding?.method || 'original',
    scopedDocuments: retrieval.understanding?.documentIds?.length || 0, found: retrieval.results?.length || 0,
    ...(retrieval.coverage ? { coverage: retrieval.coverage } : {}),
    ...(packed ? { packed: packed.selected.length, droppedByBudget: packed.dropped, contextTokens: packed.usedTokens } : {}) };
}

module.exports = { retrieve, overview, pack, expandNeighbours, previousFromState, summarize, verifyClaims, budgetFor, limitFor };
