'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

test('the row limit is placed after DISTINCT and only the outer SELECT counts as limited', () => {
  const guard = require('../src/backend/assistant/security_guard');
  const clean = sql => guard.validateSqlQuery(sql).cleanedSql;
  assert.equal(clean('SELECT DISTINCT a FROM t'), 'SELECT DISTINCT TOP 100 a FROM t');
  assert.equal(clean('SELECT DISTINCT TOP 10 a FROM t'), 'SELECT DISTINCT TOP 10 a FROM t');
  assert.equal(clean('SELECT a FROM (SELECT TOP 3 b FROM u) x'), 'SELECT TOP 100 a FROM (SELECT TOP 3 b FROM u) x');
  assert.equal(clean('WITH c AS (SELECT TOP 5 a FROM t) SELECT DISTINCT a FROM c'), 'WITH c AS (SELECT TOP 5 a FROM t) SELECT DISTINCT TOP 100 a FROM c');
  assert.equal(clean('WITH c AS (SELECT a FROM t) SELECT TOP 7 a FROM c'), 'WITH c AS (SELECT a FROM t) SELECT TOP 7 a FROM c');
  assert.equal(clean('SELECT TOP (20) a FROM t'), 'SELECT TOP (20) a FROM t');
});

test('a conversation without a catalog still sees the previous turns', async () => {
  const { answerWithoutCatalog, conversationHistory } = require('../src/backend/agent/pipeline/contract_pipeline');
  const context = { resolutionContext: { turns: [{ question: 'Giải thích công nợ là gì', status: 'SUCCESS', reply: 'Công nợ là khoản phải thu hoặc phải trả.' }],
    recent: [{ role: 'user', content: 'cũ' }] } };
  const history = conversationHistory(context);
  assert.equal(history.previousTurns[0].answer, 'Công nợ là khoản phải thu hoặc phải trả.');
  assert.deepEqual(history.recent, []);
  assert.equal(conversationHistory({ resolutionContext: { recent: [{ role: 'user', content: 'xin chào' }] } }).recent.length, 1);

  let sent;
  const dispatch = async (tools, messages) => { sent = messages; return { content: '<final_answer>Ngắn gọn: là khoản phải thu, phải trả.</final_answer>' }; };
  const trace = { steps: [] };
  const result = await answerWithoutCatalog({ question: 'nói ngắn hơn đi', conversation: [{ role: 'system', content: '' }], dispatch,
    plan: { outputs: {} }, context, toolContext: { allowedToolNames: [] }, toolManager: null, toolCalls: [], trace, gate: 'general', signal: null });
  assert.match(result.reply, /Ngắn gọn/);
  assert.ok(sent.some(message => message.role === 'system' && message.content.includes('Giải thích công nợ là gì')), 'previous turn is in the prompt');
});

test('reference material gets a share of the model window, never less than the base', () => {
  const { referenceTokens, limits } = require('../src/backend/agent/harness/context_budget');
  const local = { apiFormat: 'ollama', numCtx: 8192 };
  assert.equal(referenceTokens(local, 3000, 12000), 3000);
  assert.equal(referenceTokens({ apiFormat: 'gemini', contextWindow: 200000 }, 3000, 12000), 12000);
  assert.equal(referenceTokens({ apiFormat: 'gemini', contextWindow: 32000, outputReserve: 2000 }, 3000, 12000), 7500);
  assert.equal(limits({ apiFormat: 'ollama' }).local, true);
});

test('a spreadsheet chart is built from the query rows: first column labels, numeric columns series', () => {
  const { chartFromRows, SPECS } = require('../src/backend/services/sheets/sheet_tools');
  assert.ok(SPECS.some(spec => spec.name === 'render_chart'));
  const chart = chartFromRows({ rowCount: 2, columns: ['thang', 'doanh_thu', 'ghi_chu', '_row'],
    rows: [{ thang: '01/2024', doanh_thu: '120', ghi_chu: 'a', _row: 2 }, { thang: '02/2024', doanh_thu: 150, ghi_chu: 'b', _row: 3 }] }, { type: 'bar', title: 'Doanh thu' });
  assert.deepEqual([chart.points, chart.labelColumn, chart.series], [2, 'thang', ['doanh_thu']]);
  assert.deepEqual(chart.chartSpec.data.labels, ['01/2024', '02/2024']);
  assert.deepEqual(chart.chartSpec.data.datasets[0].data, [120, 150]);
  assert.throws(() => chartFromRows({ rowCount: 0, rows: [] }, { type: 'bar' }), { code: 'SHEET_CHART_EMPTY' });
  assert.throws(() => chartFromRows({ rowCount: 500, columns: ['a', 'b'], rows: [{ a: 'x', b: 1 }] }, { type: 'bar' }), { code: 'SHEET_CHART_TOO_MANY' });
  assert.throws(() => chartFromRows({ rowCount: 1, columns: ['a', 'b'], rows: [{ a: 'x', b: 'chữ' }] }, { type: 'bar' }), { code: 'SHEET_CHART_SHAPE' });
});

