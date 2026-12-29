'use strict';

// 29/12/2026: "Thống kê trạm bts theo nhà mạng và vẽ biểu đồ" was sometimes planned as a total with the
// grouping in breakdowns[]. The chart and the file were made from the total (one number), although the
// groups stood in the answer. The figures here are made up.
const test = require('node:test');
const assert = require('node:assert/strict');
const root = '../src/backend/';
const pipeline = require(`${root}agent/pipeline/contract_pipeline`);

const column = (columnName, dataType, displayName = '', isPrimaryKey = false) => ({ columnName, dataType, displayName, isPrimaryKey });
const table = (tableName, entity, columns) => ({ tableId: `s::${tableName}`, tableName, schemaName: 'dbo', dbSourceId: 's', isActive: true, semanticModel: { entity }, columns });
const tables = [
  table('T_Station', 'Trạm BTS', [column('StationID', 'INT', 'ID', true), column('OperatorID', 'INT', 'ID nhà mạng'), column('DistrictID', 'INT', 'ID phường'), column('Height', 'FLOAT', 'Độ cao')]),
  table('T_Operator', 'Doanh nghiệp', [column('OperatorID', 'INT', 'ID', true), column('MNO', 'NVARCHAR', 'Nhà mạng')]),
  table('T_District', 'Phường', [column('DistrictID', 'INT', 'ID', true), column('District', 'NVARCHAR', 'Phường xã')])];
const relation = (sourceColumn, targetTable) => ({ id: `T_Station.${sourceColumn}`, revision: 1, sourceTable: 'T_Station', targetTable, sourceTableId: 's::T_Station', targetTableId: `s::${targetTable}`,
  columnPairs: [{ sourceColumn, targetColumn: sourceColumn }], cardinality: 'many-to-one', displayColumn: '', businessRole: '' });
const relations = [relation('OperatorID', 'T_Operator'), relation('DistrictID', 'T_District')];
const directory = tables.map(item => ({ tableName: item.tableName, entity: item.semanticModel.entity }));

const NAME = 'Số trạm BTS', OPERATOR = { ref: 'T_Station.OperatorID->T_Operator.MNO' }, DISTRICT = { ref: 'T_Station.DistrictID->T_District.District' };
const operators = [['Alpha', 50], ['Beta', 30], ['Gamma', 20]].map(([name, count]) => ({ 'Nhà mạng': name, [NAME]: count }));
const districts = Array.from({ length: 14 }, (_, index) => ({ 'Phường xã': `Phường ${index + 1}`, [NAME]: 14 - index }));
const planOf = extra => ({ kind: 'data', root: 'T_Station', operation: 'aggregate', measures: [{ ref: '*', label: NAME, aggregation: 'COUNT' }], output: { chart: 'bar' }, ...extra });
const cut = (rows, sql) => rows.slice(0, Number(/TOP (\d+)/.exec(sql)?.[1] || rows.length));
const data = sql => ({ success: true, result: { rows: /GROUP BY t\d\.\[MNO\]/.test(sql) ? cut(operators, sql) : /GROUP BY t\d\.\[District\]/.test(sql) ? cut(districts, sql) : [{ [NAME]: 100 }] } });

