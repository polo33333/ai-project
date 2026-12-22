'use strict';
// "tháng này có giấy phép nào mới": a period relative to today must limit a date column. A contract
// that drops it (a plain list of every licence) is sent back for repair instead of being answered.
const test = require('node:test');
process.env.V2_DATA_LOOKUP = 'off'; // looking words up in the data is tested in data_lookup.test.js
const assert = require('node:assert/strict');
const requestTime = require('../src/backend/services/request_time');
const catalogApi = require('../src/backend/agent/pipeline/query_catalog');
const { compile } = require('../src/backend/agent/pipeline/query_compiler');

const column = (columnName, dataType, displayName = '', isPrimaryKey = false) => ({ columnName, dataType, displayName, isPrimaryKey });
const tables = [{ tableId: 's::T_RadioLicense', tableName: 'T_RadioLicense', schemaName: 'dbo', dbSourceId: 's', isActive: true,
  columns: [column('RadioLicenseID', 'INT', 'ID giấy phép', true), column('LicenseNo', 'NVARCHAR', 'Số giấy phép'),
    column('ShipName', 'NVARCHAR', 'Tên tàu'), column('LicenseDate', 'DATETIME', 'Ngày cấp giấy phép')] }];
const build = () => catalogApi.build({ dbSourceId: 's', tableDirectory: [{ tableName: 'T_RadioLicense' }], selectedTables: ['T_RadioLicense'] },
  { dictionary: { getGroupedTables: () => tables }, relationships: { verifiedRelationships: () => [] }, policy: [], metrics: [] });
const QUESTION = 'tháng này có Giấy phép đài tàu cá nào mới ko';
const NOW = new Date('2026-12-01T03:00:00Z');

test('a period relative to today is told apart from "sắp hết hạn" and explicit dates', () => {
  assert.equal(requestTime.create(QUESTION, NOW).periodScoped, true);
  assert.equal(requestTime.create('tuần trước có bao nhiêu trạm mới', NOW).periodScoped, true);
  assert.equal(requestTime.create('3 tháng gần đây cấp bao nhiêu giấy phép', NOW).periodScoped, true);
  assert.equal(requestTime.create('giấy phép sắp hết hạn', NOW).periodScoped, false);
  assert.equal(requestTime.create('giấy phép cấp tháng 2026-07', NOW).periodScoped, false);
  assert.equal(requestTime.create('danh sách giấy phép đài tàu', NOW).periodScoped, false);
});

test('the compiler reports whether a date column limits the rows', () => {
  const catalog = build();
  const plain = compile({ root: 'T_RadioLicense', operation: 'list' }, catalog, { question: QUESTION, today: '2026-12-01' });
  assert.equal(plain.dateFiltered, false);
  const period = compile({ root: 'T_RadioLicense', operation: 'list', filters: [{ ref: 'T_RadioLicense.LicenseDate', operator: 'period', value: '2026-12', evidence: 'tháng này' }] },
    catalog, { question: QUESTION, today: '2026-12-01' });
  assert.equal(period.dateFiltered, true);
  assert.match(period.sql, /t0\.\[LicenseDate\] >= '2026-12-01' AND t0\.\[LicenseDate\] < '2027-01-01'/);
  const bound = compile({ root: 'T_RadioLicense', operation: 'list', filters: [{ ref: 'T_RadioLicense.LicenseDate', operator: 'gte', value: '2026-12-01', evidence: 'tháng này' }] },
    catalog, { question: QUESTION, today: '2026-12-01' });
  assert.equal(bound.dateFiltered, true);
});

// One v2 request; the planner answers with the contracts in turn.
async function runV2(t, contracts) {
  process.env.HARNESS_PIPELINE = 'v2';
  process.env.V2_CONTRACT_CACHE = 'off';
  t.after(() => { delete process.env.HARNESS_PIPELINE; delete process.env.V2_CONTRACT_CACHE; });
  t.mock.method(require('../src/backend/services/dictionary_service'), 'getGroupedTables', () => tables);
  t.mock.method(require('../src/backend/services/relationship_service'), 'verifiedRelationships', () => []);
  t.mock.method(require('../src/backend/governance/metrics'), 'list', () => []);
  const Harness = require('../src/backend/agent/harness/guarded_agent_harness');
  const Base = require('../src/backend/agent/tools/base_tool');
  const Manager = require('../src/backend/agent/tools/tool_manager');
  const manager = new Manager(), queries = [], prompts = [];
  const register = (name, handler) => { const tool = new Base({ name, description: name, parameters: { type: 'object' } }); tool.run = handler; manager.registerTool(tool); };
  register('search_schema', async () => ({ mode: 'data', dbSourceId: 's', selectedTables: ['T_RadioLicense'],
    tableDirectory: [{ tableName: 'T_RadioLicense' }], intentCatalog: [], tables: [] }));
  register('execute_sql_query', async args => { queries.push(args.sql); return { sql: args.sql, rows: [] }; });
  let call = 0;
  const harness = new Harness({ toolManager: manager, dispatch: async (_provider, messages, definitions) => {
    if (definitions[0]?.function?.name !== 'plan_query') return { content: 'ok' };
    prompts.push(messages.at(-1).content);
    const contract = contracts[Math.min(call++, contracts.length - 1)];
    return { tool_calls: [{ id: String(call), type: 'function', function: { name: 'plan_query', arguments: JSON.stringify(contract) } }] };
  } });
  t.mock.timers.enable({ apis: ['Date'], now: NOW.getTime() });
  const result = await harness.run({ userMessage: QUESTION, provider: { id: 'p', supportsToolCalling: true },
    enabledToolNames: ['search_schema', 'execute_sql_query'], context: { governedController: true, lockProvider: true, dbSourceId: 's', requestPlan: { outputs: { data: true } } } });
  return { result, queries, prompts };
}

test('v2 sends back a contract that drops "tháng này" and runs the repaired one with the month filter', async t => {
  const dropped = { kind: 'data', root: 'T_RadioLicense', operation: 'list', ignoredTerms: ['tàu cá'] };
  const repaired = { ...dropped, filters: [{ ref: 'T_RadioLicense.LicenseDate', operator: 'period', value: '2026-12', evidence: 'tháng này' }] };
  const { result, queries, prompts } = await runV2(t, [dropped, repaired]);
  const rejected = result.trace.steps.find(step => step.type === 'V2_CONTRACT_REJECTED');
  assert.equal(rejected?.code, 'V2_CRITERION_DROPPED');
  assert.equal(prompts.length, 2);
  assert.equal(queries.length, 1, 'the unfiltered list never runs');
  assert.match(queries[0], /t0\.\[LicenseDate\] >= '2026-12-01' AND t0\.\[LicenseDate\] < '2027-01-01'/);
});
