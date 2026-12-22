'use strict';

// Scores document retrieval against tests/fixtures/retrieval_golden.json.
// A returned chunk is relevant when it belongs to the expected document and
// contains one evidence phrase. Phrases are compared without accents, spaces
// or punctuation so re-chunking and broken PDF spacing do not move answers.
//
// Case shapes:
//   expect: { documentId, evidence? }          one passage answers it
//   expectAll: [{ documentId, evidence? }, …]  the answer needs every part (several
//                                              documents, or several passages of one);
//                                              rank = position where the last part appears
//   expect: null (and no expectAll)            not in the library (no_answer)
const normalize = require('../../src/backend/utils/lexical_normalize');

const key = value => normalize(value).replace(/[^a-z0-9]/g, '');
const CUTOFFS = [1, 3, 5];

const parts = item => item.expectAll || (item.expect ? [item.expect] : []);

function validateFixture(fixture) {
  const cases = fixture?.cases;
  if (!Array.isArray(cases) || !cases.length) throw new Error('RETRIEVAL_GOLDEN_FIXTURE_EMPTY');
  const ids = new Set();
  for (const item of cases) {
    if (!item.id || !item.query || ids.has(item.id)) throw new Error(`RETRIEVAL_GOLDEN_CASE_INVALID: ${item.id || item.query}`);
    ids.add(item.id);
    if (item.expectAll !== undefined && (!Array.isArray(item.expectAll) || item.expectAll.length < 2 || item.expect))
      throw new Error(`RETRIEVAL_GOLDEN_CASE_INVALID: ${item.id}`);
    for (const part of parts(item)) {
      if (!part?.documentId) throw new Error(`RETRIEVAL_GOLDEN_CASE_INVALID: ${item.id}`);
      if (/replace-with|placeholder/i.test(String(part.documentId))) throw new Error('RETRIEVAL_GOLDEN_FIXTURE_PLACEHOLDER');
    }
  }
  return cases;
}

// The library changes under the golden set: a re-uploaded file gets a new id and a
// removed file cannot be found. Fixture ids are matched to the library by id, else by
// the file name in fixture.documents (when exactly one library document has it);
// cases that need a document no longer in the library are left out and listed.
function resolveDocuments(fixture, cases, documents = []) {
  const ids = new Set(documents.map(document => String(document.id)));
  const map = new Map(), remapped = [], missing = [];
  for (const [id, title] of Object.entries(fixture.documents || {})) {
    if (ids.has(id)) { map.set(id, id); continue; }
    const same = documents.filter(document => document.title === title);
    if (same.length === 1) { map.set(id, String(same[0].id)); remapped.push({ from: id, to: String(same[0].id), title }); }
    else missing.push({ id, title });
  }
  const resolve = part => ({ ...part, documentId: map.get(String(part.documentId)) || (ids.has(String(part.documentId)) ? String(part.documentId) : null) });
  const kept = [], skipped = [];
  for (const item of cases) {
    const resolved = { ...item, ...(item.expect ? { expect: resolve(item.expect) } : {}), ...(item.expectAll ? { expectAll: item.expectAll.map(resolve) } : {}) };
    const previous = item.previous?.documentIds?.map(id => map.get(String(id)) || String(id));
    if (previous) resolved.previous = { ...item.previous, documentIds: previous };
    if (parts(resolved).some(part => !part.documentId)) skipped.push(item.id);
    else kept.push(resolved);
  }
  return { cases: kept, remapped, missing, skipped };
}

function isRelevant(expect, payload = {}) {
  if (!expect || String(payload.documentId) !== String(expect.documentId)) return false;
  if (!expect.evidence?.length) return true;
  const text = key(payload.fullText || payload.text || '');
  return expect.evidence.some(phrase => text.includes(key(phrase)));
}

// results: ranked hits with payload { documentId, fullText }.
// topScore: best vector similarity over the whole library for the question (or null).
function scoreCase(item, results = [], { topScore = null } = {}) {
  const expected = parts(item);
  const ranks = expected.map(part => results.findIndex(hit => isRelevant(part, hit.payload)) + 1);
  const rank = expected.length && ranks.every(Boolean) ? Math.max(...ranks) : 0;
  const documents = new Set(expected.map(part => String(part.documentId)));
  return { id: item.id, category: item.category, rank: rank || null,
    ...(expected.length > 1 ? { parts: expected.length, partsAt5: ranks.filter(value => value && value <= 5).length } : {}),
    topDocumentId: results[0]?.payload?.documentId || null,
    documentHitAt1: expected.length ? documents.has(String(results[0]?.payload?.documentId)) : null,
    ...(topScore !== null ? { topScore } : {}),
    returned: results.slice(0, 5).map(hit => `${hit.payload?.documentId}:${hit.payload?.chunkIndex}`) };
}

function aggregate(rows) {
  const answerable = rows.filter(row => row.documentHitAt1 !== null);
  const share = predicate => answerable.length ? answerable.filter(predicate).length / answerable.length : null;
  const multi = answerable.filter(row => row.parts);
  return { cases: answerable.length,
    ...Object.fromEntries(CUTOFFS.map(k => [`recallAt${k}`, share(row => row.rank && row.rank <= k)])),
    mrrAt10: answerable.length ? answerable.reduce((sum, row) => sum + (row.rank && row.rank <= 10 ? 1 / row.rank : 0), 0) / answerable.length : null,
    documentHitAt1: share(row => row.documentHitAt1),
    // Multi-part cases: average share of the needed passages found in the top 5.
    ...(multi.length ? { partsAt5: multi.reduce((sum, row) => sum + row.partsAt5 / row.parts, 0) / multi.length } : {}) };
}

// Categories answered through the question's scope (file name, previous answer),
// not through the passage score, so a score gate must not apply to them.
const SCOPED = new Set(['filename', 'followup']);

// Could a score gate tell "not in the library" from a real question? For each
// threshold: share of no_answer cases rejected (best score below it) and share of
// answerable, unscoped cases wrongly rejected. Rows need topScore.
function rejection(rows, thresholds = [0.45, 0.5, 0.55, 0.6, 0.65, 0.7]) {
  const scored = rows.filter(row => typeof row.topScore === 'number');
  const none = scored.filter(row => row.documentHitAt1 === null);
  const answerable = scored.filter(row => row.documentHitAt1 !== null && !SCOPED.has(row.category));
  if (!none.length || !answerable.length) return null;
  const round = value => Number(value.toFixed(3));
  const lowest = [...answerable].sort((a, b) => a.topScore - b.topScore).slice(0, 3);
  return { noAnswerCases: none.length, answerableCases: answerable.length,
    noAnswerMaxScore: round(Math.max(...none.map(row => row.topScore))),
    answerableMinScore: round(lowest[0].topScore),
    lowestAnswerable: lowest.map(row => ({ id: row.id, topScore: round(row.topScore) })),
    thresholds: thresholds.map(threshold => ({ threshold,
      rejected: none.filter(row => row.topScore < threshold).length / none.length,
      falseRejected: answerable.filter(row => row.topScore < threshold).length / answerable.length })) };
}

function summarize(rows) {
  const categories = [...new Set(rows.map(row => row.category))];
  return { overall: aggregate(rows),
    byCategory: Object.fromEntries(categories.map(category => [category, aggregate(rows.filter(row => row.category === category))])),
    misses: rows.filter(row => row.documentHitAt1 !== null && !(row.rank && row.rank <= 5)).map(row => row.id) };
}

module.exports = { key, isRelevant, scoreCase, summarize, rejection, resolveDocuments, validateFixture };
