'use strict';

// Codes and names of the question are looked up in the data before the plan (22/12/2026): the model is told
// where they stand, a code asked of the wrong table is moved, and a name left out of the plan is sent back once.
const test = require('node:test');
const assert = require('node:assert/strict');
const root = '../src/backend/';
const lookup = require(`${root}agent/pipeline/data_lookup`);
const pipeline = require(`${root}agent/pipeline/contract_pipeline`);
const catalogApi = require(`${root}agent/pipeline/query_catalog`);

const column = (columnName, dataType, displayName = '', isPrimaryKey = false) => ({ columnName, dataType, displayName, isPrimaryKey });
const table = (tableName, entity, columns, extra = {}) => ({ tableId: `s::${tableName}`, tableName, schemaName: 'dbo', dbSourceId: 's', isActive: true, semanticModel: { entity, ...extra }, columns });
const licence = (name, entity) => table(name, entity, [column('ID', 'INT', 'ID', true), column('LicenseNo', 'NVARCHAR', 'Số giấy phép'), column('Note', 'NVARCHAR', 'Ghi chú'), column('CreateUser', 'NVARCHAR', 'Người tạo')]);
const tables = [licence('T_Telecom', 'Giấy phép viễn thông'), licence('T_Amateur', 'Giấy phép vô tuyến'),
  table('T_Station', 'Trạm BTS', [column('StationID', 'INT', 'ID', true), column('Code', 'NVARCHAR', 'Mã trạm'), column('Operator', 'NVARCHAR', 'Nhà mạng'), column('WardID', 'INT', 'Phường'), column('TechnologyID', 'INT', 'Công nghệ')]),
  table('M_Shared', 'Danh mục', [column('ID', 'INT', 'ID', true), column('Name', 'NVARCHAR', 'Tên')])];
const relations = [['WardID', 'Phường/xã'], ['TechnologyID', 'Công nghệ sử dụng']].map(([source, businessRole]) => ({ id: source, revision: 1, sourceTable: 'T_Station', targetTable: 'M_Shared',
  sourceTableId: 's::T_Station', targetTableId: 's::M_Shared', columnPairs: [{ sourceColumn: source, targetColumn: 'ID' }], cardinality: 'many-to-one', displayColumn: 'Name', businessRole }));
const directory = tables.map(item => ({ tableName: item.tableName, entity: item.semanticModel.entity }));
const stored = { Operator: ['Viettel', 'Mobifone'], WardID: ['Phường Sài Gòn', 'Phường Phú Nhuận', 'Phường Tân Bình', 'Phường Thủ Đức', 'Phường Vũng Tàu', 'Khác'], TechnologyID: ['4G', '5G'] };

