'use strict';
// Computed columns: semanticModel declares a kind and its source columns; the
// catalog offers the value like a column, the compiler reads the source
// columns, and computed_rows computes, filters, aggregates and sorts it.
const test = require('node:test');
process.env.V2_DATA_LOOKUP = 'off'; // looking words up in the data is tested in data_lookup.test.js
const assert = require('node:assert/strict');
const computed = require('../src/backend/services/computed_columns');
const semantic = require('../src/backend/services/semantic_model');
const catalogApi = require('../src/backend/agent/pipeline/query_catalog');
const { compile } = require('../src/backend/agent/pipeline/query_compiler');
const { apply } = require('../src/backend/agent/pipeline/computed_rows');

const column = (columnName, dataType, displayName = '', isPrimaryKey = false) => ({ columnName, dataType, displayName, isPrimaryKey });
const computedColumns = [
  { name: 'LengthKm', label: 'Chiều dài (km)', kind: 'polylineLengthKm', columns: ['Path'] },
  { name: 'SpanKm', label: 'Khoảng cách đầu cuối (km)', kind: 'distanceKm', columns: ['LatA', 'LonA', 'LatB', 'LonB'] }
];
const model = { version: 1, entity: 'Tuyến', grain: 'Một tuyến', identityFields: ['RouteID'], summaryFields: ['RouteID', 'RouteName'], segments: [], computedColumns };
const routeTable = (extra = {}) => ({ tableId: 's::T_Route', tableName: 'T_Route', schemaName: 'dbo', dbSourceId: 's', isActive: true, semanticModel: model,
  columns: [column('RouteID', 'INT', 'ID tuyến', true), column('RouteName', 'NVARCHAR', 'Tên tuyến'), column('OwnerID', 'INT', 'Đơn vị'),
    column('Path', 'NVARCHAR', 'Tọa độ'), column('LatA', 'NVARCHAR'), column('LonA', 'NVARCHAR'), column('LatB', 'FLOAT'), column('LonB', 'FLOAT')], ...extra });
const build = (tables = [routeTable()]) => catalogApi.build({ dbSourceId: 's', tableDirectory: [{ tableName: 'T_Route' }], selectedTables: ['T_Route'] },
  { dictionary: { getGroupedTables: () => tables }, relationships: { verifiedRelationships: () => [] }, policy: [], metrics: [] });

// 0.01° of latitude on the 6371 km sphere.
const STEP = 6371 * Math.PI / 180 * 0.01;

test('a line length is the sum of its segments, whatever separators the text uses', () => {
  const spec = { kind: 'polylineLengthKm', columns: ['Path'] };
  for (const text of ['106,10 106,10.01 106,10.02', ' 106, 10 ; 106,10.01;\r\n106 ,10.02 ', '106 10; 106 10.01; 106 10.02', ' 106,10 106,10.01\t106,10.02'])
    assert.ok(Math.abs(computed.compute(spec, [text]) - 2 * STEP) < 1e-9, JSON.stringify(text));
  // One point, a broken number, a dangling comma or a latitude out of range is not a line: no value, no guess.
  for (const text of ['106,10', '10667591885,1078594967 106.1,10.1 106.2', '106,10 106.1,', '10,106 10.1,106.1', '', null, 'abc'])
    assert.equal(computed.compute(spec, [text]), null, JSON.stringify(text));
});

test('a straight-line distance reads numbers or numeric text and gives no value for an empty or impossible point', () => {
  const spec = { kind: 'distanceKm', columns: ['LatA', 'LonA', 'LatB', 'LonB'] };
  assert.ok(Math.abs(computed.compute(spec, [' 10.00 ', '106', 10.01, 106]) - STEP) < 1e-9);
  assert.equal(computed.compute(spec, ['', '106', 10, 106]), null);
  assert.equal(computed.compute(spec, ['95', '106', 10, 106]), null);
  assert.equal(computed.compute(spec, ['10,5', '106', 10, 106]), null);
});

