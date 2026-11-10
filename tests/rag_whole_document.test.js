'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const rag = require('../src/backend/knowledge/rag');
const { understand, wantsWhole } = require('../src/backend/knowledge/rag/query');
const libraryService = require('../src/backend/knowledge/services/library_service');
const retrievalService = require('../src/backend/knowledge/services/retrieval_service');

test('summary, outline and comparison questions ask for the whole document', () => {
  for (const question of ['Tóm tắt tài liệu HDSD_PhanMem', 'tài liệu này gồm những phần nào', 'so sánh hai tài liệu trên', 'nội dung chính là gì'])
    assert.equal(wantsWhole(question), true, question);
  for (const question of ['mã lỗi SP_01 nghĩa là gì', 'bước 2 làm thế nào', 'hạn nộp báo cáo là ngày nào'])
    assert.equal(wantsWhole(question), false, question);
  const understood = understand({ question: 'Tóm tắt tài liệu HDSD_PhanMem.docx', documents: [{ id: 'd1', title: 'HDSD_PhanMem.docx' }] });
  assert.deepEqual([understood.method, understood.whole, understood.documentIds], ['file_name', true, ['d1']]);
});

function withLibrary(chunks, run) {
  const original = { getDocuments: libraryService.getDocuments, getChunks: libraryService.getChunks };
  libraryService.getDocuments = () => [{ id: 'd1', title: 'Quy_trinh_ban_hang.docx', revision: 'r1' }, { id: 'd2', title: 'Khac.docx', revision: 'r1' }];
  libraryService.getChunks = id => id === 'd1' ? chunks : [{ text: 'Nội dung khác không liên quan đến câu hỏi này.', chunkIndex: 0, section: null }];
  return Promise.resolve(run()).finally(() => Object.assign(libraryService, original));
}

test('a named document that fits the budget is read completely, in order', () => withLibrary(
  Array.from({ length: 8 }, (_, index) => ({ text: `Mục ${index + 1}: nội dung của phần ${index + 1} trong quy trình bán hàng.`, chunkIndex: index, section: `Mục ${index + 1}` })),
  async () => {
    const retrieval = await rag.retrieve({ question: 'Tóm tắt tài liệu Quy_trinh_ban_hang', documentIds: ['d1', 'd2'], scopeMode: 'selected', tokenBudget: 3000 });
    assert.equal(retrieval.mode, 'whole_document');
    assert.deepEqual(retrieval.results.map(hit => hit.payload.chunkIndex), [0, 1, 2, 3, 4, 5, 6, 7]);
    assert.deepEqual(retrieval.coverage, [{ documentId: 'd1', title: 'Quy_trinh_ban_hang.docx', read: 8, total: 8 }]);
    assert.equal(rag.summarize(retrieval).coverage[0].read, 8);
  }));

test('a long document contributes every section opening and evenly spaced passages', () => withLibrary(
  Array.from({ length: 40 }, (_, index) => ({ text: 'x'.repeat(1500), chunkIndex: index, section: `Chương ${Math.floor(index / 10) + 1}` })),
  async () => {
    const { results, coverage } = rag.overview(['d1'], 3000);
    const read = results.map(hit => hit.payload.chunkIndex);
    assert.ok(read.length >= 4 && read.length < 40, `read ${read.length}`);
    for (const opening of [0, 10, 20, 30]) assert.ok(read.includes(opening), `section opening ${opening}`);
    assert.deepEqual(read, [...read].sort((a, b) => a - b));
    assert.equal(coverage[0].total, 40);
  }));

test('everything permitted is not a user selection: an unnamed summary question searches normally', () => withLibrary(
  [{ text: 'Quy trình bán hàng gồm tiếp nhận, báo giá và giao hàng.', chunkIndex: 0, section: null, revision: 'r1' }],
  async () => {
    const original = retrievalService.search;
    retrievalService.search = async () => ({ results: [], mode: 'lexical', scope: {} });
    try {
      const retrieval = await rag.retrieve({ question: 'tóm tắt quy định nghỉ phép', documentIds: ['d1', 'd2'], scopeMode: 'selected' });
      assert.equal(retrieval.mode, 'lexical');
      const selected = await rag.retrieve({ question: 'tóm tắt nội dung chính', documentIds: ['d1'], scopeMode: 'selected', userSelected: true });
      assert.equal(selected.mode, 'whole_document');
    } finally { retrievalService.search = original; }
  }));

test('chunk tokens are computed once per revision', () => {
  const item = { id: 'd1:0', text: 'Hạn mức công nợ của khách hàng', payload: { revision: 'r9' } };
  assert.equal(retrievalService.tokens(item), retrievalService.tokens({ ...item }));
  assert.ok(retrievalService.bm25('hạn mức công nợ', [item]).length === 1);
});

test('the outline lists each section once, in order', () => {
  assert.deepEqual(libraryService.outlineOf([{ section: '1. Giới thiệu' }, { section: '1. Giới thiệu' }, { section: null }, { section: '2. Cài đặt' }]), ['1. Giới thiệu', '2. Cài đặt']);
});
