'use strict';

// RAG "not in the library" check. Retrieval always returns its best passages, even
// for a question the documents never address (leave policy, weather, a tool the plan
// does not use). Two signals together mark that case:
//   - score: best vector similarity of the question to any passage in scope is low;
//   - coverage: share of the question's content words found in the returned passages.
// A real question with a modest score still has its words in the passages (high
// coverage); an unrelated one does not. Either signal alone misjudges: on the golden
// set of 21/12/2026 no score threshold separated the two groups.
// Measured with npm run eval:retrieval (section "not-in-library gate").
const { tokenize } = require('../services/retrieval_service');

// Question words, connectors and words that address the library: they appear in
// every question and say nothing about its subject. Accent-free, like tokenize().
const STOP = new Set(`la gi cua va voi cac nhung mot co khong duoc nao the nao bao nhieu may sao ra dau khi nay do ay kia
  ve cho de tu den bang qua vao theo trong tren duoi o tai thi ma hay hoac neu nen vi phai can se da dang van con
  lam gom nhu tai lieu van ban kho tri thuc thu vien tim kiem tra cuu hoi xem doc giup minh toi ban hay vui long
  noi dung thong tin cach nhu`.split(/\s+/).filter(Boolean));

const number = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 && value < 1 ? value : fallback;
};
const limits = () => ({ maxScore: number('RAG_NOT_FOUND_MAX_SCORE', 0.5), minCoverage: number('RAG_NOT_FOUND_MIN_COVERAGE', 0.9) });

const contentWords = question => [...new Set(tokenize(question).filter(token => !STOP.has(token)))];

// results: ranked hits with payload { fullText }; only the first five are read.
function coverage(question, results = []) {
  const words = contentWords(question);
  if (!words.length) return null;
  const found = new Set(results.slice(0, 5).flatMap(hit => tokenize(`${hit.payload?.title || ''} ${hit.payload?.fullText || hit.payload?.text || ''}`)));
  return words.filter(word => found.has(word)).length / words.length;
}

// score: retrieval's topVectorScore (null when the vector search did not run cleanly).
function assess({ question, results = [], score = null }) {
  const { maxScore, minCoverage } = limits();
  const share = coverage(question, results);
  const round = value => value === null ? null : Number(value.toFixed(3));
  const notFound = results.length === 0 || (typeof score === 'number' && share !== null && score < maxScore && share < minCoverage);
  return { score: round(typeof score === 'number' ? score : null), coverage: round(share), notFound, maxScore, minCoverage };
}

module.exports = { assess, coverage, contentWords, STOP };