async function ask(t, contract, { question = 'Thống kê trạm bts theo nhà mạng và vẽ biểu đồ', sql = data, cache = 'off', times = 1 } = {}) {
  for (const [name, value] of [['V2_DATA_LOOKUP', 'off'], ['V2_CONTRACT_CACHE', cache]]) {
    const saved = process.env[name];
    process.env[name] = value;
    t.after(() => { saved === undefined ? delete process.env[name] : process.env[name] = saved; });
  }
  t.mock.method(require(`${root}services/dictionary_service`), 'getGroupedTables', () => tables);
  t.mock.method(require(`${root}services/relationship_service`), 'verifiedRelationships', () => relations);
  t.mock.method(require(`${root}governance/metrics`), 'list', () => []);
  t.mock.method(require(`${root}knowledge/rag/signal`), 'documentSignal', async () => ({ strength: 'none' }));
  t.mock.method(require(`${root}knowledge/rag/signal`), 'routableDocuments', () => []);
  let asked = 0, last;
  for (let time = 0; time < times; time++) {
    const charts = [], files = [], narrated = [], toolCalls = [], trace = { steps: [] };
    const toolManager = { executeTool: async (name, args) => {
      if (name === 'search_schema') return { success: true, result: { mode: 'data', dbSourceId: 's', selectedTables: tables.map(item => item.tableName), tableDirectory: directory, intentCatalog: [], tables: [] } };
      if (name === 'render_chart') { charts.push(args); return { success: true, result: { chartSpec: args } }; }
      if (name === 'export_data') { files.push(args); return { success: true, result: { downloadUrl: '/api/exports/file.xlsx', fileName: 'file.xlsx' } }; }
      return sql(args.sql);
    } };
    const result = await pipeline.run({ question, plan: { outputs: { data: true } }, context: { session: {}, resolutionContext: { turns: [], recent: [], candidates: [] } }, trace, toolCalls, toolManager,
      dispatch: async (_definitions, _messages, stage) => {
        if (!stage.startsWith('v2_contract')) { narrated.push(stage); return { content: '' }; }
        asked++;
        return { tool_calls: [{ id: '1', type: 'function', function: { name: 'plan_query', arguments: JSON.stringify(contract) } }] };
      },
      requestTime: require(`${root}services/request_time`).create(question), conversation: [],
      toolContext: { allowedToolNames: ['search_schema', 'execute_sql_query', 'render_chart', 'export_data'], dbSourceId: 's', modelDestination: { id: 'cloud', local: false } } });
    last = { result, charts, files, narrated, toolCalls, steps: trace.steps.map(step => step.type), sql: toolCalls.filter(call => call.toolName === 'execute_sql_query') };
  }
  return { ...last, asked };
}

test('a total with one breakdown draws the breakdown and still says the total', async t => {
  const { result, charts, sql, steps, narrated } = await ask(t, planOf({ breakdowns: [{ groupBy: [OPERATOR] }] }));
  assert.equal(result.status, 'SUCCESS');
  assert.deepEqual(charts.map(chart => [chart.type, chart.title, chart.labels, chart.datasets[0].data]), [['bar', 'Số trạm BTS theo nhà mạng', ['Alpha', 'Beta', 'Gamma'], [50, 30, 20]]]);
  assert.match(result.reply, /^Số trạm BTS là \*\*100\*\*\.\n\n\*\*Theo Nhà mạng\*\*\n\n[^]*\| Alpha \| 50 \|/);
  assert.ok(!/Chưa vẽ được biểu đồ/.test(result.reply));
  assert.ok(steps.includes('V2_BREAKDOWN_LEADS'));
  assert.ok(narrated.length, 'the commentary reads the groups');
  // The screen shows the last query beside a chart; the conversation remembers the marked one.
  assert.match(sql.at(-1).args.sql, /GROUP BY/);
  assert.deepEqual(sql.map(call => Boolean(call.answersTurn)), [false, true]);
  assert.deepEqual([result.contract.groupBy, result.contract.breakdowns], [[OPERATOR], undefined], 'the next question goes on from the groups');
  assert.ok(result.suggestions.some(item => /^Liệt kê trạm BTS/.test(item.label)), 'the counted records are still offered as a list');
});

test('a file from a total with one breakdown holds the groups', async t => {
  const { result, files } = await ask(t, planOf({ output: { export: 'xlsx' }, breakdowns: [{ groupBy: [DISTRICT] }] }), { question: 'tổng số trạm và số trạm theo phường xã, xuất excel' });
  assert.equal(files.length, 1);
  assert.deepEqual(files[0].data, districts, 'every group, not the first ten');
  assert.match(result.reply, /Số trạm BTS là \*\*100\*\*/);
});

test('a stored plan of this shape is corrected as well', async t => {
  const { result, charts, asked, steps } = await ask(t, planOf({ breakdowns: [{ groupBy: [OPERATOR] }] }), { cache: 'on', times: 2 });
  assert.equal(asked, 1, 'the second answer comes from the stored plan');
  assert.ok(steps.includes('V2_CONTRACT_CACHE'));
  assert.equal(charts.length, 1);
  assert.match(result.reply, /Số trạm BTS là \*\*100\*\*/);
});