test('the model accepts a computed column only over existing, visible columns of the right type, under a new name', () => {
  assert.ok(semantic.validateModel(model, routeTable()));
  const withModel = computedList => ({ ...model, computedColumns: computedList });
  assert.throws(() => semantic.validateModel(withModel([{ ...computedColumns[0], name: 'Path' }]), routeTable()), { code: 'SEMANTIC_COMPUTED_NAME_TAKEN' });
  assert.throws(() => semantic.validateModel(withModel([{ ...computedColumns[0], columns: ['RouteID'] }]), routeTable()), { code: 'SEMANTIC_COMPUTED_SOURCE_TYPE' });
  assert.throws(() => semantic.validateModel(withModel([{ ...computedColumns[1], columns: ['LatA', 'LonA'] }]), routeTable()), { code: 'SEMANTIC_COMPUTED_SOURCES' });
  assert.throws(() => semantic.validateModel(withModel([{ ...computedColumns[0], kind: 'sqlExpression' }]), routeTable()), { code: 'SEMANTIC_MODEL_INVALID' });
  const hidden = routeTable(); hidden.columns[3] = { ...hidden.columns[3], isVisible: false };
  assert.throws(() => semantic.validateModel(model, hidden), { code: 'SEMANTIC_COLUMN_UNAVAILABLE' });
});

