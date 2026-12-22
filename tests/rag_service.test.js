'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const rag = require('../src/backend/knowledge/rag');
const { understand, stripCommand } = require('../src/backend/knowledge/rag/query');
const { verifyClaims } = require('../src/backend/knowledge/rag/verify');
const retrieval = require('../src/backend/knowledge/services/retrieval_service');
const library = require('../src/backend/knowledge/services/library_service');
const qdrant = require('../src/backend/services/qdrant_service');
const structured = require('../src/backend/knowledge/services/structured_document');
const scoring = require('../scripts/eval/document_retrieval_scoring');
const { computeMetrics } = require('../src/backend/training/pipeline_metrics');

const documents = [{ id: 'guide', title: 'TPSOFT_HDSD_IPMS_APP__v1.0.docx' }, { id: 'plan', title: 'Phase1_SQLServer_Connector_Plan.docx' }];

test('words addressed to the library are removed from the search query', () => {
  assert.equal(stripCommand('kho tri thức: cách đổi mật khẩu app IPMS'), 'cách đổi mật khẩu app IPMS');
  assert.equal(stripCommand('tìm trong kho tri thức hướng dẫn cài đặt IPMS'), 'hướng dẫn cài đặt IPMS');
  assert.equal(stripCommand('Dựa trên kho tài liệu, SQL Server dùng cổng nào?'), 'SQL Server dùng cổng nào?');
  assert.equal(stripCommand('tài liệu trên có mấy trang'), 'tài liệu trên có mấy trang');
  assert.equal(stripCommand('kho tri thức'), 'kho tri thức');
});

test('a file name scopes retrieval to that document and the rest of the question ranks its passages', () => {
  const named = understand({ question: 'Trong TPSOFT_HDSD_IPMS_APP__v1.0.docx cách đổi mật khẩu?', documents });
  assert.deepEqual(named.documentIds, ['guide']);
  assert.equal(named.method, 'file_name');
  assert.equal(named.searchQuery, 'Trong cách đổi mật khẩu?');
  const only = understand({ question: 'Phase1_SQLServer_Connector_Plan.docx', documents });
  assert.deepEqual(only.documentIds, ['plan']);
  assert.equal(only.searchQuery, 'Phase1 SQLServer Connector Plan');
});

test('a follow-up stays inside the documents of the previous cited answer', () => {
  const previous = { question: 'App IPMS có chức năng nào', documentIds: ['guide'] };
  for (const question of ['còn chức năng rác?', 'phần đường ống thì sao', 'tài liệu trên nói gì về phản ánh']) {
    const result = understand({ question, previous, documents });
    assert.deepEqual(result.documentIds, ['guide'], question);
    assert.equal(result.method, 'followup_scope');
  }
  assert.equal(understand({ question: 'SQL Server dùng cổng nào?', previous, documents }).method, 'original');
  assert.equal(understand({ question: 'còn chức năng rác?', previous: { documentIds: ['deleted'] }, documents }).method, 'original');
  assert.equal(understand({ question: 'còn chức năng rác?', documents }).method, 'original');
});

test('claim check flags cited numbers, codes and links that the cited passage does not contain', () => {
  const evidence = [{ citationIndex: 1, payload: { fullText: 'Mở firewall port 1433. Mã lỗi SP_CREDENTIAL_INVALI\nD. Ngày phát hành 03 - 05 - 202 4' } },
    { citationIndex: 2, payload: { fullText: 'Tổng cộng ~12–17 ngày làm việc' } }];
  const supported = verifyClaims('SQL Server dùng cổng 1433 [1]. Lỗi SP_CREDENTIAL_INVALID [1], phát hành 03/05/2024 [1]. Mất 12-17 ngày [2].', evidence);
  assert.deepEqual(supported.unsupported, []);
  assert.ok(supported.checkedFacts >= 4);
  const wrong = verifyClaims('SQL Server dùng cổng 1434 [1].\n1. Mất 20 ngày [2]', evidence);
  assert.deepEqual(wrong.unsupported.map(item => item.facts), [['1434'], ['20']]);
  assert.deepEqual(verifyClaims('Năm 2025 không được đề cập [1].', evidence, 'Giá điện năm 2025?').unsupported, []);
  assert.deepEqual(verifyClaims('Cổng 9999 nhưng không trích dẫn.', evidence).unsupported, []);
});