test('with several breakdowns the answer stays and the first one that has rows is drawn and exported', async t => {
  const breakdowns = [{ groupBy: [DISTRICT] }, { groupBy: [OPERATOR] }], question = 'đánh giá tình hình trạm bts, vẽ biểu đồ và xuất excel';
  const both = await ask(t, planOf({ output: { chart: 'bar', export: 'xlsx' }, breakdowns }), { question });
  assert.equal(both.result.status, 'SUCCESS');
  assert.equal(both.charts[0].title, 'Số trạm BTS theo phường xã');
  assert.equal(both.files[0].data.length, districts.length, 'a file is not cut to the ten largest groups');
  assert.match(both.result.reply, /^Số trạm BTS là \*\*100\*\*\.[^]*\*\*Theo Phường xã\*\*[^]*\*\*Theo Nhà mạng\*\*[^]*Tệp xuất gồm bảng \*\*Theo Phường xã\*\*/);
  assert.match(both.sql.at(-1).args.sql, /\[District\]/, 'the last query is the one drawn');
  assert.match(both.sql.find(call => call.answersTurn).args.sql, /^SELECT (TOP \d+ )?COUNT\(\*\)/);
  // The first breakdown could not be read: the next one is used, and the answer says a part is missing.
  const failed = await ask(t, planOf({ breakdowns }), { question, sql: sql => /\[District\]/.test(sql) ? { success: false, error: 'x', code: 'X' } : data(sql) });
  assert.equal(failed.charts[0].title, 'Số trạm BTS theo nhà mạng');
  assert.equal(failed.result.status, 'PARTIAL');
});

test('a grouped main result is still the one drawn, whatever stands beside it', async t => {
  const { charts, sql, steps } = await ask(t, planOf({ groupBy: [OPERATOR], breakdowns: [{ groupBy: [DISTRICT] }] }));
  assert.equal(charts[0].title, 'Số trạm BTS theo nhà mạng');
  assert.ok(!steps.includes('V2_BREAKDOWN_LEADS'));
  assert.match(sql.find(call => /\[District\]/.test(call.args.sql)).args.sql, /TOP 10 /);
});

test('a total that cannot be read does not take the groups and the chart with it', async t => {
  const { result, charts } = await ask(t, planOf({ breakdowns: [{ groupBy: [OPERATOR] }] }), { sql: sql => /GROUP BY/.test(sql) ? data(sql) : { success: false, error: 'x', code: 'X' } });
  assert.equal(charts.length, 1);
  assert.match(result.reply, /\| Alpha \| 50 \|[^]*Chưa lấy được số tổng\./);
  assert.equal(result.status, 'PARTIAL');
});

test('a plain total still says that it has nothing to draw', async t => {
  const { result, charts } = await ask(t, planOf(), { question: 'có bao nhiêu trạm bts, vẽ biểu đồ' });
  assert.equal(charts.length, 0);
  assert.match(result.reply, /Chưa vẽ được biểu đồ/);
});

test('only a bare total gives way to its breakdown', () => {
  const lead = extra => { const contract = planOf({ breakdowns: [{ groupBy: [OPERATOR] }], ...extra }); return { led: pipeline.leadBreakdown(contract), contract }; };
  const plain = lead();
  assert.equal(plain.led, true);
  assert.deepEqual(plain.contract.sort, { by: 'measure:0', direction: 'DESC' });
  assert.equal(plain.contract.limit, undefined);
  assert.equal(lead({ breakdowns: [{ groupBy: [{ ref: 'T_Station.BuiltDate', grain: 'month' }] }] }).contract.sort, undefined, 'months keep their order');
  assert.equal(lead({ breakdowns: [{ groupBy: [OPERATOR], limit: 5 }] }).contract.limit, 5);
  for (const extra of [{ groupBy: [DISTRICT] }, { also: [{ root: 'T_Operator' }] }, { limit: 1 }, { sort: { by: 'measure:0', direction: 'DESC' } }, { analysis: 'forecast' }, { operation: 'list' },
    { breakdowns: [{ groupBy: [OPERATOR] }, { groupBy: [DISTRICT] }] }]) {
    const kept = lead(extra);
    assert.equal(kept.led, false, JSON.stringify(extra));
    assert.ok(kept.contract.breakdowns, JSON.stringify(extra));
  }
});
