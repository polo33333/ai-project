'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const rag = require('../src/backend/knowledge/rag');
const map = require('../src/backend/knowledge/rag/document_map');
const { understand, listsLibrary } = require('../src/backend/knowledge/rag/query');
const library = require('../src/backend/knowledge/services/library_service');
const retrieval = require('../src/backend/knowledge/services/retrieval_service');
const governance = require('../src/backend/governance/context');

const env = (t, values) => {
  const before = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  t.after(() => { for (const [key, value] of Object.entries(before)) value === undefined ? delete process.env[key] : process.env[key] = value; });
};

const plan = { id: 'plan', title: 'KnowledgeHub_Master_Plan_v3.docx', revision: 'r2', chunksCount: 30, pageCount: 12,
  outline: ['1. Technology Stack', '2. Quản lý AI Provider', '21. Roadmap'],
  summary: { text: 'Kế hoạch tổng thể cho nền tảng tri thức cá nhân dùng Node.js, Qdrant và nhiều mô hình AI.', revision: 'r2', providerId: 'local' } };
const guide = { id: 'guide', title: 'TPSOFT_HDSD_IPMS_APP__v1.0.docx', revision: 'g1', chunksCount: 3, outline: ['Tải và cài đặt', 'Đăng nhập'],
  summary: { text: 'Bản tóm tắt của phiên bản cũ.', revision: 'g0' } };
const longChunks = Array.from({ length: 30 }, (_, index) => ({ chunkIndex: index, section: `Mục ${Math.floor(index / 3) + 1}`, text: `Nội dung mục ${index} `.repeat(60) }));

test('questions about the library itself are recognised, questions about a subject are not', () => {
  for (const question of ['Thư viện có những tài liệu nào?', 'liệt kê tài liệu', 'Kho tri thức gồm gì', 'Có bao nhiêu tài liệu trong thư viện?',
    'Danh sách tài liệu hiện có', 'cho mình biết thư viện đang có tài liệu gì vậy']) assert.equal(listsLibrary(question), true, question);
  for (const question of ['Tài liệu nào nói về Qdrant', 'Có tài liệu nào về sao lưu không', 'Tóm tắt tài liệu IPMS', 'tài liệu trên có mấy trang',
    'Liệt kê các bước đăng nhập']) assert.equal(listsLibrary(question), false, question);
  assert.equal(understand({ question: 'Thư viện có những tài liệu nào?', documents: [plan] }).library, true);
});

test('a summary counts only for the revision it was written from', () => {
  assert.equal(map.freshSummary(plan).text, plan.summary.text);
  assert.equal(map.freshSummary(guide), null);
  const passage = map.asPassage(guide);
  assert.doesNotMatch(passage.payload.fullText, /phiên bản cũ/);
  assert.match(passage.payload.fullText, /Các mục: Tải và cài đặt; Đăng nhập/);
  assert.equal(passage.payload.chunkIndex, -1);
  const packed = retrieval.packContext([map.asPassage(plan)], 2000);
  assert.match(packed.text, /^\[Tài liệu 1: KnowledgeHub_Master_Plan_v3\.docx · Bản đồ tài liệu · tóm tắt\]/);
  assert.doesNotMatch(packed.text.split('\n')[0], /đoạn/);
});

test('the library question is answered from one map entry per readable document, without a search', async t => {
  t.mock.method(library, 'getDocuments', () => [plan, guide]);
  const search = t.mock.method(retrieval, 'search', async () => { throw new Error('not expected'); });
  const result = await rag.retrieve({ question: 'Thư viện có những tài liệu nào?' });
  assert.equal(result.mode, 'document_map');
  assert.deepEqual(result.results.map(hit => hit.payload.documentId), ['plan', 'guide']);
  assert.deepEqual(result.coverage, [{ documents: 2, listed: 2 }]);
  assert.equal(search.mock.callCount(), 0);
  // Only documents in scope are listed (the tool passes those the model may receive).
  const scoped = await rag.retrieve({ question: 'liệt kê tài liệu', documentIds: ['guide'], scopeMode: 'selected' });
  assert.deepEqual(scoped.results.map(hit => hit.payload.documentId), ['guide']);
});

test('reading a long document whole starts with its map entry; a short one is read in full without it', t => {
  t.mock.method(library, 'getDocuments', () => [plan, { ...guide, summary: null }]);
  t.mock.method(library, 'getChunks', id => id === 'plan' ? longChunks : [{ chunkIndex: 0, section: 'Đăng nhập', text: 'Đăng nhập bằng tài khoản được cấp.' }]);
  const long = rag.overview(['plan'], 3000);
  assert.equal(long.results[0].payload.documentMap, true);
  assert.equal(long.coverage[0].map, 'summary');
  assert.ok(long.coverage[0].read < long.coverage[0].total);
  const short = rag.overview(['guide'], 3000);
  assert.ok(!short.results.some(hit => hit.payload.documentMap));
  assert.equal(short.coverage[0].map, undefined);
  assert.ok(!rag.overview(['plan'], 3000, { withMap: false }).results.some(hit => hit.payload.documentMap));
});