test('BM25 keeps single digits so "phase 4" differs from "phase 2"', () => {
  const corpus = ['Phase 2 — Chất lượng tìm kiếm', 'Phase 4 — Mở rộng & Doanh nghiệp'].map((text, index) =>
    ({ id: `p:${index}`, text, payload: { documentId: 'p', chunkIndex: index, fullText: text } }));
  assert.equal(retrieval.bm25('phase 4 gồm gì', corpus, 2)[0].id, 'p:1');
});

test('GraphRAG is off unless enabled', t => {
  const before = process.env.GRAPHRAG_ENABLED;
  t.after(() => { if (before === undefined) delete process.env.GRAPHRAG_ENABLED; else process.env.GRAPHRAG_ENABLED = before; });
  delete process.env.GRAPHRAG_ENABLED;
  assert.equal(retrieval.graphRoute('Mối quan hệ giữa Qdrant và tài liệu là gì?'), false);
  process.env.GRAPHRAG_ENABLED = 'true';
  assert.equal(retrieval.graphRoute('Mối quan hệ giữa Qdrant và tài liệu là gì?'), true);
});

test('heading-only chunks are not informative', () => {
  assert.equal(retrieval.informative({ section: '21. Roadmap (cập nhật)', fullText: '21. Roadmap (cập nhật)\n# 21. Roadmap (cập nhật)' }), false);
  assert.equal(retrieval.informative({ section: 'Rác', fullText: 'Rác\n## Rác\nChức năng cho phép người dùng xem chi tiết Rác.' }), true);
});

test('search reports a vector outage as degraded keyword retrieval', async t => {
  const before = process.env.EMBEDDING_ENABLED;
  process.env.EMBEDDING_ENABLED = 'true';
  t.after(() => { if (before === undefined) delete process.env.EMBEDDING_ENABLED; else process.env.EMBEDDING_ENABLED = before; });
  t.mock.method(library, 'getDocuments', () => [{ id: 'guide', title: 'Guide', revision: 'r1' }]);
  t.mock.method(library, 'getChunks', () => [{ chunkIndex: 0, text: 'Đổi mật khẩu trong mục Cài đặt của ứng dụng' }]);
  t.mock.method(qdrant, 'request', async () => { throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }); });
  const result = await retrieval.search('đổi mật khẩu', { documentIds: ['guide'], scopeMode: 'selected' });
  assert.equal(result.mode, 'lexical_degraded');
  assert.equal(result.vectorStatus, 'degraded');
  assert.equal(result.results.length, 1);
  assert.equal(rag.summarize(result).degraded, true);
});

test('a short passage is packed with its same-section neighbours', t => {
  t.mock.method(library, 'getChunks', () => [
    { chunkIndex: 3, section: '1.2 Database', text: '1.2 Database\nHệ thống dùng 3 hệ lưu trữ:' },
    { chunkIndex: 4, section: '1.2 Database', text: 'PostgreSQL | Metadata\nQdrant | Vector' },
    { chunkIndex: 5, section: '2. AI Provider', text: 'Provider Manager' }]);
  const [hit] = rag.expandNeighbours([{ payload: { documentId: 'kh', chunkIndex: 3, section: '1.2 Database', fullText: '1.2 Database\nHệ thống dùng 3 hệ lưu trữ:' } }]);
  assert.deepEqual(hit.payload.expandedWith, [4]);
  assert.match(hit.payload.fullText, /lưu trữ:\nPostgreSQL \| Metadata/);
  assert.doesNotMatch(hit.payload.fullText, /Provider Manager/);
  const packed = rag.pack([hit], 500);
  assert.match(packed.text, /^\[Tài liệu 1: Không tên · đoạn 4 · 1\.2 Database\]/);
});

