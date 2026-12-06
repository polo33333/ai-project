'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { compile } = require('../src/backend/agent/pipeline/query_compiler');
const pipeline = require('../src/backend/agent/pipeline/contract_pipeline');
const derived = require('../src/backend/agent/pipeline/derived');

const columns = list => new Map(list.map(([name, type, label = '', pk = false]) => [name.toLowerCase(), { name, type, label, pk }]));
const table = (tableName, cols, defaults = []) => [tableName.toLowerCase(), { tableId: `s::${tableName}`, tableName, schemaName: 'dbo', label: '', columns: columns(cols), defaults }];
const catalog = { dbSourceId: 's', tables: new Map([
  table('T_Invoice', [['InvoiceID', 'int', 'ID', true], ['InvoiceDate', 'datetime', 'Ngày hóa đơn'], ['CustomerID', 'int'], ['Amount', 'float', 'Doanh thu']], ['InvoiceID']),
  table('M_Customer', [['CustomerID', 'int', '', true], ['CustomerName', 'nvarchar', 'Tên khách hàng']])]),
  relations: [{ id: 'r1', fromTable: 'T_Invoice', toTable: 'M_Customer', pairs: [{ source: 'CustomerID', target: 'CustomerID' }], role: 'Khách hàng', display: 'CustomerName' }] };
const contract = { kind: 'data', root: 'T_Invoice', operation: 'aggregate', measures: [{ ref: 'T_Invoice.Amount', aggregation: 'SUM' }],
  groupBy: [{ ref: 'T_Invoice.InvoiceDate', grain: 'month' }],
  filters: [{ ref: 'T_Invoice.InvoiceDate', operator: 'period', value: '2024', evidence: '2024' }] };
const question = 'Đánh giá tình hình doanh thu năm 2024';

test('the contract accepts breakdown views and derived figures', () => {
  assert.equal(pipeline.validateContract({ ...contract, derive: ['growth'], breakdowns: [{ groupBy: [{ ref: 'T_Invoice.CustomerID' }] }] }), true);
  assert.equal(pipeline.validateContract({ ...contract, derive: ['ratio'] }), false);
  assert.equal(pipeline.validateContract({ ...contract, breakdowns: [{}, {}, {}, {}] }), false);
});

test('a breakdown view keeps the measures and filters, groups its own way and lists the largest groups', () => {
  const view = pipeline.breakdownContract({ groupBy: [{ ref: 'T_Invoice.CustomerID' }] }, { ...contract, derive: ['growth'], breakdowns: [{ groupBy: [{ ref: 'T_Invoice.CustomerID' }] }], output: { chart: 'line' } });
  assert.deepEqual([view.breakdowns, view.derive, view.output, view.limit], [undefined, undefined, undefined, 10]);
  const compiled = compile(view, catalog, { question });
  assert.match(compiled.sql, /TOP 10/);
  assert.match(compiled.sql, /SUM\(t0\.\[Amount\]\)/);
  assert.match(compiled.sql, /t0\.\[InvoiceDate\] >= '2024-01-01'/);
  assert.match(compiled.sql, /ORDER BY .* DESC/);
  assert.equal(compiled.outputs.filter(item => item.kind === 'dimension').length, 1);
  const timed = pipeline.breakdownContract({ groupBy: [{ ref: 'T_Invoice.InvoiceDate', grain: 'year' }] }, contract);
  assert.equal(timed.sort, undefined);
});

function compiledWith(rows, extra = {}) {
  const compiled = compile(contract, catalog, { question });
  const [time] = compiled.outputs.filter(item => item.kind === 'dimension'), [measure] = compiled.outputs.filter(item => item.kind === 'measure');
  const call = { result: { rows: rows.map(([month, value]) => ({ [time.alias]: month, [measure.alias]: value })), columns: [time.alias, measure.alias], ...extra } };
  return { compiled, call, time: time.alias, measure: measure.alias };
}

test('growth is computed between consecutive rows of a complete time series', () => {
  const { compiled, call, measure } = compiledWith([['2024-01-01', 100], ['2024-02-01', 150], ['2024-03-01', 0], ['2024-04-01', 30]]);
  const result = derived.apply(compiled, call, { derive: ['growth'] });
  const alias = `${measure} – thay đổi so với kỳ trước (%)`;
  assert.deepEqual(result.added, [alias]);
  assert.deepEqual(call.result.rows.map(row => row[alias]), [null, 50, -100, null]);
  assert.ok(call.result.columns.includes(alias));
  assert.match(derived.method(compiled), /kỳ này − kỳ trước/);
  const text = pipeline.render(compiled, call, question, []);
  assert.match(text, /thay đổi so với kỳ trước/);
});