test('the catalog offers a computed column only while its source columns are offered', () => {
  const catalog = build();
  assert.equal(catalogApi.column(catalog, 'T_Route', 'LengthKm').computed.kind, 'polylineLengthKm');
  assert.match(catalogApi.describe(catalog), /LengthKm float "Chiều dài \(km\)" \(computed by the backend: length in km of the line in Path/);
  const blocked = catalogApi.build({ dbSourceId: 's', tableDirectory: [{ tableName: 'T_Route' }], selectedTables: ['T_Route'] },
    { dictionary: { getGroupedTables: () => [routeTable()] }, relationships: { verifiedRelationships: () => [] }, policy: ['Path'], metrics: [] });
  assert.equal(catalogApi.column(blocked, 'T_Route', 'LengthKm'), null);
  assert.ok(catalogApi.column(blocked, 'T_Route', 'SpanKm'));
});

const rows = [
  { c0: '106,10 106,10.01 106,10.02', c1: 1 }, // 2 steps
  { c0: '106,10 106,10.01', c1: 1 },           // 1 step
  { c0: '106,10 106,10.03', c1: 2 },           // 3 steps
  { c0: '106,10', c1: 2 },                     // unreadable
  { c0: null, c1: 3 }                          // empty, not unreadable
];

test('a total, a total per group and a computed comparison are computed after reading only the source columns', () => {
  const catalog = build();
  const total = compile({ root: 'T_Route', operation: 'aggregate', measures: [{ ref: 'LengthKm', aggregation: 'SUM' }, { ref: '*', aggregation: 'COUNT' }] }, catalog);
  assert.match(total.sql, /^SELECT TOP 5001 t0\.\[Path\] AS \[c0\] FROM \[dbo\]\.\[T_Route\] t0$/);
  assert.equal(total.outputs[0].unit, 'km');
  assert.ok(total.scope.some(item => item.startsWith('Chiều dài (km): cộng khoảng cách')));
  const totalRows = apply(total.post, rows.map(row => ({ c0: row.c0 })));
  assert.equal(totalRows.rows.length, 1);
  assert.ok(Math.abs(totalRows.rows[0]['Tổng Chiều dài (km)'] - 6 * STEP) < 1e-5);
  assert.equal(totalRows.rows[0]['Số bản ghi'], 5);
  assert.equal(totalRows.unreadable, 1);

  const perOwner = compile({ root: 'T_Route', operation: 'aggregate', groupBy: [{ ref: 'OwnerID' }], measures: [{ ref: 'LengthKm', aggregation: 'SUM' }],
    sort: { by: 'measure:0', direction: 'DESC' }, limit: 2 }, catalog);
  assert.match(perOwner.sql, /^SELECT TOP 5001 t0\.\[OwnerID\] AS \[c0\], t0\.\[Path\] AS \[c1\] FROM/);
  const grouped = apply(perOwner.post, rows.map(row => ({ c0: row.c1, c1: row.c0 }))).rows;
  assert.deepEqual(grouped.map(row => row['Đơn vị']), [1, 2]);
  assert.ok(Math.abs(grouped[0]['Tổng Chiều dài (km)'] - 3 * STEP) < 1e-5);

  const longer = compile({ root: 'T_Route', operation: 'aggregate', measures: [{ ref: '*', aggregation: 'COUNT' }],
    filters: [{ ref: 'LengthKm', operator: 'gt', value: 2.5, evidence: 'trên 2,5' }] }, catalog, { question: 'tuyến dài trên 2,5 km' });
  assert.equal(apply(longer.post, rows.map(row => ({ c0: row.c0 }))).rows[0]['Số bản ghi'], 1);
  // Nothing matched: one row, COUNT 0, as SQL would answer.
  const none = compile({ root: 'T_Route', operation: 'aggregate', measures: [{ ref: 'LengthKm', aggregation: 'SUM' }, { ref: '*', aggregation: 'COUNT' }],
    filters: [{ ref: 'LengthKm', operator: 'gt', value: 100, evidence: 'trên 100' }] }, catalog, { question: 'tuyến dài trên 100 km' });
  assert.deepEqual(apply(none.post, rows.map(row => ({ c0: row.c0 }))).rows, [{ 'Tổng Chiều dài (km)': null, 'Số bản ghi': 0 }]);
});

test('a list sorted by a computed column keeps the longest first and says when the read was cut', () => {
  const catalog = build();
  const list = compile({ root: 'T_Route', operation: 'list', fields: ['RouteName', 'LengthKm'], sort: { by: 'LengthKm', direction: 'DESC' }, limit: 2 }, catalog);
  assert.doesNotMatch(list.sql, /computed|ORDER BY/);
  const names = ['a', 'b', 'c', 'd', 'e'];
  const result = apply(list.post, rows.map((row, index) => ({ c0: names[index], c1: row.c0 })));
  assert.deepEqual(result.rows.map(row => row['Tên tuyến']), ['c', 'a']);
  assert.equal(apply({ ...list.post, cap: 3 }, rows.map((row, index) => ({ c0: names[index], c1: row.c0 }))).truncated, true);
});

test('a computed column is never grouped on nor matched exactly', () => {
  const catalog = build();
  assert.throws(() => compile({ root: 'T_Route', operation: 'aggregate', groupBy: [{ ref: 'LengthKm' }], measures: [{ ref: '*', aggregation: 'COUNT' }] }, catalog), { code: 'V2_GROUP_COMPUTED' });
  assert.throws(() => compile({ root: 'T_Route', operation: 'list', filters: [{ ref: 'LengthKm', operator: 'eq', value: 2, evidence: '2' }] }, catalog, { question: 'dài 2 km' }), { code: 'V2_FILTER_TYPE' });
  // A query without a computed column is compiled exactly as before.
  const plain = compile({ root: 'T_Route', operation: 'aggregate', measures: [{ ref: '*', aggregation: 'COUNT' }] }, catalog);
  assert.equal(plain.post, undefined);
  assert.equal(plain.sql, 'SELECT COUNT(*) AS [Số bản ghi] FROM [dbo].[T_Route] t0');
});

test('the pipeline reads the source column, answers the computed total in km and says which records it could not read', async t => {
  process.env.V2_CONTRACT_CACHE = 'off';
  const signal = require('../src/backend/knowledge/rag/signal');
  const pipeline = require('../src/backend/agent/pipeline/contract_pipeline');
  t.mock.method(require('../src/backend/services/dictionary_service'), 'getGroupedTables', () => [routeTable()]);
  t.mock.method(require('../src/backend/services/relationship_service'), 'verifiedRelationships', () => []);
  t.mock.method(signal, 'documentSignal', async () => ({ strength: 'none', reason: 'below_threshold', score: 0.1, threshold: 0.6 }));
  t.mock.method(signal, 'routableDocuments', () => []);
  const sql = [];
  const toolManager = { executeTool: async (name, args) => {
    if (name === 'search_schema') return { success: true, result: { mode: 'data', dbSourceId: 's', selectedTables: ['T_Route'], tableDirectory: [{ tableName: 'T_Route' }],
      intentCatalog: [{ tableName: 'T_Route', columns: [] }], tables: [] } };
    if (name === 'execute_sql_query') { sql.push(args.sql); return { success: true, result: { rows: rows.map(row => ({ c0: row.c0 })), columns: ['c0'], displayNames: {} } }; }
    return { success: false, error: `unexpected ${name}` };
  } };
  const dispatch = async definitions => definitions[0]?.function?.name === 'plan_query'
    ? { tool_calls: [{ id: '1', type: 'function', function: { name: 'plan_query', arguments: JSON.stringify({ kind: 'data', root: 'T_Route', operation: 'aggregate',
      measures: [{ ref: 'LengthKm', aggregation: 'SUM' }] }) } }] }
    : { content: '' };
  const trace = { steps: [] };
  const result = await pipeline.run({ question: 'tổng chiều dài các tuyến là bao nhiêu km', plan: { outputs: { data: true } }, context: { session: {} }, dispatch, toolManager,
    trace, toolCalls: [], requestTime: { today: '2026-12-07' }, conversation: [{ role: 'system', content: 'persona' }],
    toolContext: { allowedToolNames: ['search_schema', 'execute_sql_query'], dbSourceId: 's', modelDestination: { id: 'cloud', local: false } } });
  assert.equal(result.status, 'SUCCESS');
  assert.deepEqual(sql, ['SELECT TOP 5001 t0.[Path] AS [c0] FROM [dbo].[T_Route] t0']);
  assert.match(result.reply, /Tổng Chiều dài \(km\)/);
  assert.ok(result.reply.includes(new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 2 }).format(6 * STEP)), result.reply);
  assert.match(result.reply, /Lưu ý: 1 bản ghi có dữ liệu nguồn không đọc được nên không được tính\./);
  assert.ok(trace.steps.some(step => step.type === 'V2_COMPUTED_ROWS' && step.unreadable === 1));
});