test('previous document state is used only while valid and owned by the same account', () => {
  const state = { accountId: 'owner', question: 'App có gì', updatedAt: new Date().toISOString(), sources: [{ documentId: 'guide' }] };
  assert.deepEqual(rag.previousFromState(state, { accountId: 'owner' }), { question: 'App có gì', documentIds: ['guide'] });
  assert.equal(rag.previousFromState(state, { accountId: 'other' }), null);
  assert.equal(rag.previousFromState({ ...state, updatedAt: '2000-01-01T00:00:00Z' }, { accountId: 'owner' }), null);
});

test('heading-only chunks are merged into the chunk that follows', () => {
  const split = (text, max) => { const parts = []; for (let i = 0; i < text.length; i += max) parts.push(text.slice(i, i + max)); return parts; };
  const chunks = structured.chunks([
    { text: '# 3. Chuẩn bị hạ tầng', section: '3. Chuẩn bị hạ tầng' },
    { rows: [['Hạng mục', 'Chi tiết'], ['Mạng', 'Mở firewall port 1433']], section: '3.1 Kết nối kỹ thuật' },
    { text: 'Nội dung đầy đủ của mục bốn về checklist triển khai.', section: '4. Checklist' }], split);
  assert.equal(chunks.length, 2);
  assert.match(chunks[0].text, /^3\. Chuẩn bị hạ tầng\n[^]*3\.1 Kết nối kỹ thuật\nHạng mục/);
  assert.equal(chunks[0].rowStart, 2);
  assert.deepEqual(chunks.map(chunk => chunk.chunkIndex), [0, 1]);
});

test('reindex writes the new generation before removing the old one', async t => {
  const before = process.env.EMBEDDING_ENABLED;
  process.env.EMBEDDING_ENABLED = 'true';
  t.after(() => { if (before === undefined) delete process.env.EMBEDDING_ENABLED; else process.env.EMBEDDING_ENABLED = before; });
  t.mock.method(qdrant, 'ensureDocumentCollection', async () => 'documents');
  t.mock.method(qdrant, 'embedTexts', async texts => texts.map(() => [0.1, 0.2]));
  const calls = [];
  t.mock.method(qdrant, 'request', async (path, method, body) => { calls.push({ path, method, body }); return {}; });
  const result = await qdrant.indexDocumentChunks({ id: 'doc', title: 'Guide' }, [{ text: 'A' }, { text: 'B' }]);
  assert.equal(result.success, true);
  assert.equal(calls[0].method, 'PUT');
  const generation = calls[0].body.points[0].payload.indexGeneration;
  assert.ok(generation);
  assert.match(calls[1].path, /points\/delete/);
  assert.deepEqual(calls[1].body.filter.must_not, [{ key: 'indexGeneration', match: { value: generation } }]);

  calls.length = 0;
  qdrant.request.mock.mockImplementation(async (path, method, body) => {
    calls.push({ path, method, body });
    if (method === 'PUT') throw new Error('disk full');
    return {};
  });
  const failed = await qdrant.indexDocumentChunks({ id: 'doc', title: 'Guide' }, [{ text: 'A' }]);
  assert.equal(failed.success, false);
  assert.deepEqual(calls.at(-1).body.filter.must.at(-1).key, 'indexGeneration');
  assert.ok(!calls.some(call => call.body?.filter?.must_not), 'the old generation stays when the new one failed');
});