test('a PowerPoint file is read slide by slide and accepted as an attachment', async () => {
  const XLSX = require('xlsx');
  const archive = XLSX.CFB.utils.cfb_new();
  const slide = lines => `<p:sld xmlns:a="a" xmlns:p="p">${lines.map(line => `<a:p><a:r><a:t>${line}</a:t></a:r></a:p>`).join('')}</p:sld>`;
  XLSX.CFB.utils.cfb_add(archive, 'ppt/presentation.xml', Buffer.from('<p:presentation/>'));
  XLSX.CFB.utils.cfb_add(archive, 'ppt/slides/slide2.xml', Buffer.from(slide(['Kế hoạch quý 4', 'Doanh thu mục tiêu 12 tỷ &amp; lợi nhuận 2 tỷ'])));
  XLSX.CFB.utils.cfb_add(archive, 'ppt/slides/slide1.xml', Buffer.from(slide(['Tổng quan', 'Tình hình năm 2026'])));
  const bytes = Buffer.from(XLSX.CFB.write(archive, { fileType: 'zip', type: 'buffer' }));
  const parts = await require('../src/backend/knowledge/services/structured_document').extract(bytes, 'PPTX');
  assert.deepEqual(parts.map(part => [part.page, part.section]), [[1, 'Tổng quan'], [2, 'Kế hoạch quý 4']]);
  assert.match(parts[1].text, /12 tỷ & lợi nhuận 2 tỷ/);
  const processing = require('../src/backend/services/attachment_processing');
  assert.equal(processing.inspect('ke_hoach.pptx', '.pptx', bytes).kind, 'PPTX');
  assert.throws(() => processing.inspect('ke_hoach.docx', '.docx', bytes), { statusCode: 400 });
});

test('an attached file is set against library documents only when asked, and only for a signed-in user', async () => {
  const processing = require('../src/backend/services/attachment_processing');
  const governance = require('../src/backend/governance/context');
  const libraryService = require('../src/backend/knowledge/services/library_service');
  const retrievalService = require('../src/backend/knowledge/services/retrieval_service');
  const original = { getDocuments: libraryService.getDocuments, search: retrievalService.search };
  libraryService.getDocuments = () => [{ id: 'd1', title: 'Quy_dinh_cong_no.docx', revision: 'r1' }];
  retrievalService.search = async () => ({ mode: 'lexical', scope: {}, results: [{ id: 'd1:0', score: 1,
    payload: { documentId: 'd1', chunkIndex: 0, title: 'Quy_dinh_cong_no.docx', fullText: 'Hạn mức công nợ tối đa là 500 triệu đồng cho mỗi khách hàng.', section: 'Điều 3' } }] });
  const provider = { id: 'p1', baseUrl: 'http://localhost:11434', apiFormat: 'ollama' };
  try {
    assert.equal(await processing.libraryContext('đối chiếu hợp đồng này với quy định công nợ', provider, 8000), null, 'no governance context');
    await governance.run(async () => {
      assert.equal(await processing.libraryContext('đối chiếu hợp đồng này với quy định công nợ', provider, 8000), null, 'no signed-in user');
      governance.setPrincipal({ subject: 'account:test', role: 'admin', permissions: [] });
      assert.equal(await processing.libraryContext('tóm tắt tệp này', provider, 8000), null, 'the question does not ask for the library');
      const found = await processing.libraryContext('đối chiếu hợp đồng này với quy định công nợ', provider, 8000);
      assert.match(found.text, /^<thu_vien_tai_lieu>[\s\S]*500 triệu[\s\S]*<\/thu_vien_tai_lieu>$/);
      assert.deepEqual(found.titles, ['Quy_dinh_cong_no.docx']);
    });
  } finally { Object.assign(libraryService, { getDocuments: original.getDocuments }); retrievalService.search = original.search; }
});

test('an attachment answer is shown while it is written, and a tool-call round takes its text back', () => {
  const { answerEmitter } = require('../src/backend/services/attachment_processing');
  assert.equal(answerEmitter(null), null);
  const events = [];
  const emitter = answerEmitter(event => events.push(event));
  const first = emitter.begin();
  first.push('Đang ');
  first.push('xem tệp');
  first.cancel();
  first.push('bị bỏ qua ');
  const final = emitter.begin();
  final.push('Kết quả');
  final.push(' rà soát: 85 dòng khớp. ');
  const reset = events.findIndex(event => event.type === 'answer_reset');
  const text = list => list.filter(event => event.type === 'answer_delta').map(event => event.delta).join('');
  assert.deepEqual([events[0].type, text(events.slice(0, reset)), events[reset].id === events[0].id], ['answer_start', 'Đang xem ', true]);
  const after = events.slice(reset + 1);
  assert.deepEqual([after[0].type, after[0].id !== events[0].id, text(after)], ['answer_start', true, 'Kết quả rà soát: 85 dòng khớp. ']);
  assert.deepEqual(after.filter(event => event.type === 'answer_delta').map(event => event.seq), after.filter(event => event.type === 'answer_delta').map((_, index) => index + 1));
});