test('share needs every row; a cut-off result is not given a false total', () => {
  const full = compiledWith([['2024-01-01', 25], ['2024-02-01', 75]]);
  derived.apply(full.compiled, full.call, { derive: ['share'] });
  assert.deepEqual(full.call.result.rows.map(row => row[`${full.measure} – tỷ trọng (%)`]), [25, 75]);
  const cut = compiledWith([['2024-01-01', 25], ['2024-02-01', 75]], { hasMore: true });
  const result = derived.apply(cut.compiled, cut.call, { derive: ['share', 'growth'] });
  assert.deepEqual(result.added, []);
  assert.deepEqual(result.skipped.map(item => item.reason), ['incomplete_rows', 'incomplete_rows']);
  const unordered = compiledWith([['2024-03-01', 1], ['2024-01-01', 2]]);
  assert.equal(derived.apply(unordered.compiled, unordered.call, { derive: ['growth'] }).skipped[0].reason, 'needs_one_ascending_time_dimension');
});

test('follow-up suggestions come from what the answer already shows', () => {
  const { build } = require('../src/backend/agent/pipeline/suggestions');
  const series = compiledWith([['2024-01-01', 100], ['2024-02-01', 150]]);
  const labels = list => list.map(item => item.label);
  assert.deepEqual(labels(build({ contract, compiled: series.compiled, rows: series.call.result.rows })), ['So với kỳ trước', 'Vẽ biểu đồ']);
  assert.deepEqual(labels(build({ contract: { ...contract, derive: ['growth'] }, compiled: series.compiled, rows: series.call.result.rows, charted: true })), []);
  assert.deepEqual(build({ contract, compiled: series.compiled, rows: [] }), []);
  const total = compile({ ...contract, groupBy: undefined }, catalog, { question });
  assert.deepEqual(labels(build({ contract, compiled: total, rows: [{ a: 1 }] })), ['Chia theo tháng']);
  const byCustomer = compile(pipeline.breakdownContract({ groupBy: [{ ref: 'T_Invoice.CustomerID' }] }, contract), catalog, { question });
  const offers = build({ contract, compiled: byCustomer, rows: Array.from({ length: 6 }, (_, index) => ({ n: index })) });
  assert.deepEqual(labels(offers), ['Tỷ trọng từng nhóm', 'Vẽ biểu đồ', 'Xuất Excel']);
  assert.ok(offers.every(item => item.speaker === 'user' && item.prompt));
  // A total of one day, or of a table without any business date, has no months to split into.
  const oneDay = compile({ ...contract, groupBy: undefined, filters: [{ ref: 'T_Invoice.InvoiceDate', operator: 'period', value: '2024-03-05', evidence: '2024-03-05' }] },
    catalog, { question: 'doanh thu ngày 2024-03-05' });
  assert.deepEqual(labels(build({ contract, compiled: oneDay, rows: [{ a: 1 }] })), []);
  assert.deepEqual(labels(build({ contract, compiled: { ...total, dateColumn: '', dateFiltered: false, requestFilters: [] }, rows: [{ a: 1 }] })), []);
});

test('flows over the same period under their own date labels state the period once', () => {
  assert.equal(pipeline.commonScope([{ scope: ['Ngày cấp giấy phép: 03/12/2026 – trước 04/12/2026'] }, { scope: ['Ngày văn bản xác nhận: 03/12/2026 – trước 04/12/2026'] }]),
    '03/12/2026 – trước 04/12/2026');
  assert.equal(pipeline.commonScope([{ scope: ['Ngày cấp: 03/12/2026 – trước 04/12/2026'] }, { scope: ['Ngày cấp: 01/12/2026 – trước 04/12/2026'] }]), null);
  assert.equal(pipeline.commonScope([{ scope: ['Ngày cấp: A', 'Loại: B'] }, { scope: ['Ngày cấp: A'] }]), null);
  const rendered = pipeline.render({ scope: ['Ngày cấp: A'], outputs: [{ alias: 'Số bản ghi', kind: 'measure', aggregation: 'COUNT' }], analysis: 'none' },
    { result: { rows: [{ 'Số bản ghi': 4 }] } }, 'q', [], { noScope: true });
  assert.ok(!rendered.includes('Phạm vi'), rendered);
});