test('each counted section with records offers to list them in the question\'s words, a zero count offers nothing', () => {
  const { build: offersFor } = require('../src/backend/agent/pipeline/suggestions');
  const catalog = build();
  const counted = compile({ root: 'T_Route', operation: 'aggregate', measures: [{ ref: '*', aggregation: 'COUNT' }],
    filters: [{ ref: 'OwnerID', operator: 'gte', value: 1, evidence: 'đơn vị từ 1' }] }, catalog, { question: 'số tuyến của đơn vị từ 1' });
  assert.deepEqual(counted.evidence, ['đơn vị từ 1']);
  const sections = [{ compiled: counted, rows: [{ 'Số bản ghi': 0 }], label: 'Tuyến cáp' }, { compiled: counted, rows: [{ 'Số bản ghi': 17 }], label: 'Tuyến ngầm' }];
  const offers = offersFor({ contract: {}, compiled: counted, rows: [{ 'Số bản ghi': 0 }], sections });
  assert.deepEqual(offers[0], { speaker: 'user', label: 'Liệt kê tuyến ngầm', prompt: 'Liệt kê tuyến ngầm đơn vị từ 1', icon: 'fa-list' });
  assert.ok(!offers.some(item => item.label === 'Liệt kê tuyến cáp'));
  assert.ok(offers.length <= 3);
});