test('the knowledge base tool ranks passages of a named document instead of returning the whole file', async t => {
  t.mock.method(library, 'getDocuments', () => documents);
  const retrieve = t.mock.method(rag, 'retrieve', async () => ({ mode: 'hybrid', understanding: { method: 'file_name', documentIds: ['guide'] },
    results: [{ score: 0.03, payload: { documentId: 'guide', chunkIndex: 13, title: documents[0].title, fullText: 'Thay đổi mật khẩu: Cài đặt → Thay đổi mật khẩu' } }] }));
  const toolRegistry = require('../src/backend/assistant/tool_registry');
  const previous = { question: 'q', documentIds: ['guide'] };
  const result = await toolRegistry._searchKnowledgeBase({ query: 'TPSOFT_HDSD_IPMS_APP__v1.0.docx đổi mật khẩu' }, { ragPrevious: previous });
  assert.equal(result.success, true);
  assert.equal(retrieve.mock.calls[0].arguments[0].previous, previous);
  assert.deepEqual(result.result.documents.map(document => [document.documentId, document.chunkIndex]), [['guide', 13]]);
  assert.equal(result.result.retrieval.method, 'file_name');
});

test('v2 document answers search the contract query inside the previous documents and pack within the budget', async t => {
  const memory = require('../src/backend/memory').memoryService;
  t.mock.method(memory, 'getSession', () => ({ documentState: { accountId: 'owner', question: 'App IPMS có gì',
    updatedAt: new Date().toISOString(), sources: [{ documentId: 'guide' }] } }));
  t.mock.method(library, 'getChunks', () => []);
  let toolArgs, toolContext, prompt, system;
  const toolManager = { executeTool: async (name, args, context) => { toolArgs = args; toolContext = context;
    return { success: true, result: { retrieval: { mode: 'hybrid', method: 'followup_scope' }, documents: [
      { documentId: 'guide', chunkIndex: 10, source: 'Guide', text: 'Đường ống: xem chi tiết Đường ống dẫn khí.' }] } }; } };
  const steps = [];
  const toolCalls = [];
  const result = await require('../src/backend/agent/pipeline/conversation_answer').searchDocuments({
    question: 'phần đường ống thì sao', contract: { kind: 'document', documentQuery: 'chức năng đường ống trong app IPMS' },
    conversation: [{ role: 'system', content: 'persona' }], plan: { outputs: { data: false } },
    context: { session: { id: 's', accountId: 'owner' } }, toolManager, toolContext: { allowedToolNames: ['search_knowledge_base'] }, toolCalls,
    dispatch: async (_tools, messages) => { system = messages[0].content; prompt = messages[1].content; return { content: 'Xem chi tiết Đường ống dẫn khí [1].' }; },
    step: (type, data) => steps.push({ type, ...data }) });
  assert.equal(toolArgs.query, 'chức năng đường ống trong app IPMS');
  assert.deepEqual(toolContext.ragPrevious.documentIds, ['guide']);
  assert.match(prompt, /\[Tài liệu 1: Guide · đoạn 11\]\nĐường ống/);
  assert.doesNotMatch(system, /Đường ống/, 'passages are not placed in the system message');
  assert.equal(result.status, 'SUCCESS');
  assert.equal(toolCalls[0].result.documents[0].citationIndex, 1);
  assert.equal(steps.find(step => step.type === 'V2_DOCUMENTS').retrieval.documentQuery, true);
  assert.equal(steps.find(step => step.type === 'RAG_CLAIMS_CHECKED').unsupported, 0);
});

test('a numbered part of a document is not a whole-document question', () => {
  const { wantsWhole } = require('../src/backend/knowledge/rag/query');
  assert.equal(wantsWhole('vậy phase 4 trong tài liệu đó gồm những gì'), false);
  assert.equal(wantsWhole('Mục 3 nói về gì'), false);
  assert.equal(wantsWhole('Chương II gồm những phần nào'), false);
  assert.equal(wantsWhole('Tài liệu này gồm những gì'), true);
  assert.equal(wantsWhole('Tóm tắt kế hoạch KnowledgeHub'), true);
});