test('the summary model is one the document may be sent to, local first, or the pinned one', t => {
  env(t, { RAG_DOCUMENT_SUMMARY_PROVIDER: '' });
  const providers = [{ id: 'cloud', priority: 1, baseUrl: 'https://api.example.com' }, { id: 'ollama', priority: 5, baseUrl: 'http://127.0.0.1:11434' },
    { id: 'off', enabled: false, baseUrl: 'http://localhost:1' }];
  const allowed = new Set(['cloud', 'ollama']);
  t.mock.method(governance, 'canSend', (document, providerId) => allowed.has(providerId));
  assert.equal(map.summaryProvider(plan, { providers }).id, 'ollama');
  allowed.delete('ollama');
  assert.equal(map.summaryProvider(plan, { providers }).id, 'cloud');
  allowed.clear();
  assert.equal(map.summaryProvider(plan, { providers }), null);
  allowed.add('cloud'); allowed.add('ollama');
  process.env.RAG_DOCUMENT_SUMMARY_PROVIDER = 'cloud';
  assert.equal(map.summaryProvider(plan, { providers }).id, 'cloud');
});

test('a summary is written once per revision by a permitted model, and dropped if the document changed meanwhile', async t => {
  env(t, { RAG_DOCUMENT_SUMMARY_PROVIDER: '' });
  const document = { ...plan, summary: null };
  t.mock.method(library, 'findDocument', id => id === 'plan' ? document : null);
  t.mock.method(library, 'getDocuments', () => [document]);
  t.mock.method(library, 'getChunks', () => longChunks);
  const persist = t.mock.method(library, 'persist', () => {});
  t.mock.method(governance, 'canSend', () => true);
  const providers = [{ id: 'ollama', baseUrl: 'http://127.0.0.1:11434' }];
  const prompts = [];
  const dispatch = async (provider, messages) => { prompts.push(messages); return { content: 'Tóm tắt: Kế hoạch tổng thể   cho nền tảng tri thức.' }; };
  const done = await map.summarize('plan', { dispatch, providers });
  assert.equal(done.status, 'summarized');
  assert.equal(document.summary.text, 'Kế hoạch tổng thể cho nền tảng tri thức.');
  assert.equal(document.summary.revision, 'r2');
  assert.equal(document.summary.local, true);
  assert.equal(persist.mock.callCount(), 1);
  // The document text travels as data inside the per-request tag, never in the system message.
  assert.doesNotMatch(prompts[0][0].content, /Nội dung mục/);
  assert.match(prompts[0][1].content, /<data-[a-f0-9]+[^>]*>[\s\S]*Nội dung mục 0/);
  assert.match(prompts[0][0].content, /chỉ có các đoạn đại diện/, 'a partly read document is said to be partly read');
  assert.equal((await map.summarize('plan', { dispatch, providers })).status, 'current');
  assert.equal(prompts.length, 1);
  // Re-indexed while the model wrote: the old text is not kept.
  document.summary = null;
  const racing = async () => { document.revision = 'r3'; return { content: 'Bản tóm tắt cũ.' }; };
  assert.equal((await map.summarize('plan', { dispatch: racing, providers })).status, 'stale_job');
  assert.equal(document.summary, null);
  assert.equal((await map.summarize('plan', { dispatch, providers, revision: 'r2' })).status, 'stale_job', 'a job for an older revision does nothing');
  t.mock.method(governance, 'canSend', () => false);
  assert.equal((await map.summarize('plan', { dispatch, providers })).status, 'no_permitted_model');
  assert.equal(prompts.length, 1, 'no model is called for a document that may not be sent anywhere');
});

test('a long summary is cut at its last full sentence', () => {
  const text = `${'Câu một nói về kế hoạch. '.repeat(40)}Câu cuối bị dài`;
  const cut = map.fit(text, 300);
  assert.ok(cut.length <= 300);
  assert.match(cut, /kế hoạch\.$/);
  assert.equal(map.fit('Ngắn gọn.', 300), 'Ngắn gọn.');
});

test('indexing queues a summary only when the feature is on and the database keeps the job', t => {
  const storage = require('../src/backend/storage');
  const enqueue = t.mock.method(storage, 'enqueue', () => 'job');
  t.mock.method(storage, 'enabled', () => true);
  env(t, { RAG_DOCUMENT_SUMMARY_ENABLED: 'false' });
  assert.equal(map.queue({ ...plan, summary: null }), false);
  process.env.RAG_DOCUMENT_SUMMARY_ENABLED = 'true';
  assert.equal(map.queue(plan), false, 'a current summary is kept');
  assert.equal(map.queue({ ...plan, summary: null }), true);
  assert.deepEqual(enqueue.mock.calls[0].arguments, ['document.summarize', 'plan', { revision: 'r2' }]);
});