// The source: one telecom licence, and the names above.
function source(sql) {
  if (/UNION ALL|TOP 1 '\d/.test(sql)) return [...sql.matchAll(/SELECT TOP 1 '(\d+:\d+)' AS \[k\], \[LicenseNo\] AS \[v\] FROM \[dbo\]\.\[T_Telecom\] WHERE \[LicenseNo\] = N'12345\/gp-skhcn'/gi)].map(match => ({ k: match[1], v: '12345/GP-SKHCN' }));
  if (/COUNT\(DISTINCT/.test(sql)) return [Object.fromEntries([...sql.matchAll(/COUNT\(DISTINCT \[(\w+)\]\) AS \[(n\d+)\]/g)].map(match => [match[2], stored[match[1]]?.length || 900]))];
  const own = sql.match(/^SELECT TOP 500 \[(\w+)\] AS \[v\]/);
  if (own) return (stored[own[1]] || []).map(v => ({ v }));
  const key = Object.keys(stored).find(name => /GROUP BY/.test(sql) && sql.includes(`t0.[${name}]`));
  return key ? stored[key].map(name => ({ [sql.match(/\[Name\] AS \[([^\]]+)\]/)?.[1]]: name })) : [{ 'Số bản ghi': 3 }];
}

async function ask(t, question, contracts, { selected = ['T_Station'], answer = source } = {}) {
  const saved = [process.env.V2_CONTRACT_CACHE, process.env.V2_DATA_LOOKUP];
  process.env.V2_CONTRACT_CACHE = 'off'; delete process.env.V2_DATA_LOOKUP;
  t.after(() => ['V2_CONTRACT_CACHE', 'V2_DATA_LOOKUP'].forEach((name, at) => { saved[at] === undefined ? delete process.env[name] : process.env[name] = saved[at]; }));
  if (!ask.mocked?.has(t)) {
    (ask.mocked ||= new WeakSet()).add(t);
    t.mock.method(require(`${root}services/dictionary_service`), 'getGroupedTables', () => tables);
    t.mock.method(require(`${root}services/relationship_service`), 'verifiedRelationships', () => relations);
    t.mock.method(require(`${root}governance/metrics`), 'list', () => []);
    t.mock.method(require(`${root}knowledge/rag/signal`), 'documentSignal', async () => ({ strength: 'none' }));
    t.mock.method(require(`${root}knowledge/rag/signal`), 'routableDocuments', () => []);
  }
  require(`${root}agent/pipeline/coverage`).cache.clear(); lookup.indexes.clear();
  const pending = [...contracts], stages = [], prompts = [], trace = { steps: [] };
  const result = await pipeline.run({ question, plan: { outputs: { data: true } }, context: { session: {}, resolutionContext: { turns: [], recent: [], candidates: [] } }, trace, toolCalls: [],
    toolManager: { executeTool: async (name, args) => {
      if (name === 'search_schema') return { success: true, result: { mode: 'data', dbSourceId: 's', selectedTables: selected, tableDirectory: directory, intentCatalog: [], tables: [] } };
      const rows = answer(args.sql);
      return rows ? { success: true, result: { rows } } : { success: false, code: 'SQL_REJECTED', error: 'x' };
    } },
    dispatch: async (_definitions, messages, stage) => { stages.push(stage); prompts.push(messages.map(message => message.content).join('\n'));
      return stage.startsWith('v2_contract') ? { tool_calls: [{ id: '1', type: 'function', function: { name: 'plan_query', arguments: JSON.stringify(pending.shift()) } }] } : { content: '' }; },
    requestTime: require(`${root}services/request_time`).create(question, new Date('2026-12-22T03:00:00Z')), conversation: [],
    toolContext: { allowedToolNames: ['search_schema', 'execute_sql_query'], dbSourceId: 's', modelDestination: { id: 'cloud', local: false } } });
  return { result, stages: stages.filter(stage => stage.startsWith('v2_contract')), prompts, steps: trace.steps };
}
const byCode = (name, value = '12345/GP-SKHCN') => ({ kind: 'data', root: name, operation: 'list', fields: [`${name}.LicenseNo`], filters: [{ ref: `${name}.LicenseNo`, operator: 'eq', value, evidence: value }] });
const total = (filters = [], extra = {}) => ({ kind: 'data', root: 'T_Station', operation: 'aggregate', measures: [{ ref: '*', aggregation: 'COUNT' }], filters, ...extra });
const filter = (ref, value, evidence = value) => ({ ref, operator: 'eq', value, evidence });

test('codes are recognised by their form; dates, years and amounts are not codes', () => {
  assert.deepEqual(lookup.codesOf('chi tiết 12345/GP-SKHCN.'), ['12345/GP-SKHCN']);
  assert.deepEqual(lookup.codesOf('HCMABC36 và (0086TANF01), mst 0312345670'), ['HCMABC36', '0086TANF01', '0312345670']);
  assert.deepEqual(lookup.codesOf('từ 01/12/2026 đến 22-12-2026, tháng 12/2026, 2026-12, năm 2026, 22.520 trạm, 4G, 12,5% 10 dòng'), []);
});

test('a code is named with the column that holds it, and its table is offered', async t => {
  const { result, stages, prompts } = await ask(t, 'chi tiết 12345/GP-SKHCN', [byCode('T_Telecom')], { selected: ['T_Amateur'] });
  assert.deepEqual(stages, ['v2_contract']);
  assert.match(prompts[0], /FOUND IN DATA .*\{"words":"12345\/GP-SKHCN","value":"12345\/GP-SKHCN","columns":\["T_Telecom\.LicenseNo"\]\}/);
  assert.match(prompts[0], /\nTABLE T_Telecom/);
  assert.equal(result.contract.root, 'T_Telecom');
});

test('a plan that asks the wrong table for a code is moved without a second model call', async t => {
  const { result, stages, steps } = await ask(t, 'chi tiết 12345/GP-SKHCN', [byCode('T_Amateur')], { selected: ['T_Amateur'] });
  assert.deepEqual(stages, ['v2_contract']);
  assert.deepEqual([result.contract.root, result.contract.filters[0].ref, result.contract.fields], ['T_Telecom', 'T_Telecom.LicenseNo', undefined]);
  assert.ok(steps.some(step => step.type === 'V2_CODE_MOVED'));
  // More was asked than the record: the model decides again, knowing where the code is.
  const more = await ask(t, 'có bao nhiêu 12345/GP-SKHCN', [{ ...byCode('T_Amateur'), operation: 'aggregate', fields: undefined, measures: [{ ref: '*', aggregation: 'COUNT' }] }, { ...byCode('T_Telecom'), operation: 'aggregate', fields: undefined, measures: [{ ref: '*', aggregation: 'COUNT' }] }], { selected: ['T_Amateur'] });
  assert.equal(more.stages.length, 2);
  assert.match(more.prompts[1], /V2_CODE_ELSEWHERE: "12345\/GP-SKHCN" is not in T_Amateur\.LicenseNo; the data holds it in T_Telecom\.LicenseNo/);
});

test('a code the data does not hold changes nothing', async t => {
  const { result, prompts, stages } = await ask(t, 'chi tiết 99999/GP-SKHCN', [byCode('T_Amateur', '99999/GP-SKHCN')], { selected: ['T_Amateur'] });
  assert.ok(!/FOUND IN DATA/.test(prompts[0]));
  assert.equal(stages.length, 1);
  assert.equal(result.contract.root, 'T_Amateur');
});

test('names are given with the key that holds them, and one left out is asked for once', async t => {
  const technology = filter('T_Station.TechnologyID->Name', '5G', '5g');
  const { stages, prompts, result } = await ask(t, 'mobifone có bn trạm 5g', [total([filter('T_Station.Operator', 'Mobifone', 'mobifone')]), total([filter('T_Station.Operator', 'Mobifone', 'mobifone'), technology])]);
  assert.match(prompts[0], /"words":"mobifone","value":"Mobifone","columns":\["T_Station\.Operator"\]/);
  assert.match(prompts[0], /"words":"5g","value":"5G","columns":\["T_Station\.TechnologyID->Name"\]/);
  assert.equal(stages.length, 2);
  assert.match(prompts[1], /names "5g" \(stored as "5G" in T_Station\.TechnologyID->Name\) but the contract neither filters nor groups by it/);
  assert.equal(result.contract.filters.length, 2);
  // Left out again: the answer says so.
  const again = await ask(t, 'mobifone có bn trạm 5g', [total([technology]), total([technology])]);
  assert.equal(again.stages.length, 2);
  assert.match(again.result.reply, /chưa lọc theo “mobifone”/);
});

test('a name that is grouped by, or part of a longer quote, is used', () => {
  const found = [{ words: '5g', value: '5G', refs: ['T_Station.TechnologyID->Name'], part: false }];
  const whole = { tables: new Map([['t_station', { tableName: 'T_Station', label: 'Trạm BTS 5G' }]]) }, none = { tables: new Map() };
  assert.equal(lookup.unused(total(), found, none).length, 1);
  for (const extra of [{ groupBy: [{ ref: 'T_Station.TechnologyID->M_Shared.Name' }] }, { ignoredTerms: ['5g'] }, { filters: [filter('x', 'A', 'trạm 5g')] }, { unavailable: [{ term: '5G', evidence: '5g' }] }])
    assert.deepEqual(lookup.unused({ ...total(), ...extra }, found, none), [], JSON.stringify(extra));
  assert.deepEqual(lookup.unused(total(), found, whole), [], 'the table itself is about it');
  assert.deepEqual(lookup.unused({ kind: 'chat' }, found, none), []);
});

test('words that only name a table or column, everyday words and short words are not names', () => {
  const catalog = catalogApi.build({ dbSourceId: 's', tableDirectory: directory, selectedTables: directory.map(item => item.tableName) },
    { dictionary: { getGroupedTables: () => tables }, relationships: { verifiedRelationships: () => relations }, policy: [], metrics: [] });
  const index = lookup.indexOf([{ ref: 'T_Station.WardID->Name', values: stored.WardID }, { ref: 'T_Station.Kind', values: ['Viễn thông', 'ko', 'Trạm', 'Tân Bình Nam'] }]);
  const names = question => lookup.findNames(question, index, catalog).map(item => [item.words, item.value, item.part]);
  assert.deepEqual(names('có giấy phép viễn thông nào mới ko'), []);
  assert.deepEqual(names('doanh nghiệp viễn thông'), [['viễn thông', 'Viễn thông', false]]);
  assert.deepEqual(names('wifi ở phú nhuận'), [['phú nhuận', 'Phường Phú Nhuận', true]], 'without the kind of place');
  assert.deepEqual(names('wifi ở Phường  Phú Nhuận, phường sài gòn'), [['phường phú nhuận', 'Phường Phú Nhuận', false], ['phường sài gòn', 'Phường Sài Gòn', false]]);
});

test('a source that refuses the lookup does not stop the question', async t => {
  const refuse = sql => /T_Station\] t0|FROM \[dbo\]\.\[T_Station\](?! )/.test(sql) && !/DISTINCT|TOP/.test(sql) ? [{ 'Số bản ghi': 3 }] : null;
  const { result, prompts } = await ask(t, 'có bao nhiêu trạm HCMABC36', [total([filter('T_Station.Code', 'HCMABC36')])], { answer: refuse });
  assert.ok(!/FOUND IN DATA/.test(prompts[0]));
  assert.equal(result.status, 'SUCCESS');
});