test('the evidence check needs a low score and missing question words to call a question not found', () => {
  const { assess } = require('../src/backend/knowledge/rag/evidence');
  const passages = [{ payload: { title: 'KnowledgeHub', fullText: 'Snapshot định kỳ collection Qdrant, lưu ra ổ đĩa riêng.' } }];
  const unrelated = assess({ question: 'Chính sách nghỉ phép năm của công ty', results: passages, score: 0.46 });
  assert.equal(unrelated.notFound, true);
  assert.ok(unrelated.coverage < 0.9);
  const modest = assess({ question: 'Sao lưu Qdrant như thế nào', results: [{ payload: { fullText: 'Sao lưu: snapshot định kỳ collection Qdrant.' } }], score: 0.45 });
  assert.equal(modest.coverage, 1);
  assert.equal(modest.notFound, false, 'a modest score with the question words present is kept');
  assert.equal(assess({ question: 'Chính sách nghỉ phép năm', results: passages, score: 0.7 }).notFound, false, 'a close passage is kept');
  assert.equal(assess({ question: 'Chính sách nghỉ phép năm', results: passages, score: null }).notFound, false, 'no clean vector score, no judgement');
});

test('retrieval drops the passages of a question the library does not address, unless scoped or opted out', async t => {
  t.mock.method(library, 'getDocuments', () => documents);
  const hits = [{ id: 'plan:1', score: 0.03, payload: { documentId: 'plan', chunkIndex: 1, fullText: 'Kết nối SQL Server chỉ đọc, đọc schema.' } }];
  const search = t.mock.method(retrieval, 'search', async () => ({ results: hits, mode: 'hybrid', vectorStatus: 'ok', topVectorScore: 0.41 }));
  const question = 'Giá điện bậc thang năm 2025 là bao nhiêu';
  const gated = await rag.retrieve({ question });
  assert.equal(gated.mode, 'not_found');
  assert.deepEqual(gated.results, []);
  assert.equal(rag.summarize(gated).notFound, true);
  assert.equal((await rag.retrieve({ question, gate: false })).results.length, 1);
  // A file name scopes the search; the passage score does not judge it.
  assert.equal((await rag.retrieve({ question: `${question} trong Phase1_SQLServer_Connector_Plan.docx` })).results.length, 1);
  search.mock.mockImplementation(async () => ({ results: hits, mode: 'lexical_degraded', vectorStatus: 'degraded', topVectorScore: 0.2 }));
  assert.equal((await rag.retrieve({ question })).results.length, 1, 'without clean vectors nothing is dropped');
});

test('a question over several documents shares the slots between them, best passage first', async t => {
  const { spansDocuments } = require('../src/backend/knowledge/rag/query');
  for (const question of ['Hai kế hoạch đề xuất giảm rủi ro thế nào', 'Các tài liệu xử lý dữ liệu nhạy cảm ra sao',
    'So sánh phạm vi của connector', 'Qdrant dùng làm gì trong kế hoạch Phase 1 và trong KnowledgeHub']) assert.equal(spansDocuments(question), true, question);
  for (const question of ['Sao lưu Qdrant như thế nào', 'Đăng nhập và đổi mật khẩu ra sao', 'Tổng effort Phase 1 bao nhiêu ngày'])
    assert.equal(spansDocuments(question), false, question);
  const hit = (documentId, chunkIndex) => ({ id: `${documentId}:${chunkIndex}`, payload: { documentId, chunkIndex, fullText: `${documentId} ${chunkIndex}` } });
  const ranked = [hit('a', 1), hit('a', 2), hit('a', 3), hit('a', 4), hit('b', 1), hit('a', 5), hit('c', 1), hit('d', 1), hit('b', 2)];
  assert.deepEqual(rag.spread(ranked, 4).map(item => item.id), ['a:1', 'b:1', 'c:1', 'a:2']);
  assert.deepEqual(rag.spread(ranked.filter(item => item.payload.documentId === 'a'), 3).map(item => item.id), ['a:1', 'a:2', 'a:3'], 'one document: plain ranking');
  // d's best passage ranks 8th, beyond 2×limit for limit 3: not given a slot.
  assert.ok(!rag.spread(ranked, 3).some(item => item.payload.documentId === 'd'));
  t.mock.method(library, 'getDocuments', () => documents);
  const search = t.mock.method(retrieval, 'search', async (query, options) => ({ results: ranked.slice(0, options.limit), mode: 'hybrid', vectorStatus: 'ok', topVectorScore: 0.8 }));
  const result = await rag.retrieve({ question: 'Hai kế hoạch nói gì về a b c', limit: 4 });
  assert.equal(search.mock.calls[0].arguments[1].limit, 18);
  assert.deepEqual(result.results.map(item => item.id), ['a:1', 'b:1', 'c:1', 'a:2']);
  assert.equal(rag.summarize(result).spread, true);
  await rag.retrieve({ question: 'Sao lưu a như thế nào', limit: 4 });
  assert.equal(search.mock.calls[1].arguments[1].limit, 4, 'a single-document question searches as before');
});

