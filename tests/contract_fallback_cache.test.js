'use strict';

// Phase 5.15 and 5.19: the three fallback branches after a failed contract, and the contract
// cache key that holds who may see what.
const test = require('node:test');
const assert = require('node:assert/strict');
const fallback = require('../src/backend/agent/runtime/strategies/fallback');

const flash = { id: 'flash', name: 'Flash', model: 'gemini-3-flash-preview', apiFormat: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com', supportsToolCalling: true };
const pro = { id: 'pro', name: 'Pro', model: 'gemini-3-pro-preview', apiFormat: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com', supportsToolCalling: true };
const small = { id: 'small', name: 'Small', model: 'qwen3:4b', apiFormat: 'ollama', baseUrl: 'http://localhost:11434', supportsToolCalling: true };
const tierOf = provider => require('../src/backend/llm/profiles/registry').profileOf(provider).tier;
const allowAll = (primary, providers) => ({ candidates: providers.map(item => ({ id: item.id, excluded: null })) });
const budget = (used, max = 9) => ({ modelCalls: used, maxModelCalls: max });
const contractFailure = { failedAt: 'contract', code: 'V2_CONTRACT_INVALID' };

test('a failed contract goes to a stronger allowed model once, else clarify', () => {
  const weak = tierOf(small), strong = tierOf(pro);
  assert.ok(fallback.TIER_RANK[strong] < fallback.TIER_RANK[weak], `fixture tiers ${weak} → ${strong}`);
  const up = fallback.decide({ failure: contractFailure, current: small, candidates: [small, pro], budget: budget(2), route: allowAll });
  assert.deepEqual([up.branch, up.provider.id, up.fromTier, up.toTier], ['stronger_model', 'pro', weak, strong]);
  const denied = fallback.decide({ failure: contractFailure, current: small, candidates: [small, pro], budget: budget(2),
    route: () => ({ candidates: [{ id: 'small', excluded: null }, { id: 'pro', excluded: { rule: 'data_policy' } }] }) });
  assert.notEqual(denied.branch, 'stronger_model', 'the data policy forbids sending to that model');
  const again = fallback.decide({ failure: contractFailure, current: small, candidates: [small, pro], budget: budget(2), route: allowAll, tried: new Set(['stronger_model']) });
  assert.notEqual(again.branch, 'stronger_model', 'only once');
  assert.equal(fallback.decide({ failure: contractFailure, current: small, candidates: [small, pro], budget: budget(8), route: allowAll }).branch, 'clarify', 'no calls left for another plan');
  // 22/12/2026: a T1 model no longer goes to the tool loop (3 of 44 such questions were answered, for 40 % of the input tokens).
  assert.equal(fallback.decide({ failure: contractFailure, current: pro, candidates: [pro], budget: budget(2), route: allowAll }).branch, 'clarify');
  assert.equal(fallback.decide({ failure: contractFailure, current: small, candidates: [small], budget: budget(1), route: allowAll }).branch, 'clarify');
});

test('failures that are not about the contract keep today\'s tool loop', () => {
  for (const failure of [{ failedAt: null, code: 'V2_SCHEMA_EMPTY' }, { failedAt: null, code: 'EREQUEST' }, { failedAt: null, code: 'V2_ERROR' }])
    assert.equal(fallback.decide({ failure, current: small, candidates: [small, pro], budget: budget(1), route: allowAll }).branch, 'tool_loop', failure.code);
});

test('the clarification says what was understood and asks for the missing parts', () => {
  const text = fallback.clarifyReply({ question: 'trạm', contract: { root: 'T_BTS', operation: 'aggregate' } });
  assert.match(text, /^Mình hiểu là bạn cần số tổng hợp, nhưng chưa chuyển được/);
  assert.doesNotMatch(text, /T_BTS/, 'a failed contract\'s table is not named');
  assert.match(text, /kỳ thời gian và điều kiện lọc/);
  assert.match(fallback.clarifyReply({ question: 'x', contract: null }), /^Mình chưa chuyển được câu hỏi này/);
});

test('contract cache key: the same prompt under different access gives different keys', async t => {
  const pipeline = require('../src/backend/agent/pipeline/contract_pipeline');
  const governance = require('../src/backend/governance/context');
  const savedCache = process.env.V2_CONTRACT_CACHE;
  process.env.V2_CONTRACT_CACHE = 'on';
  t.after(() => { savedCache === undefined ? delete process.env.V2_CONTRACT_CACHE : process.env.V2_CONTRACT_CACHE = savedCache; });
  const catalog = { dbSourceId: 'db-1', tables: new Map([['T_BTS', {}], ['T_SITE', {}]]) };
  const messages = [{ role: 'system', content: 'rules' }, { role: 'user', content: 'QUESTION: có bao nhiêu trạm' }];
  const keyAs = principal => governance.run(async () => {
    if (principal) governance.setPrincipal(principal);
    return pipeline.contractCache.key('model-a', messages, pipeline.cacheScope(catalog));
  });
  const engineers = await keyAs({ subject: 'u1', functionGroups: ['eng'], grants: null, channel: 'chat' });
  const sameAccess = await keyAs({ subject: 'u2', functionGroups: ['eng'], grants: null, channel: 'chat' });
  const finance = await keyAs({ subject: 'u3', functionGroups: ['finance'], grants: null, channel: 'chat' });
  assert.equal(engineers, sameAccess, 'people with the same access share entries (no user id in the key)');
  assert.notEqual(engineers, finance);
  const otherTables = await governance.run(async () => {
    governance.setPrincipal({ subject: 'u1', functionGroups: ['eng'], grants: null, channel: 'chat' });
    return pipeline.contractCache.key('model-a', messages, pipeline.cacheScope({ ...catalog, tables: new Map([['T_BTS', {}]]) }));
  });
  assert.notEqual(engineers, otherTables, 'a different table package');
  process.env.V2_CONTRACT_CACHE_SCOPE = 'off';
  t.after(() => { delete process.env.V2_CONTRACT_CACHE_SCOPE; });
  assert.equal(pipeline.cacheScope(catalog), null);
  assert.equal(pipeline.contractCache.key('model-a', messages, null), pipeline.contractCache.key('model-a', messages));
});

test('5.14: independent queries run together (at most 3), recorded in order', async () => {
  const { runIndependent } = require('../src/backend/agent/pipeline/parallel_sql');
  const delays = [30, 5, 20, 1];
  let running = 0, peak = 0;
  const started = [];
  const run = async query => { started.push(query); running++; peak = Math.max(peak, running); await new Promise(resolve => setTimeout(resolve, delays[query])); running--;
    if (query === 2) throw Object.assign(new Error('boom'), { code: 'SQL_TIMEOUT' });
    return { success: true, query }; };
  const recorded = [];
  const record = async (query, execution) => { recorded.push(query); return { query, ok: execution.success, code: execution.code || null }; };
  let reported = 0;
  const results = await runIndependent([0, 1, 2, 3], run, record, { onParallel: count => { reported = count; } });
  assert.equal(peak, 3, 'at most 3 at a time');
  assert.deepEqual(recorded, [0, 1, 2, 3], 'recorded in the queries\' order');
  assert.deepEqual(results.map(item => [item.query, item.ok, item.code]), [[0, true, null], [1, true, null], [2, false, 'SQL_TIMEOUT'], [3, true, null]]);
  assert.equal(reported, 4);
  peak = 0;
  await runIndependent([1], run, record);
  assert.equal(peak, 1, 'one query runs alone');
});

test('fallback policy through the harness: a failed contract on a weak model ends in a clarification, not the tool loop', async t => {
  process.env.HARNESS_PIPELINE = 'v2';
  t.after(() => { delete process.env.HARNESS_PIPELINE; });
  const table = { tableId: 's::T', tableName: 'T', schemaName: 'dbo', dbSourceId: 's', isActive: true, columns: [{ columnName: 'ID', dataType: 'INT', isPrimaryKey: true }] };
  t.mock.method(require('../src/backend/services/dictionary_service'), 'getGroupedTables', () => [table]);
  t.mock.method(require('../src/backend/services/relationship_service'), 'verifiedRelationships', () => []);
  const Harness = require('../src/backend/agent/harness/guarded_agent_harness');
  const Base = require('../src/backend/agent/tools/base_tool');
  const Manager = require('../src/backend/agent/tools/tool_manager');
  const manager = new Manager();
  for (const name of ['search_schema', 'execute_sql_query']) {
    const tool = new Base({ name, description: name, parameters: { type: 'object' } });
    tool.run = async () => ({ mode: 'data', dbSourceId: 's', selectedTables: ['T'], tableDirectory: [{ tableName: 'T' }], intentCatalog: [], tables: [] });
    manager.registerTool(tool);
  }
  const stages = [];
  const harness = new Harness({ toolManager: manager, dispatch: async (_provider, _messages, definitions) => {
    const name = definitions[0]?.function?.name || null;
    stages.push(name);
    if (name === 'plan_query') return { tool_calls: [{ id: '1', type: 'function', function: { name, arguments: JSON.stringify({ kind: 'data', root: 'Missing', operation: 'aggregate', measures: [{ ref: '*', aggregation: 'COUNT' }] }) } }] };
    return { content: 'Không đủ dữ liệu.' };
  } });
  const result = await harness.run({ userMessage: 'Có bao nhiêu bản ghi?', provider: { id: 'p', model: 'qwen3:4b', apiFormat: 'ollama', baseUrl: 'http://localhost:11434', supportsToolCalling: true },
    enabledToolNames: ['search_schema', 'execute_sql_query'], context: { governedController: true, lockProvider: true, dbSourceId: 's',
      session: { id: 's1', accountId: 'a1' }, requestPlan: { outputs: { data: true } }, resolutionContext: { candidates: [], recent: [], turns: [] } } });
  const branch = result.trace.steps.find(step => step.type === 'V2_FALLBACK_BRANCH');
  assert.deepEqual([branch.fallbackReason, branch.failedAt], ['clarify', 'contract']);
  assert.equal(result.disposition, 'clarify');
  assert.match(result.replyText, /chưa chuyển được câu hỏi này thành truy vấn chắc chắn đúng/);
  assert.doesNotMatch(result.replyText, /Missing/);
  assert.deepEqual(stages.filter(Boolean).filter(name => name !== 'plan_query'), [], 'no tool-loop model calls');
  assert.equal(result.trace.v2Attempt.fallbackReason, 'clarify');
});

test('5.16: CONTRACT_SCHEMA=dynamic lists the tables the model may choose; off by default', t => {
  const { dynamicDefinition, tableNames } = require('../src/backend/agent/pipeline/contract_schema');
  const base = { type: 'function', function: { name: 'plan_query', description: 'd', parameters: { type: 'object', properties: {
    root: { type: 'string', maxLength: 128 }, also: { type: 'array', items: { type: 'object', properties: { root: { type: 'string' } } } } } } } };
  const catalog = { tables: new Map([['t_bts', { tableName: 'T_BTS' }], ['t_site', { tableName: 'T_Site' }]]) };
  const directory = [{ tableName: 'T_BTS' }, { tableName: 'T_Province', entity: 'Tỉnh' }];
  delete process.env.CONTRACT_SCHEMA;
  assert.equal(dynamicDefinition(base, { catalog, directory }), base);
  process.env.CONTRACT_SCHEMA = 'dynamic';
  t.after(() => { delete process.env.CONTRACT_SCHEMA; });
  const dynamic = dynamicDefinition(base, { catalog, directory });
  assert.deepEqual(dynamic.function.parameters.properties.root, { type: 'string', enum: ['T_BTS', 'T_Site', 'T_Province'] }, 'catalog tables and OTHER TABLES, no duplicates');
  assert.deepEqual(dynamic.function.parameters.properties.also.items.properties.root.enum, ['T_BTS', 'T_Site', 'T_Province']);
  assert.deepEqual(base.function.parameters.properties.root, { type: 'string', maxLength: 128 }, 'the static schema is not changed');
  assert.equal(dynamicDefinition(base, { catalog, directory, maxEnum: 2 }), base, 'too many names: no enum');
  assert.equal(dynamicDefinition(base, { catalog: { tables: new Map() } }), base);
  assert.deepEqual(tableNames(catalog, [{ tableName: 't_bts' }]), ['T_BTS', 'T_Site']);
});

test('5.17: the two-stage contract chooses the table, then plans over that part of the catalog', async t => {
  const stepwise = require('../src/backend/agent/runtime/strategies/stepwise');
  const catalogApi = require('../src/backend/agent/pipeline/query_catalog');
  const entry = (name, label, columns) => ({ tableName: name, label, defaults: [], columns: new Map(columns.map(column => [column.toLowerCase(), { name: column, type: 'INT' }])), rules: [] });
  const catalog = { tables: new Map([['t_bts', entry('T_BTS', 'Trạm BTS', ['ID', 'ProvinceID'])], ['t_province', entry('T_Province', 'Tỉnh', ['ID', 'Name'])],
    ['t_invoice', entry('T_Invoice', 'Hóa đơn', ['ID', 'Amount'])]]),
    relations: [{ fromTable: 'T_BTS', toTable: 'T_Province', pairs: [{ source: 'ProvinceID', target: 'ID' }] }], metrics: [] };
  const definition = { type: 'function', function: { name: 'plan_query', description: 'd', parameters: { type: 'object', properties: { kind: {}, root: { type: 'string' } } } } };
  const messages = [{ role: 'system', content: 'RULES' }, { role: 'user', content: `TODAY: 2026-12-20\nCATALOG:\n${catalogApi.describe(catalog)}\nQUESTION: có bao nhiêu trạm` }];
  delete process.env.CONTRACT_SCHEMA;
  delete process.env.CONTRACT_STAGED_TIERS;
  assert.equal(stepwise.applies({ model: 'qwen3:4b', apiFormat: 'ollama', baseUrl: 'http://localhost:11434' }), false, 'off by default');
  process.env.CONTRACT_SCHEMA = 'staged';
  t.after(() => { delete process.env.CONTRACT_SCHEMA; delete process.env.CONTRACT_STAGED_TIERS; });
  assert.equal(stepwise.applies({ model: 'gemini-3-pro-preview', apiFormat: 'gemini' }), false, 'T1 keeps one stage');
  process.env.CONTRACT_STAGED_TIERS = 'all';
  assert.equal(stepwise.applies({ model: 'gemini-3-pro-preview', apiFormat: 'gemini' }), true);
  const calls = [];
  const answers = [{ tool_calls: [{ id: 'a', function: { name: 'plan_query_stage_a', arguments: '{"kind":"data","root":"T_BTS","operation":"aggregate"}' } }] }, { tool_calls: [{ id: 'b', function: { name: 'plan_query', arguments: '{"kind":"data","root":"T_BTS"}' } }] }];
  const dispatch = async (definitions, input) => { calls.push({ definitions, input }); return answers.shift(); };
  const steps = [];
  const response = await stepwise.run({ dispatch, definition, messages, catalog, directory: [{ tableName: 'T_Other' }], question: 'có bao nhiêu trạm', today: '2026-12-20', step: (type, data) => steps.push({ type, ...data }) });
  assert.equal(response.tool_calls[0].id, 'b');
  assert.deepEqual(calls[0].definitions[0].function.parameters.properties.root.enum, ['T_BTS', 'T_Province', 'T_Invoice', 'T_Other']);
  assert.match(calls[0].input[1].content, /TABLES:\n  T_BTS — Trạm BTS\n/);
  assert.doesNotMatch(calls[0].input[1].content, /CATALOG/, 'stage A sees the table list only');
  const second = calls[1].input.at(-1).content;
  assert.match(second, /CHOSEN \(stage A\): root=T_BTS, operation=aggregate/);
  assert.match(second, /TABLE T_BTS/); assert.match(second, /TABLE T_Province/);
  assert.doesNotMatch(second, /TABLE T_Invoice/, 'a table the chosen one does not reach is left out');
  assert.deepEqual(calls[1].definitions[0].function.parameters.properties.root.enum, ['T_BTS']);
  assert.equal(calls[1].input[1].role, 'system');
  assert.deepEqual(steps[0], { type: 'V2_STAGED', used: true, root: 'T_BTS', operation: 'aggregate', tables: 2, of: 3 });
  for (const [answer, reason] of [['{"kind":"chat"}', 'kind_chat'], ['{"kind":"data","root":"T_Other"}', 'root_outside_catalog'], ['{"kind":"data","root":"Nope"}', 'stage_a_invalid']]) {
    const log = [];
    const none = await stepwise.run({ dispatch: async () => ({ tool_calls: [{ id: 'x', function: { name: 'plan_query_stage_a', arguments: answer } }] }), definition, messages, catalog,
      directory: [{ tableName: 'T_Other' }], question: 'q', today: '2026-12-20', step: (type, data) => log.push(data) });
    assert.equal(none, null, reason);
    assert.equal(log[0].reason, reason);
  }
});