test('golden-set scoring matches evidence without accents, spacing or punctuation', () => {
  const item = { id: 'c', category: 'direct', query: 'q', expect: { documentId: 'pdf', evidence: ['Tài liệu tích hợp'] } };
  assert.equal(scoring.isRelevant(item.expect, { documentId: 'pdf', fullText: 'Tài li ệ u tích h ợ p VNPT' }), true);
  assert.equal(scoring.isRelevant(item.expect, { documentId: 'other', fullText: 'Tài liệu tích hợp' }), false);
  const rows = [scoring.scoreCase(item, [{ payload: { documentId: 'pdf', fullText: 'khác' } }, { payload: { documentId: 'pdf', fullText: 'Tài liệu tích hợp' } }]),
    scoring.scoreCase({ id: 'n', category: 'no_answer', query: 'x', expect: null }, [])];
  const summary = scoring.summarize(rows);
  assert.equal(summary.overall.cases, 1);
  assert.equal(summary.overall.recallAt1, 0);
  assert.equal(summary.overall.recallAt5, 1);
  assert.equal(summary.overall.mrrAt10, 0.5);
  assert.throws(() => scoring.validateFixture({ cases: [{ id: 'a', query: 'q', expect: { documentId: 'replace-with-id' } }] }), /PLACEHOLDER/);
});

test('golden-set scoring: a multi-part case counts only when every part is retrieved', () => {
  const item = { id: 'x', category: 'cross_document', query: 'q',
    expectAll: [{ documentId: 'a', evidence: ['alpha'] }, { documentId: 'b', evidence: ['beta'] }] };
  const hit = (documentId, fullText) => ({ payload: { documentId, fullText } });
  const both = scoring.scoreCase(item, [hit('a', 'alpha'), hit('c', 'x'), hit('b', 'beta')]);
  assert.equal(both.rank, 3);
  assert.equal(both.partsAt5, 2);
  assert.equal(both.documentHitAt1, true);
  const half = scoring.scoreCase(item, [hit('b', 'beta'), hit('a', 'other')]);
  assert.equal(half.rank, null);
  assert.equal(half.partsAt5, 1);
  const summary = scoring.summarize([both, half]);
  assert.equal(summary.overall.recallAt3, 0.5);
  assert.equal(summary.overall.partsAt5, 0.75);
  assert.deepEqual(summary.misses, ['x']);
  assert.throws(() => scoring.validateFixture({ cases: [{ id: 'y', query: 'q', expectAll: [{ documentId: 'a' }] }] }), /CASE_INVALID/);
  assert.throws(() => scoring.validateFixture({ cases: [{ id: 'y', query: 'q', expectAll: [{ documentId: 'a' }, {}] }] }), /CASE_INVALID/);
});

test('golden-set scoring: the not-in-library gate is measured on best vector scores', () => {
  const row = (id, category, topScore, answerable = true) => ({ ...scoring.scoreCase({ id, category, query: 'q',
    expect: answerable ? { documentId: 'a' } : null }, [], { topScore }) });
  const rows = [row('n1', 'no_answer', 0.40, false), row('n2', 'no_answer', 0.58, false),
    row('d1', 'direct', 0.72), row('d2', 'direct', 0.55), row('f1', 'filename', 0.20), row('u1', 'followup', 0.30)];
  const gate = scoring.rejection(rows, [0.5, 0.6]);
  assert.equal(gate.noAnswerCases, 2);
  assert.equal(gate.answerableCases, 2, 'file-name and follow-up questions are scoped, not gated');
  assert.equal(gate.noAnswerMaxScore, 0.58);
  assert.equal(gate.answerableMinScore, 0.55);
  assert.deepEqual(gate.thresholds, [{ threshold: 0.5, rejected: 0.5, falseRejected: 0 }, { threshold: 0.6, rejected: 1, falseRejected: 0.5 }]);
  assert.equal(scoring.rejection(rows.filter(item => item.category !== 'no_answer')), null);
});

test('pipeline metrics count document turns, citation repairs and degraded retrieval', () => {
  const record = (id, payload, status = 'SUCCESS') => ({ id, timestamp: '2026-10-26T08:00:00Z', status, latencyMs: 4000, requestPayload: payload });
  const metrics = computeMetrics([
    record('a', { contextSelection: { mode: 'knowledge', rag: { mode: 'hybrid', method: 'original', found: 3 } },
      citationValidation: { unsupportedClaims: [{ facts: ['1434'] }] } }),
    record('b', { diagnostics: { pipeline: 'v2', v2Contract: { kind: 'document' }, steps: [
      { type: 'MODEL_USAGE', stage: 'v2_document_repair' },
      { type: 'V2_DOCUMENTS', found: 0, retrieval: { mode: 'lexical_degraded', degraded: true, method: 'followup_scope' } }] } }, 'PARTIAL'),
    record('c', { contextSelection: { mode: 'general' }, toolCalls: [{ name: 'search_knowledge_base' }] })]);
  assert.equal(metrics.rag.total, 2);
  assert.equal(metrics.rag.partialRate, 0.5);
  assert.equal(metrics.rag.citationRepairRate, 0.5);
  assert.equal(metrics.rag.emptyRetrievalRate, 0.5);
  assert.equal(metrics.rag.degradedRate, 0.5);
  assert.equal(metrics.rag.unsupportedClaimRate, 1);
  assert.deepEqual(metrics.rag.methods.map(item => item.name).sort(), ['followup_scope', 'original']);
});

test('grouped citation markers count as one marker per source', () => {
  const citations = require('../src/backend/knowledge/services/citation_service');
  assert.equal(citations.splitGroupedMarkers('Dùng Qdrant [1, 3, 4]. Xem thêm [2;5] và [6].'), 'Dùng Qdrant [1][3][4]. Xem thêm [2][5] và [6].');
  assert.deepEqual(citations.findMarkers('Dùng Qdrant [1, 3].'), [1, 3]);
  assert.equal(citations.splitGroupedMarkers('Mảng [1, 2](https://x)'), 'Mảng [1, 2](https://x)');
});

test('a v2 document answer with grouped markers is accepted without a repair call', async () => {
  const stages = [];
  const result = await require('../src/backend/agent/pipeline/conversation_answer').documents({
    conversation: [{ role: 'user', content: 'q' }], plan: { outputs: { data: false } },
    context: { knowledgeGrounding: { required: true }, citationEvidence: [{ citationIndex: 1 }, { citationIndex: 3 }] },
    dispatch: async (_tools, _messages, stage) => { stages.push(stage); return { content: 'KnowledgeHub dùng Qdrant [1, 3].' }; } });
  assert.equal(result.status, 'SUCCESS');
  assert.equal(result.reply, 'KnowledgeHub dùng Qdrant [1][3].');
  assert.deepEqual(stages, ['v2_document']);
});
