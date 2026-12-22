'use strict';

// 22/12/2026: mistakes the backend corrects without a second model call, spoken Vietnamese
// periods, follow-up filters, and stopping early when the SQL source or the model is down.
const test = require('node:test');
const assert = require('node:assert/strict');
const root = '../src/backend/';
const pipeline = require(`${root}agent/pipeline/contract_pipeline`);
const requestTime = require(`${root}services/request_time`);
const catalogApi = require(`${root}agent/pipeline/query_catalog`);

const NOW = new Date('2026-12-22T03:00:00Z');   // Tuesday 22/12/2026, 10:00 in Vietnam
const column = (columnName, dataType, displayName = '', isPrimaryKey = false) => ({ columnName, dataType, displayName, isPrimaryKey });
const licence = (name, entity) => ({ tableId: `s::${name}`, tableName: name, schemaName: 'dbo', dbSourceId: 's', isActive: true, semanticModel: { entity, summaryFields: ['LicenseNo'] },
  columns: [column('ID', 'INT', 'ID', true), column('LicenseNo', 'NVARCHAR', 'Số giấy phép'), column('LicenseDate', 'DATETIME', 'Ngày cấp giấy phép'), column('CreatedDate', 'DATETIME', 'Ngày tạo'), column('OrganizationID', 'INT', 'ID doanh nghiệp')] });
const tables = [licence('T_Telecom', 'Giấy phép viễn thông'), licence('T_Postal', 'Giấy phép bưu chính'), licence('T_Radio', 'Giấy phép đài tàu'),
  { tableId: 's::T_Org', tableName: 'T_Org', schemaName: 'dbo', dbSourceId: 's', isActive: true, semanticModel: { entity: 'Doanh nghiệp' },
    columns: [column('OrganizationID', 'INT', 'ID', true), column('Name', 'NVARCHAR', 'Tên doanh nghiệp'), column('MNO', 'NVARCHAR', 'Nhà mạng'), column('ParentID', 'INT', 'Đơn vị cha')] },
  { tableId: 's::T_BTS', tableName: 'T_BTS', schemaName: 'dbo', dbSourceId: 's', isActive: true, semanticModel: { entity: 'Trạm BTS' },
    columns: [column('BTSID', 'INT', 'ID', true), column('Code', 'NVARCHAR', 'Mã trạm'), column('OrganizationID', 'INT', 'ID doanh nghiệp'), column('Height', 'FLOAT', 'Độ cao')] },
  { tableId: 's::T_Tech', tableName: 'T_Tech', schemaName: 'dbo', dbSourceId: 's', isActive: true, semanticModel: { entity: 'Công nghệ của trạm' },
    columns: [column('TechID', 'INT', 'ID', true), column('BTSID', 'INT', 'ID trạm'), column('Tech', 'NVARCHAR', 'Công nghệ')] }];
const relation = (sourceTable, sourceColumn, targetTable, targetColumn, displayColumn = '', businessRole = '') => ({ id: `${sourceTable}.${sourceColumn}`, revision: 1, sourceTable, targetTable,
  sourceTableId: `s::${sourceTable}`, targetTableId: `s::${targetTable}`, columnPairs: [{ sourceColumn, targetColumn }], cardinality: 'many-to-one', displayColumn, businessRole });
const relations = [...['T_Telecom', 'T_Postal', 'T_Radio', 'T_BTS'].map(name => relation(name, 'OrganizationID', 'T_Org', 'OrganizationID', 'Name', 'Doanh nghiệp')),
  relation('T_Tech', 'BTSID', 'T_BTS', 'BTSID', 'Code', 'Trạm'), relation('T_Org', 'ParentID', 'T_Org', 'OrganizationID', 'Name', 'Đơn vị cha')];
const directory = tables.map(table => ({ tableName: table.tableName, entity: table.semanticModel.entity }));
const catalogOf = names => catalogApi.build({ dbSourceId: 's', tableDirectory: directory, selectedTables: names },
  { dictionary: { getGroupedTables: () => tables }, relationships: { verifiedRelationships: () => relations }, policy: [], metrics: [] });
const answer = contract => ({ tool_calls: [{ id: '1', type: 'function', function: { name: 'plan_query', arguments: typeof contract === 'string' ? contract : JSON.stringify(contract) } }] });
const count = { ref: '*', aggregation: 'COUNT' };

// One question through the pipeline. contracts: the model's answers in turn; sql: (text) → execution.
async function ask(t, { question, contracts, selected = ['T_Telecom'], sql = () => ({ success: true, result: { rows: [{ 'Số bản ghi': 3 }] } }), turns = [], cache = 'off', lookup = 'off' }) {
  // Looking the question's words up in the data has its own tests (data_lookup.test.js).
  const savedLookup = process.env.V2_DATA_LOOKUP;
  process.env.V2_DATA_LOOKUP = lookup;
  t.after(() => { savedLookup === undefined ? delete process.env.V2_DATA_LOOKUP : process.env.V2_DATA_LOOKUP = savedLookup; });
  const saved = process.env.V2_CONTRACT_CACHE;
  process.env.V2_CONTRACT_CACHE = cache;
  t.after(() => { saved === undefined ? delete process.env.V2_CONTRACT_CACHE : process.env.V2_CONTRACT_CACHE = saved; });
  if (!ask.mocked?.has(t)) {
    (ask.mocked ||= new WeakSet()).add(t);
    t.mock.method(require(`${root}services/dictionary_service`), 'getGroupedTables', () => tables);
    t.mock.method(require(`${root}services/relationship_service`), 'verifiedRelationships', () => relations);
    t.mock.method(require(`${root}governance/metrics`), 'list', () => []);
    t.mock.method(require(`${root}knowledge/rag/signal`), 'documentSignal', async () => ({ strength: 'none' }));
    t.mock.method(require(`${root}knowledge/rag/signal`), 'routableDocuments', () => []);
  }
  require(`${root}agent/pipeline/coverage`).cache.clear();
  const pending = [...contracts], stages = [], prompts = [], queries = [], toolCalls = [], trace = { steps: [] };
  const toolManager = { executeTool: async (name, args) => {
    if (name === 'search_schema') return { success: true, result: { mode: 'data', dbSourceId: 's', selectedTables: selected, tableDirectory: directory, intentCatalog: [], tables: [] } };
    queries.push(args.sql);
    return sql(args.sql);
  } };
  const result = await pipeline.run({ question, plan: { outputs: { data: true } }, context: { session: {}, resolutionContext: { turns, recent: [], candidates: [] } }, trace, toolCalls, toolManager,
    dispatch: async (_definitions, messages, stage) => { stages.push(stage); prompts.push(messages.map(message => message.content).join('\n')); return stage.startsWith('v2_contract') ? answer(pending.shift()) : { content: '' }; },
    requestTime: requestTime.create(question, NOW), conversation: [],
    toolContext: { allowedToolNames: ['search_schema', 'execute_sql_query'], dbSourceId: 's', modelDestination: { id: 'cloud', local: false } } });
  const main = queries.filter(text => !/GROUP BY/.test(text));
  return { result, toolCalls, stages: stages.filter(stage => stage.startsWith('v2_contract')), prompts, queries: main, steps: trace.steps, has: type => trace.steps.some(step => step.type === type) };
}

test('form mistakes of a contract are corrected without asking the model again', () => {
  const decoded = value => pipeline.decode(answer(value));
  const good = { kind: 'data', root: 'T_BTS', operation: 'aggregate', measures: [count] };
  assert.deepEqual(decoded({ plan_query: good }), good, 'wrapped in one more object');
  assert.deepEqual(decoded({ ...good, operation: 'aggregate2', operation_type: 'aggregate' }), good);
  assert.deepEqual(decoded({ ...good, 'мыш': null, 'лке': 'plan_query' }), good, 'stray keys seen from the live model');
  assert.deepEqual(decoded({ '"kind': 'data', root: 'T_BTS', operation: 'aggregate', measures: [{ ref: '*', aggregation: 'count' }] }), good);
  assert.deepEqual(decoded({ ...good, filters: [{ ref: 'T_BTS.Code', operator: 'eq', value: 'A1', evidence: 'A1', InExed: true }] }).filters, [{ ref: 'T_BTS.Code', operator: 'eq', value: 'A1', evidence: 'A1' }]);
});

// Live 22/12: right after a question over seven license types, "chia trạm BTS theo công nghệ của Viettel"
// lost its lookup table and its example, and the correct contract was rejected twice.
test('the tables of the previous question do not push out the lookups of this one', () => {
  const many = Array.from({ length: 9 }, (_, index) => licence(`T_Old${index}`, `Giấy phép ${index}`)), all = [...tables, ...many];
  const catalog = catalogApi.build({ dbSourceId: 's', tableDirectory: all.map(table => ({ tableName: table.tableName })), selectedTables: ['T_Tech', 'T_BTS'] },
    { include: many.map(table => table.tableName), dictionary: { getGroupedTables: () => all }, relationships: { verifiedRelationships: () => relations }, policy: [], metrics: [] });
  assert.ok(catalogApi.table(catalog, 'T_Org'));
  assert.equal(catalog.tables.size, 12);
  assert.equal(catalogApi.foreignKey(catalog, 'T_BTS', 'OrganizationID').toTable, 'T_Org');
});

test('a right path to a table that was not loaded is checked again without asking the model', async t => {
  for (const ref of ['T_Tech.BTSID->OrganizationID->MNO', 'T_Tech.BTSID->T_BTS.OrganizationID->T_Org.MNO']) {
    const { result, stages, queries, has } = await ask(t, { question: 'chia trạm BTS theo công nghệ của Viettel', selected: ['T_Tech'],
      contracts: [{ kind: 'data', root: 'T_Tech', operation: 'aggregate', measures: [count], groupBy: [{ ref: 'T_Tech.Tech' }], filters: [{ ref, operator: 'eq', value: 'Viettel', evidence: 'Viettel' }] }] });
    assert.equal(result.fallback, undefined, ref);
    assert.deepEqual(stages, ['v2_contract']);
    assert.ok(has('V2_CATALOG_EXTENDED') && !has('V2_CONTRACT_REJECTED'));
    assert.ok(queries.length === 0 || queries.every(text => /T_Org/.test(text)));
  }
});

test('a path that leads nowhere is still refused', async t => {
  const wrong = { kind: 'data', root: 'T_Tech', operation: 'aggregate', measures: [count], filters: [{ ref: 'T_Tech.Tech->Name', operator: 'eq', value: 'Viettel', evidence: 'Viettel' }] };
  const { result, stages, has } = await ask(t, { question: 'chia trạm BTS theo công nghệ của Viettel', selected: ['T_Tech'], contracts: [wrong, wrong] });
  assert.equal(result.fallback, 'V2_LOOKUP_UNKNOWN');
  assert.equal(stages.length, 2);
  assert.ok(!has('V2_CATALOG_EXTENDED'));
});

// Live 22/12: "tương tự cho nhà mạng viettek". The model wrote Viettel, the grounding check refused it, and
// the repair call (16.6 s) put the wrong spelling back: no rows, and a stiff answer about a missing chart.
const OPERATORS = ['Viettel', 'Mobifone', 'Vinaphone'];
const byOperator = (value, evidence, extra = {}) => ({ kind: 'data', root: 'T_BTS', operation: 'aggregate', measures: [{ ...count, label: 'Số trạm BTS' }],
  filters: [{ ref: 'T_BTS.OrganizationID->T_Org.MNO', operator: 'eq', value, evidence }], ...extra });
const operatorSql = (rows, values = OPERATORS) => text => ({ success: true, result: { rows: /AS \[v\]/.test(text)
  ? (/LIKE/.test(text) ? values.filter(value => text.toLowerCase().includes(`'%${value.toLowerCase()}%'`)) : values).map(v => ({ v }))
  : values.some(value => text.includes(`= N'${value}'`)) ? rows : /GROUP BY/.test(text) ? [] : [{ 'Số trạm BTS': 0 }] } });

test('a name the model corrected is checked in the data, not sent back to the model', async t => {
  for (const evidence of ['viettek', 'nhà mạng viettek', 'Viettel']) {
    const { result, stages, has } = await ask(t, { question: 'có bao nhiêu trạm BTS của nhà mạng viettek', selected: ['T_BTS'], contracts: [byOperator('Viettel', evidence)], sql: operatorSql([{ 'Số trạm BTS': 9444 }]) });
    assert.deepEqual(stages, ['v2_contract'], evidence);
    assert.ok(has('V2_VALUE_RESOLVED') && !has('V2_CONTRACT_REJECTED'));
    assert.equal(result.status, 'SUCCESS');
    assert.equal(result.reply.split('\n')[0], 'Mình hiểu “viettek” là **Viettel**.');
    assert.match(result.reply, /9\.444/);
    assert.ok(!/viettek/.test(JSON.stringify(result.suggestions || [])), 'the next questions use the right name');
  }
});

test('a name kept as typed is matched after the empty result', async t => {
  const { result, stages } = await ask(t, { question: 'có bao nhiêu trạm BTS của nhà mạng viettek', selected: ['T_BTS'], contracts: [byOperator('viettek', 'viettek')], sql: operatorSql([{ 'Số trạm BTS': 9444 }]) });
  assert.equal(stages.length, 1);
  assert.match(result.reply, /^Mình hiểu “viettek” là \*\*Viettel\*\*\.\n\nSố trạm BTS của nhà mạng Viettel là \*\*9\.444\*\*\./);
});

test('several names in one filter: only the wrong one is corrected', async t => {
  const contract = byOperator('', 'viettek và mobifone');
  contract.filters = [{ ref: contract.filters[0].ref, operator: 'in', values: ['Viettel', 'Mobifone'], evidence: 'viettek và mobifone' }];
  const { result, queries } = await ask(t, { question: 'số trạm BTS của viettek và mobifone', selected: ['T_BTS'], contracts: [contract],
    sql: text => /AS \[v\]/.test(text) ? { success: true, result: { rows: OPERATORS.map(v => ({ v })) } } : { success: true, result: { rows: [{ 'Số trạm BTS': 5 }] } } });
  assert.match(result.reply, /^Mình hiểu “viettek” là \*\*Viettel\*\*\.\n/);
  assert.ok(queries.some(text => /IN \(N'Viettel', N'Mobifone'\)/.test(text)));
});

test('a name the model changed although the data holds it as typed is refused', async t => {
  const values = ['Tân Hưng Phát', 'Tân Hưng Phúc'];
  const wrong = byOperator('Tân Hưng Phát', 'Tân Hưng Phúc');
  const { stages, has } = await ask(t, { question: 'có bao nhiêu trạm BTS của Tân Hưng Phúc', selected: ['T_BTS'], contracts: [wrong, byOperator('Tân Hưng Phúc', 'Tân Hưng Phúc')], sql: operatorSql([{ 'Số trạm BTS': 1 }], values) });
  assert.equal(stages.length, 2);
  assert.ok(has('V2_CONTRACT_REJECTED') && !has('V2_VALUE_RESOLVED'));
});

test('an uncertain name is asked with a button that repeats the question', async t => {
  for (const value of ['Tân Định', 'Tân Bình']) {
    const { result, stages } = await ask(t, { question: 'có bao nhiêu trạm BTS của Tân Định', selected: ['T_BTS'], contracts: [byOperator(value, 'Tân Định')], sql: operatorSql([], ['Tân Bình', 'Phú Nhuận']) });
    assert.equal(stages.length, 1);
    assert.equal(result.status, 'CLARIFY');
    assert.equal(result.reply, 'Mình chưa tìm thấy “Tân Định” trong dữ liệu. Ý bạn là **Tân Bình** phải không?');
    assert.deepEqual(result.suggestions.map(item => item.prompt), ['có bao nhiêu trạm BTS của Tân Bình']);
  }
});

// Live 22/12: "đúng rồi" after "Ý bạn là CÔNG TY … phải không?" was answered with a greeting. The model reads
// the reply (these tests script its decision); the code applies it.
const askedTurn = (extra = {}) => ({ question: 'có bao nhiêu trạm BTS của Tân Định hôm qua', status: 'PARTIAL', dbSourceId: 's', reply: 'Ý bạn là **Tân Bình** phải không?', result: null,
  contract: byOperator('Tân Định', 'Tân Định'), ask: { question: 'có bao nhiêu trạm BTS của Tân Định', typed: 'Tân Định', value: 'Tân Định', choices: ['Tân Bình', 'Tân Bính'] }, ...extra });

test('a turn that asks about a name keeps the question and its options', async t => {
  const { result } = await ask(t, { question: 'có bao nhiêu trạm BTS của Tân Định', selected: ['T_BTS'], contracts: [byOperator('Tân Bình', 'Tân Định')], sql: operatorSql([], ['Tân Bình', 'Phú Nhuận']) });
  assert.deepEqual(result.ask, { question: 'có bao nhiêu trạm BTS của Tân Định', typed: 'Tân Định', value: 'Tân Bình', choices: ['Tân Bình'] });
});

test('a reply the model reads as accepting runs the earlier request, however it is worded', async t => {
  for (const question of ['đúng rồi', 'ờ nó đó bạn', 'chuẩn không cần chỉnh', 'cái đầu tiên á', '1', 'cảm ơn']) {
    const { result, stages, prompts, queries, has } = await ask(t, { question, selected: ['T_BTS'], turns: [askedTurn()], contracts: [{ kind: 'data', followup: true, context: [{ n: 1, use: 'keep', option: 1 }] }], sql: operatorSql([{ 'Số trạm BTS': 7 }], ['Tân Bình']) });
    assert.deepEqual(stages, ['v2_contract'], question);
    assert.match(prompts[0], /CONTEXT .*"notFound":true,"options":\[\{"option":1,"name":"Tân Bình"/);
    assert.match(prompts[0], /was not run: the backend asked the user which name condition 1 means/);
    assert.ok(has('V2_CHOICE_ACCEPTED'));
    assert.ok(queries.some(text => text.includes("= N'Tân Bình'")));
    assert.equal(result.reply, 'Số trạm BTS của nhà mạng Tân Bình là **7**.');
    assert.equal(result.question, 'có bao nhiêu trạm BTS của Tân Bình', 'the next follow-up finds the full name');
  }
});

test('a reply that accepts and adds something carries both', async t => {
  const contract = { ...byOperator('Tân Bính', 'Tân Bính', { groupBy: [{ ref: 'T_BTS.Code' }] }), context: [{ n: 1, use: 'keep', option: 2 }] };
  const { result, stages, queries } = await ask(t, { question: 'cái thứ hai, chia theo mã trạm nha', selected: ['T_BTS'], turns: [askedTurn()], contracts: [contract], sql: operatorSql([{ 'Mã trạm': 'A', 'Số trạm BTS': 2 }], ['Tân Bính']) });
  assert.equal(stages.length, 1);
  assert.equal(result.status, 'SUCCESS');
  assert.ok(queries.length === 0 || queries.every(text => !/Tân Định/.test(text)));
  assert.equal(result.question, 'có bao nhiêu trạm BTS của Tân Bính\ncái thứ hai, chia theo mã trạm nha');
});

test('what comes with a choice is kept: a file, a chart, a whole contract', () => {
  const context = require(`${root}agent/pipeline/conversation_context`), name = 'CÔNG TY TNHH KHÁCH SẠN HOA SEN XANH BC';
  const part = (value, operator = 'contains') => ({ ref: 'T_Org.Name', operator, value, evidence: value });
  const open = context.read([{ question: 'x', ask: { question: 'doanh nghiệp khách sạn hoa sen xanhh', typed: 'hoa sen xanhh', value: 'hoa sen xanhh', choices: [name] },
    contract: { kind: 'data', root: 'T_Org', operation: 'list', filters: [part('khách sạn'), part('hoa sen xanhh')] } }]);
  const said = [{ n: 1, use: 'keep' }, { n: 2, use: 'keep', option: 1 }], accept = extra => ({ kind: 'data', context: said, ...extra });
  const reply = 'chuẩn luôn, xuất ra file excel giúp mình', done = { kind: 'data', root: 'T_Org', operation: 'list', filters: [part(name, 'eq')], output: { export: 'xlsx' } };
  // As Gemini sent it on 22/12: the choice together with the full contract.
  assert.deepEqual(context.choose(open, accept({ root: 'T_Org', operation: 'list', output: { export: 'xlsx' }, filters: [part('khách sạn'), part(name, 'eq')] }), reply).contract, { ...done, context: said });
  const short = context.choose(open, accept({ followup: true, output: { export: 'xlsx' } }), reply);
  assert.deepEqual(short.contract, done);
  assert.equal(short.question, `doanh nghiệp khách sạn ${name}\n${reply}`);
  assert.deepEqual(context.choose(open, accept({ output: {} }), 'ừ').question, `doanh nghiệp khách sạn ${name}`);
  // One option and no number: that option. The other condition of the request can be dropped or replaced.
  assert.equal(context.choose(open, { kind: 'data', context: [{ n: 2, use: 'keep' }] }, 'ừ').name, name);
});

test('a rejection, another name and a new question are not taken as acceptance', async t => {
  const no = await ask(t, { question: 'không phải', selected: ['T_BTS'], turns: [askedTurn()], contracts: [{ kind: 'clarify', clarification: 'Bạn cho mình tên đúng nhé?' }] });
  assert.deepEqual([no.result.status, no.result.reply, no.result.ask], ['CLARIFY', 'Bạn cho mình tên đúng nhé?', undefined]);
  const other = await ask(t, { question: 'không, Phú Nhuận cơ', selected: ['T_BTS'], turns: [askedTurn()], contracts: [byOperator('Phú Nhuận', 'Phú Nhuận')], sql: operatorSql([{ 'Số trạm BTS': 3 }], ['Phú Nhuận']) });
  assert.match(other.result.reply, /của nhà mạng Phú Nhuận là \*\*3\*\*/);
  const fresh = await ask(t, { question: 'tổng số trạm BTS', selected: ['T_BTS'], turns: [askedTurn()], contracts: [{ kind: 'data', root: 'T_BTS', operation: 'aggregate', measures: [count], context: [{ n: 1, use: 'drop' }] }] });
  assert.ok(!fresh.has('V2_CHOICE_ACCEPTED') && fresh.result.question === undefined);
});

test('an option that was not offered is sent back, and nothing is offered without an open question', async t => {
  const { result, stages } = await ask(t, { question: 'đúng rồi', selected: ['T_BTS'], turns: [askedTurn()], contracts: [{ kind: 'data', followup: true, context: [{ n: 1, use: 'keep', option: 5 }] }, { kind: 'data', followup: true, context: [{ n: 1, use: 'keep', option: 1 }] }], sql: operatorSql([{ 'Số trạm BTS': 7 }], ['Tân Bình']) });
  assert.equal(stages.length, 2);
  assert.match(result.reply, /\*\*7\*\*/);
  const later = { question: 'x', status: 'SUCCESS', dbSourceId: 's', contract: byOperator('A', 'A'), reply: 'y', result: null };
  const closed = await ask(t, { question: 'đúng rồi', selected: ['T_BTS'], turns: [askedTurn(), later], contracts: [{ kind: 'clarify', clarification: 'Bạn muốn xem gì?' }] });
  assert.ok(!/was not run|notFound/.test(closed.prompts[0]));
  assert.equal(closed.result.reply, 'Bạn muốn xem gì?');
});

test('a large list of names: value corrected inside a contains filter is replaced whole', () => {
  const context = require(`${root}agent/pipeline/conversation_context`);
  const contract = { kind: 'data', root: 'T_Org', operation: 'list', followup: true, filters: [{ ref: 'T_Org.Name', operator: 'contains', value: 'hoa sen xanhh', evidence: 'hoa sen xanhh' }, { ref: 'T_Org.MNO', operator: 'in', values: ['A', 'B'], evidence: 'A và B' }],
    also: [{ root: 'T_BTS', filters: [{ ref: 'T_BTS.OrganizationID->Name', operator: 'contains', value: 'hoa sen xanhh', evidence: 'hoa sen xanhh' }] }] };
  const applied = context.choose(context.read([{ contract, ask: { question: 'doanh nghiệp Hoa sen xanhh', typed: 'hoa sen xanhh', value: 'hoa sen xanhh', choices: ['CÔNG TY HOA SEN XANH'] } }]), { kind: 'data', context: [{ n: 1, use: 'keep', option: 1 }] }, 'ừa');
  assert.equal(applied.question, 'doanh nghiệp CÔNG TY HOA SEN XANH');
  assert.deepEqual(applied.contract.filters[0], { ref: 'T_Org.Name', operator: 'eq', value: 'CÔNG TY HOA SEN XANH', evidence: 'CÔNG TY HOA SEN XANH' });
  assert.deepEqual(applied.contract.filters[1].values, ['A', 'B']);
  assert.equal(applied.contract.also[0].filters[0].value, 'CÔNG TY HOA SEN XANH');
  assert.equal(contract.filters[0].value, 'hoa sen xanhh', 'the stored turn is not changed');
});

test('the turn log keeps the open question and the request a reply stands for', () => {
  const { MemoryService } = require(`${root}memory/memory_service`);
  const policy = require(`${root}memory/memory_policy`);
  const session = { turns: [] }, service = Object.create(MemoryService.prototype);
  Object.assign(service, { maxTurns: 10, getSession: () => session });
  const kept = askedTurn().ask;
  if (!policy.isEnabled()) return;
  service.recordTurn({ sessionId: 's', question: 'x', reply: 'y', completionStatus: 'PARTIAL', currentPlan: { v2: { contract: askedTurn().contract, question: 'x', ask: kept } } });
  service.recordTurn({ sessionId: 's', question: 'đúng rồi', reply: 'z', completionStatus: 'SUCCESS', currentPlan: { v2: { contract: { kind: 'data' }, question: 'có bao nhiêu trạm BTS của Tân Bình' } } });
  assert.deepEqual(session.turns[0].ask, kept);
  assert.equal(session.turns[1].question, 'có bao nhiêu trạm BTS của Tân Bình');
  assert.equal(session.turns[1].ask, undefined);
});

// Live 22/12: "doanh nghiệp khách sạn hoa sen xanhh" was planned as contains "khách sạn" with the rest of the
// name in ignoredTerms, and 43 hotels were listed without a word about it.
test('a name cut in two is sent back once, before anything is queried', async t => {
  const cut = byOperator('Tân', 'Tân', { ignoredTerms: ['Bình'] });
  const { result, stages, queries, has } = await ask(t, { question: 'có bao nhiêu trạm BTS của Tân Bình', selected: ['T_BTS'], contracts: [cut, byOperator('Tân Bình', 'Tân Bình')], sql: operatorSql([{ 'Số trạm BTS': 7 }], ['Tân Bình']) });
  assert.deepEqual(stages, ['v2_contract', 'v2_contract_repair']);
  assert.ok(has('V2_CONTRACT_REJECTED') && !has('V2_TERMS_UNUSED'));
  assert.ok(queries.every(text => !/N'Tân'/.test(text)));
  assert.equal(result.reply, 'Số trạm BTS của nhà mạng Tân Bình là **7**.');
});

test('words the model keeps setting aside are named in the answer', async t => {
  const cut = byOperator('Tân Bình', 'Tân Bình', { ignoredTerms: ['xịn'] });
  const kept = await ask(t, { question: 'có bao nhiêu trạm BTS của Tân Bình xịn', selected: ['T_BTS'], contracts: [cut, structuredClone(cut)], sql: operatorSql([{ 'Số trạm BTS': 7 }], ['Tân Bình']) });
  assert.equal(kept.stages.length, 2);
  assert.match(kept.result.reply, /\*\*7\*\*.*\n\nLưu ý: kết quả chưa lọc theo “xịn”\.$/s);
  // Away from the name: no second call, only the note (30/11 and 1/12: "5g của viettel" counted every station).
  const apart = await ask(t, { question: '5g của Tân Bình có bao nhiêu trạm BTS', selected: ['T_BTS'], contracts: [byOperator('Tân Bình', 'Tân Bình', { ignoredTerms: ['5g'] })], sql: operatorSql([{ 'Số trạm BTS': 7 }], ['Tân Bình']) });
  assert.equal(apart.stages.length, 1);
  assert.match(apart.result.reply, /chưa lọc theo “5g”/);
});

test('ignoring a table name, a column name, a quoted word or a word not asked changes nothing', () => {
  const coverage = require(`${root}agent/pipeline/coverage`);
  const catalog = { relations: [], tables: new Map([['t_radio', { tableName: 'T_Radio', label: 'Giấy phép đài tàu', aliases: ['đài tàu cá'], columns: new Map([['code', { label: 'Mã trạm' }]]) }]]) };
  const contract = (ignoredTerms, filters = []) => ({ root: 'T_Radio', ignoredTerms, filters });
  assert.deepEqual(coverage.ignored(contract(['tàu cá', 'mã', 'gì đó']), 'giấy phép đài tàu cá mã 302001', catalog), []);
  assert.deepEqual(coverage.ignored(contract(['nữ'], [{ operator: 'contains', value: 'Nữ Hoàng', evidence: 'Nữ Hoàng' }]), 'cửa hàng Nữ Hoàng', catalog), []);
  assert.equal(coverage.cutName(contract(['x'], [{ operator: 'eq', value: '302001', evidence: '302001' }]), 'trạm 302001 x', catalog), null, 'a code is not a name');
  assert.deepEqual(coverage.cutName(contract(['Khách  sạn'], [{ operator: 'contains', value: 'Hoa Sen', evidence: 'Hoa Sen' }]), 'khách sạn hoa sen', catalog),
    { term: 'Khách  sạn', quote: 'Hoa Sen', whole: 'khách sạn hoa sen' });
});

// Live 22/12: "nhà mạng nào có trạm bts nhiều nhất" → Viettel, then "phân bố ra sao theo công nghệ" counted
// every operator. The model says what the question is about (scripted here); the code applies it.
const topTurn = (extra = {}) => ({ question: 'nhà mạng nào có trạm bts nhiều nhất', status: 'SUCCESS', dbSourceId: 's', reply: '**Viettel** có số trạm BTS cao nhất: **9.444**.',
  contract: { kind: 'data', root: 'T_BTS', operation: 'aggregate', measures: [{ ...count, label: 'Số trạm BTS' }], groupBy: [{ ref: 'T_BTS.OrganizationID->T_Org.MNO' }], sort: { by: 'measure:0', direction: 'DESC' }, limit: 1 },
  result: { rowCount: 1, columns: ['Nhà mạng', 'Số trạm BTS'], preview: [['Viettel', 9444]] }, ...extra });
const byTech = (extra = {}) => ({ kind: 'data', root: 'T_Tech', operation: 'aggregate', followup: true, measures: [{ ...count, label: 'Số trạm BTS' }], groupBy: [{ ref: 'T_Tech.Tech' }], ...extra });
const keep = [{ n: 1, use: 'keep' }], drop = [{ n: 1, use: 'drop' }];
const techSql = () => ({ success: true, result: { rows: [{ 'Công nghệ': '4G', 'Số trạm BTS': 9000 }, { 'Công nghệ': '5G', 'Số trạm BTS': 444 }] } });

test('a question that goes on about the item just named is limited to it', async t => {
  const { result, prompts, stages } = await ask(t, { question: 'phân bố ra sao theo công nghệ', selected: ['T_Tech', 'T_BTS'], turns: [topTurn()], contracts: [byTech({ context: keep })], sql: techSql });
  assert.equal(stages[0], 'v2_contract');
  assert.match(prompts[0], /CONTEXT .*\{"n":1,"condition":"Nhà mạng = Viettel","from":"the item the last answer named"\}/);
  assert.match(result.compiled.sql, /WHERE t2\.\[MNO\] = N'Viettel' GROUP BY t0\.\[Tech\]/);
  assert.match(result.reply, /^Số trạm BTS của nhà mạng Viettel theo công nghệ:\n/);
  assert.equal(result.contract.context, undefined);
  assert.deepEqual(result.compiled.evidence, ['Viettel'], 'the offered next questions name the item, not this question');
  // The question after that keeps Viettel, as any carried filter.
  const next = await ask(t, { question: 'còn độ cao thì sao', selected: ['T_BTS'], contracts: [{ kind: 'data', root: 'T_BTS', operation: 'aggregate', followup: true, context: keep, measures: [{ ref: 'T_BTS.Height', aggregation: 'AVG' }] }],
    turns: [topTurn(), { question: 'phân bố ra sao theo công nghệ', status: 'SUCCESS', dbSourceId: 's', reply: 'x', contract: result.contract, result: { rowCount: 2, columns: ['Công nghệ', 'Số trạm BTS'], preview: [['4G', 9000], ['5G', 444]] } }] });
  assert.match(next.prompts[0], /CONTEXT .*"condition":"Nhà mạng = Viettel"\}\]/);
  assert.match(next.result.compiled.sql, /\[MNO\] = N'Viettel'/);
});

test('the item filter the model wrote itself with a loose quote needs no second call', async t => {
  const own = byTech({ context: keep, filters: [{ ref: 'T_Tech.BTSID->T_BTS.OrganizationID->T_Org.MNO', operator: 'eq', value: 'Viettel', evidence: 'nhà mạng', fromResult: true }] });
  const { result, stages } = await ask(t, { question: 'phân bố ra sao theo công nghệ', selected: ['T_Tech', 'T_BTS'], turns: [topTurn()], contracts: [own], sql: techSql });
  assert.deepEqual(stages, ['v2_contract']);
  assert.match(result.compiled.sql, /WHERE t2\.\[MNO\] = N'Viettel' GROUP BY/);
  // Another value is not the item: it still has to be in the question.
  const other = structuredClone(own); other.filters[0].value = 'Mobifone';
  const wrong = await ask(t, { question: 'phân bố ra sao theo công nghệ', selected: ['T_Tech', 'T_BTS'], turns: [topTurn()], contracts: [other, byTech({ context: keep })], sql: techSql });
  assert.equal(wrong.stages.length, 2);
});

test('a question about all items is not limited, and a follow-up says so', async t => {
  const all = await ask(t, { question: 'phân bố ra sao theo công nghệ của cả thành phố', selected: ['T_Tech', 'T_BTS'], turns: [topTurn()], contracts: [byTech({ context: [{ ...drop[0], evidence: 'của cả thành phố' }] })], sql: techSql });
  assert.deepEqual(all.stages, ['v2_contract'], 'the words that leave the condition are quoted: accepted at once');
  assert.ok(!/Viettel/.test(all.result.compiled.sql));
  assert.match(all.result.reply, /Số liệu này tính chung, không riêng Viettel\./);
  // Ranking the same items again, or a new request, needs no such line.
  const least = { ...topTurn().contract, followup: true, context: drop, sort: { by: 'measure:0', direction: 'ASC' } };
  const again = await ask(t, { question: 'nhà mạng nào ít nhất', selected: ['T_BTS'], turns: [topTurn()], contracts: [least], sql: () => ({ success: true, result: { rows: [{ 'Nhà mạng': 'Itel', 'Số trạm BTS': 5 }] } }) });
  assert.ok(!/tính chung/.test(again.result.reply));
  const fresh = await ask(t, { question: 'có bao nhiêu giấy phép viễn thông', turns: [topTurn()], contracts: [{ kind: 'data', root: 'T_Telecom', operation: 'aggregate', measures: [count], context: drop }] });
  assert.ok(!/tính chung/.test(fresh.result.reply));
});

// Live 22/12: "liệt kê theo công nghệ" after "phường nào nhiều trạm nhất" was counted for the whole city.
test('a follow-up that leaves a condition quotes the words that do, or keeps it', async t => {
  const { result, prompts, stages } = await ask(t, { question: 'liệt kê theo công nghệ', selected: ['T_Tech', 'T_BTS'], turns: [topTurn()], contracts: [byTech({ context: drop }), byTech({ context: keep })], sql: techSql });
  assert.equal(stages.length, 2);
  assert.match(prompts[1], /V2_CONTEXT_DROP_UNQUOTED: context drops condition 1 \(Nhà mạng = Viettel\)/);
  assert.match(result.compiled.sql, /\[MNO\] = N'Viettel'/);
  // Said again: accepted, and the answer says it is not about Viettel alone.
  const insisted = await ask(t, { question: 'liệt kê theo công nghệ', selected: ['T_Tech', 'T_BTS'], turns: [topTurn()], contracts: [byTech({ context: drop }), byTech({ context: drop })], sql: techSql });
  assert.equal(insisted.stages.length, 2);
  assert.match(insisted.result.reply, /Số liệu này tính chung, không riêng Viettel\./);
});

// Live 22/12: "keep" beside "WardID = 1", an id made up for the ward that is kept.
test('a kept condition takes the place of an id nobody gave', async t => {
  const written = (ref, value, evidence, more) => byTech({ context: keep, filters: [{ ref, operator: 'eq', value, evidence, ...more }] });
  for (const more of [{ fromResult: true }, { inherited: true, fromResult: true }]) {
    const contract = written('T_Tech.BTSID->T_BTS.OrganizationID', 1, 'nhà mạng nào có trạm bts nhiều nhất', more);
    const { result, stages } = await ask(t, { question: 'liệt kê theo công nghệ', selected: ['T_Tech', 'T_BTS'], turns: [topTurn()], contracts: [contract], sql: techSql });
    assert.equal(stages.length, 1, 'no repair call');
    assert.match(result.compiled.sql, /WHERE t2\.\[MNO\] = N'Viettel' GROUP BY/);
  }
  // A value the question gives is the user's own and stays.
  const { result } = await ask(t, { question: 'của Itel thì theo công nghệ ra sao', selected: ['T_Tech', 'T_BTS'], turns: [topTurn()], contracts: [written('T_Tech.BTSID->T_BTS.OrganizationID->T_Org.MNO', 'Itel', 'Itel')], sql: techSql });
  assert.match(result.compiled.sql, /= N'Itel'/);
  assert.ok(!/Viettel/.test(result.compiled.sql));
});

// Live 22/12: "có nào ít nhất" came without a grouping and with "keep": Viettel was the highest and the lowest.
test('ranking again without a grouping ranks all of them, not the item just named', async t => {
  const { result } = await ask(t, { question: 'có nào ít nhất', selected: ['T_BTS'], turns: [topTurn()], contracts: [{ kind: 'data', root: 'T_BTS', operation: 'aggregate', followup: true, limit: 1, sort: { by: 'measure:0', direction: 'ASC' }, context: keep }],
    sql: () => ({ success: true, result: { rows: [{ 'Nhà mạng': 'Itel', 'Số trạm BTS': 5 }] } }) });
  assert.match(result.compiled.sql, /GROUP BY t1\.\[MNO\] ORDER BY .* ASC/);
  assert.ok(!/Viettel/.test(result.compiled.sql));
  assert.ok(!/tính chung/.test(result.reply));
});

// Live 22/12: "Viettel cao nhất" came with a table of all operators, and the turn was remembered as that table.
test('a turn with further sections is remembered by the result it answers with', async t => {
  const contract = { ...topTurn().contract, breakdowns: [{ groupBy: [{ ref: 'T_BTS.OrganizationID->T_Org.MNO' }] }] };
  const rows = [['Viettel', 9444], ['VNPT', 6700], ['Itel', 5]].map(([name, count]) => ({ 'Nhà mạng': name, 'Số trạm BTS': count }));
  const { result, toolCalls } = await ask(t, { question: 'nhà mạng nào có trạm bts nhiều nhất', selected: ['T_BTS'], contracts: [contract], sql: sql => ({ success: true, result: { rows: /TOP 1 /.test(sql) ? rows.slice(0, 1) : rows } }) });
  assert.match(result.reply, /^\*\*Viettel\*\* có [^]*\| VNPT \| 6\.700 \|/);
  const { MemoryService } = require(`${root}memory/memory_service`), session = { turns: [] };
  const memory = Object.assign(Object.create(MemoryService.prototype), { maxTurns: 10, getSession: () => session });
  memory.recordTurn({ sessionId: 's', question: 'q', reply: result.reply, completionStatus: 'SUCCESS', currentPlan: { v2: { contract: result.contract } }, toolCalls });
  assert.deepEqual(session.turns[0].result, { rowCount: 1, hasMore: false, columns: ['Nhà mạng', 'Số trạm BTS'], preview: [['Viettel', 9444]] });
  assert.equal(require(`${root}agent/pipeline/conversation_context`).read(session.turns).conditions[0].item, 'Viettel');
});

// Live 22/12: the ranking was planned without "operation"; the next question then did not know its answer.
test('a ranking planned without its operation is still one to the next question', async t => {
  const { operation, ...bare } = topTurn().contract;
  const { result, stages } = await ask(t, { question: 'nhà mạng nào có trạm bts nhiều nhất', selected: ['T_BTS'], contracts: [bare], sql: () => ({ success: true, result: { rows: [{ 'Nhà mạng': 'Viettel', 'Số trạm BTS': 9444 }] } }) });
  assert.equal(stages.length, 1);
  assert.equal(result.contract.operation, 'aggregate');
  const context = require(`${root}agent/pipeline/conversation_context`);
  assert.equal(context.read([topTurn({ contract: bare })]).conditions[0].item, 'Viettel', 'also in a conversation stored before');
});

// "734 records, 100 returned": the groups of a cut list are counted over every record.
test('a grouped list that was cut says its scope and the full size of each group', async t => {
  const list = { kind: 'data', root: 'T_Tech', operation: 'list', followup: true, fields: ['T_Tech.Tech'], groupBy: [{ ref: 'T_Tech.Tech' }], context: keep };
  const cut = answers => ask(t, { question: 'liệt kê theo công nghệ', selected: ['T_Tech', 'T_BTS'], turns: [topTurn()], contracts: [list], sql: sql => answers(sql) });
  const some = { success: true, result: { rows: [{ 'Công nghệ': '3G' }, { 'Công nghệ': '4G' }], hasMore: true } };
  const { result } = await cut(sql => /COUNT\(\*\)/.test(sql) ? { success: true, result: { rows: [{ 'Công nghệ': '3G', 'Số bản ghi': 195 }, { 'Công nghệ': '4G', 'Số bản ghi': 1457 }, { 'Công nghệ': '5G', 'Số bản ghi': 82 }] } } : some);
  assert.match(result.reply, /^\*\*Nhà mạng Viettel\*\* có \*\*1\.734\*\* kết quả, chia theo \*\*Công nghệ\*\* thành \*\*3\*\* nhóm:/);
  assert.match(result.reply, /\*\*3G \(195\)\*\*[^]*Hiển thị 1\/195 kết quả[^]*\*\*4G \(1\.457\)\*\*/);
  assert.match(result.reply, /Các nhóm khác: \*\*5G\*\* \(82\)\./);
  assert.ok(!/dòng đầu/.test(result.reply));
  // The count did not answer: the rows are the first ones, and no group size is claimed.
  const without = await cut(sql => /COUNT\(\*\)/.test(sql) ? { success: false, error: 'timeout', code: 'X' } : some);
  assert.match(without.result.reply, /^Đây là \*\*2\*\* kết quả đầu tiên của nhà mạng Viettel, chia theo \*\*Công nghệ\*\*:[^]*\*\*3G\*\*\n/);
  assert.match(without.result.reply, /Đang hiển thị 2 dòng đầu; dữ liệu có thể còn thêm\./);
});

test('the item an answer named is a condition; its column is found from other tables', () => {
  const focus = require(`${root}agent/pipeline/conversation_context`), top = topTurn();
  const named = focus.read([top]).conditions;
  assert.deepEqual(named.map(({ filters, ...rest }) => rest), [{ n: 1, item: 'Viettel', label: 'Nhà mạng', ref: 'T_BTS.OrganizationID->T_Org.MNO' }]);
  for (const turn of [undefined, { ...top, contract: { ...top.contract, limit: 5 } }, { ...top, contract: null }, { ...top, result: null }, { ...top, result: { ...top.result, preview: [[null, 3]] } },
    { ...top, result: { ...top.result, preview: [['A'.repeat(80), 3]] } }, { ...top, contract: { ...top.contract, groupBy: [{ ref: 'T_BTS.Date', grain: 'month' }] } }]) assert.equal(focus.read(turn ? [turn] : []), null);
  const catalog = catalogOf(['T_BTS', 'T_Tech', 'T_Telecom', 'T_Org']), item = { ref: named[0].ref, root: 'T_BTS' };
  assert.equal(focus.refFrom(item, 'T_BTS', catalog), 'T_BTS.OrganizationID->T_Org.MNO');
  assert.equal(focus.refFrom(item, 'T_Telecom', catalog), 'T_Telecom.OrganizationID->T_Org.MNO');
  assert.equal(focus.refFrom(item, 'T_Tech', catalog), 'T_Tech.BTSID->T_BTS.OrganizationID->T_Org.MNO');
  assert.equal(focus.refFrom({ ...item, ref: 'T_BTS.Code' }, 'T_Telecom', catalog), null, 'no way there: nothing is guessed');
  // Found on the real data 22/12: wards and technologies share M_Master, and "Phường Sài Gòn" was looked for among the technologies.
  const key = (fromTable, source, toTable, role) => ({ id: `${fromTable}.${source}`, fromTable, toTable, pairs: [{ source, target: 'ID' }], role, display: 'Name' });
  const table = tableName => [tableName.toLowerCase(), { tableName, columns: new Map([['name', { name: 'Name', type: 'nvarchar' }]]) }];
  const shared = { tables: new Map(['T_BTS', 'T_Tech', 'T_Wifi', 'T_Post', 'M_Master'].map(table)), relations: [key('T_BTS', 'WardID', 'M_Master', 'Phường/xã'), key('T_Tech', 'TechnologyID', 'M_Master', 'Công nghệ'),
    key('T_Tech', 'BTSID', 'T_BTS', 'Trạm'), key('T_Wifi', 'WardID', 'M_Master', 'Phường/xã'), key('T_Post', 'KindID', 'M_Master', 'Loại')] };
  const wards = { root: 'T_BTS', conditions: [{ n: 1, item: 'Phường Sài Gòn', label: 'Phường/xã', ref: 'T_BTS.WardID->M_Master.Name', filters: [{ operator: 'eq', value: 'Phường Sài Gòn' }] }] };
  const ward = { root: 'T_BTS', ref: 'T_BTS.WardID->M_Master.Name' };
  assert.equal(focus.refFrom(ward, 'T_Tech', shared), 'T_Tech.BTSID->T_BTS.WardID->M_Master.Name');
  assert.equal(focus.refFrom(ward, 'T_Wifi', shared), 'T_Wifi.WardID->M_Master.Name');
  assert.equal(focus.refFrom(ward, 'T_Post', shared), null);
  // The question after that: a filter written from the technologies, asked of stations or of wifi points.
  const carried = { ref: 'T_Tech.BTSID->T_BTS.WardID->M_Master.Name', root: 'T_Tech' };
  assert.equal(focus.refFrom(carried, 'T_BTS', shared), 'T_BTS.WardID->M_Master.Name');
  assert.equal(focus.refFrom(carried, 'T_Wifi', shared), 'T_Wifi.WardID->M_Master.Name');
  assert.equal(focus.refFrom(carried, 'T_Post', shared), null);
  const wifi = { kind: 'data', root: 'T_Wifi', context: keep };
  const { stated, uses: decided, kept } = focus.apply(wards, wifi, 'có bao nhiêu điểm wifi', shared);
  assert.deepEqual({ stated, uses: decided }, { stated: true, uses: [{ n: 1, use: 'keep', applied: true }] });
  assert.deepEqual(kept.map(item => [item.condition.n, item.filters[0].value]), [[1, 'Phường Sài Gòn']], 'for the other tables of the request');
  assert.equal(wifi.filters[0].ref, 'T_Wifi.WardID->M_Master.Name');
  assert.equal(focus.note(wards, wifi, shared), '', 'it is limited to the item');
  // Kept, but this table has no way to it: said, never dropped in silence.
  const post = { kind: 'data', root: 'T_Post', followup: true, context: keep }, { uses } = focus.apply(wards, post, 'x', shared);
  assert.match(focus.note(wards, post, shared, uses), /chưa giới hạn được theo Phường\/xã = Phường Sài Gòn/);
});

test('an empty answer says what was not found, without a line about the chart', async t => {
  const grouped = { groupBy: [{ ref: 'T_BTS.Code' }], output: { chart: 'bar' } };
  const unknown = await ask(t, { question: 'vẽ biểu đồ trạm BTS của fpt', selected: ['T_BTS'], contracts: [byOperator('fpt', 'fpt', grouped)], sql: operatorSql([]) });
  assert.equal(unknown.result.reply, 'Mình không tìm thấy nhà mạng “fpt” trong dữ liệu. Bạn kiểm tra lại cách viết giúp mình nhé.');
  const none = await ask(t, { question: 'vẽ biểu đồ trạm BTS của viettel', selected: ['T_BTS'], contracts: [byOperator('viettel', 'viettel', grouped)], sql: operatorSql([]) });
  assert.equal(none.result.reply, 'Mình không tìm thấy dữ liệu nào của nhà mạng viettel.');
});

test('one group is said in words', async t => {
  const { result } = await ask(t, { question: 'chia trạm BTS của viettek theo mã', selected: ['T_BTS'], contracts: [byOperator('Viettel', 'viettek', { groupBy: [{ ref: 'T_BTS.Code' }] })], sql: operatorSql([{ 'Mã trạm': '4G', 'Số trạm BTS': 9444 }]) });
  assert.equal(result.reply, 'Mình hiểu “viettek” là **Viettel**.\n\nSố trạm BTS của nhà mạng Viettel là **9.444**. Tất cả đều có mã trạm là **4G**.');
});

test('the next question does not repeat the note, and the model never sees it in the plan', async t => {
  const earlier = byOperator('Viettel', 'viettek', { groupBy: [{ ref: 'T_BTS.Code' }] });
  earlier.filters[0].resolvedFrom = 'viettek';
  const turns = [{ question: 'trạm BTS của viettek theo mã', status: 'SUCCESS', dbSourceId: 's', contract: earlier, reply: 'x', result: { columns: ['Mã trạm', 'Số trạm BTS'], rowCount: 1, preview: [['4G', 9444]] } }];
  const next = byOperator('Viettel', 'viettek', { followup: true }); next.filters[0].inherited = true;
  const { result, prompts, stages } = await ask(t, { question: 'tổng cộng bao nhiêu trạm', selected: ['T_BTS'], turns, contracts: [next], sql: operatorSql([{ 'Số trạm BTS': 9444 }]) });
  assert.equal(stages.length, 1);
  assert.ok(!/resolvedFrom/.test(prompts[0]) && /viettek/.test(prompts[0]));
  assert.match(result.reply, /9\.444/);
  assert.doesNotMatch(result.reply, /Mình hiểu/);
});

test('a key that may hold a criterion is never dropped in silence', () => {
  for (const extra of [{ having: 'COUNT(*) > 5' }, { where: { a: 1 } }, { months: 3 }, { 'мыш': [{ ref: 'T_BTS.Code', operator: 'eq', value: 'x', evidence: 'x' }] }, { operation: 'sum' }])
    assert.throws(() => pipeline.decode(answer({ kind: 'data', root: 'T_BTS', operation: 'aggregate', measures: [count], ...extra })), { code: 'V2_CONTRACT_INVALID' }, JSON.stringify(extra));
});

test('a missing root is taken from the refs only when they leave one choice', () => {
  const { inferRoot } = require(`${root}agent/pipeline/contract_normalize`);
  const catalog = catalogOf(['T_BTS', 'T_Tech', 'T_Telecom', 'T_Postal']);
  assert.equal(inferRoot({ measures: [count], filters: [{ ref: 'T_Telecom.LicenseDate' }] }, catalog), 'T_Telecom');
  assert.equal(inferRoot({ measures: [{ ref: 'T_BTS.Height', aggregation: 'MAX' }], groupBy: [{ ref: 'T_Org.Name' }] }, catalog), 'T_BTS');
  assert.equal(inferRoot({ measures: [count], groupBy: [{ ref: 'T_Org.Name' }] }, catalog), null, 'only the lookup is named: what is counted is not said');
  assert.equal(inferRoot({ measures: [count], groupBy: [{ ref: 'T_BTS.OrganizationID->T_Org.MNO' }] }, catalog), 'T_BTS', 'a path starts at the table that is counted');
  assert.equal(inferRoot({ measures: [count], filters: [{ ref: 'T_Telecom.LicenseDate' }, { ref: 'T_Postal.LicenseDate' }] }, catalog), null, 'two unrelated tables');
  assert.equal(inferRoot({ measures: [count], filters: [{ ref: 'T_Nowhere.X' }] }, catalog), null);
});

test('kinds of licence outside the catalog are loaded and the same plan is used: one model call', async t => {
  const dated = name => [{ ref: `${name}.LicenseDate`, operator: 'period', value: '2026-12-07', evidence: '7/12/2026' }];
  const contract = { kind: 'data', root: 'T_Telecom', operation: 'aggregate', measures: [count], filters: dated('T_Telecom'),
    also: [{ root: 'T_Postal', measures: [count], filters: dated('T_Postal') }, { measures: [count], filters: dated('T_Radio') }] };
  const { result, stages, queries, steps, has } = await ask(t, { question: 'có bao nhiêu giấy phép cấp ngày 7/12/2026', contracts: [contract] });
  assert.deepEqual(stages, ['v2_contract']);
  assert.equal(result.status, 'SUCCESS');
  assert.deepEqual(['T_Telecom', 'T_Postal', 'T_Radio'].map(name => queries.filter(sql => sql.includes(`[${name}]`)).length), [1, 1, 1]);
  assert.ok(has('V2_CATALOG_EXTENDED'));
  assert.ok(!has('V2_CONTRACT_REJECTED'));
  assert.equal(steps.filter(step => step.type === 'V2_CONTRACT').length, 1, 'the second look at the same answer is not a second plan');
});

test('a plan that is still wrong with its tables loaded goes back to the model with their columns', async t => {
  const wrong = { kind: 'data', root: 'T_Postal', operation: 'aggregate', measures: [count], filters: [{ ref: 'T_Postal.IssueDate', operator: 'period', value: '2026-12-07', evidence: '7/12/2026' }] };
  const right = { ...wrong, filters: [{ ...wrong.filters[0], ref: 'T_Postal.LicenseDate' }] };
  const { result, stages, prompts } = await ask(t, { question: 'giấy phép bưu chính cấp ngày 7/12/2026', contracts: [wrong, right] });
  assert.deepEqual(stages, ['v2_contract', 'v2_contract_repair']);
  assert.match(prompts[1], /V2_COLUMN_UNKNOWN[\s\S]*Additional catalog:[\s\S]*TABLE T_Postal[\s\S]*LicenseDate/);
  assert.equal(result.status, 'SUCCESS');
});

test('a follow-up about another operator replaces the previous one, whatever path the column is reached by', async t => {
  const filter = (ref, value, extra = {}) => ({ ref, operator: 'eq', value, evidence: value, ...extra });
  const before = { kind: 'data', root: 'T_Tech', operation: 'aggregate', measures: [count], filters: [filter('T_Tech.BTSID->T_BTS.OrganizationID->T_Org.MNO', 'Viettel')] };
  const turns = [{ question: 'có bao nhiêu trạm của Viettel', status: 'SUCCESS', dbSourceId: 's', contract: before }];
  const base = { kind: 'data', followup: true, root: 'T_BTS', operation: 'aggregate', measures: [count] };
  const forgot = await ask(t, { question: 'còn Mobifone thì sao', turns, selected: ['T_BTS'], contracts: [{ ...base, filters: [filter('T_BTS.OrganizationID->T_Org.MNO', 'Mobifone')] }] });
  assert.match(forgot.queries.at(-1), /N'Mobifone'/);
  assert.doesNotMatch(forgot.queries.at(-1), /Viettel/);
  const both = await ask(t, { question: 'còn Mobifone thì sao', turns, selected: ['T_BTS'], contracts: [{ ...base, filters: [filter('T_BTS.OrganizationID->MNO', 'Viettel', { inherited: true }), filter('T_BTS.OrganizationID->T_Org.MNO', 'Mobifone')] }] });
  assert.doesNotMatch(both.queries.at(-1), /Viettel/);
  const kept = await ask(t, { question: 'còn loại 4G thì sao', turns, selected: ['T_Tech'], contracts: [{ ...base, root: 'T_Tech', context: keep, filters: [filter('T_Tech.Tech', '4G')] }] });
  assert.match(kept.queries.at(-1), /N'Viettel'/, 'a filter on another column keeps the operator');
  assert.match(kept.queries.at(-1), /N'4G'/);
});

test('two values stated for one column are either of them, never both at once', async t => {
  const filter = value => ({ ref: 'T_BTS.OrganizationID->MNO', operator: 'eq', value, evidence: value });
  const { queries } = await ask(t, { question: 'số trạm của Viettel và Mobifone', selected: ['T_BTS'],
    contracts: [{ kind: 'data', root: 'T_BTS', operation: 'aggregate', measures: [count], filters: [filter('Viettel'), filter('Mobifone')] }] });
  assert.match(queries.at(-1), /IN \(N'Viettel', N'Mobifone'\)/);
  const { mergeFilters } = require(`${root}agent/pipeline/contract_normalize`);
  const parent = { root: 'T_Org', filters: [{ ref: 'T_Org.Name', operator: 'eq', value: 'A', evidence: 'A' }, { ref: 'T_Org.ParentID->Name', operator: 'eq', value: 'B', evidence: 'B' }] };
  assert.deepEqual(mergeFilters(parent, catalogOf(['T_Org']), { question: 'A thuộc B' }), [], 'a company and its parent are two columns');
  const nested = { root: 'T_Telecom', filters: ['2026-11', '2026'].map(value => ({ ref: 'T_Telecom.LicenseDate', operator: 'period', value, evidence: value })) };
  assert.deepEqual(mergeFilters(nested, catalogOf(['T_Telecom']), { question: '2026-11 2026' }), [], 'a month of a year is the month');
});

test('a repaired plan is kept: the same question asks the model nothing', async t => {
  pipeline.contractCache.clear();
  t.after(() => pipeline.contractCache.clear());
  const question = 'tổng độ cao các trạm';
  const bad = { kind: 'data', root: 'T_BTS', operation: 'aggregate', measures: [{ ref: 'T_BTS.Heigth', aggregation: 'SUM' }] };
  const good = { ...bad, measures: [{ ref: 'T_BTS.Height', aggregation: 'SUM' }] };
  const first = await ask(t, { question, selected: ['T_BTS'], contracts: [bad, good], cache: 'on' });
  assert.equal(first.stages.length, 2);
  const second = await ask(t, { question, selected: ['T_BTS'], contracts: [], cache: 'on' });
  assert.deepEqual(second.stages, []);
  assert.deepEqual(second.queries, first.queries);
});

test('spoken periods are understood and dated by the backend', () => {
  const periods = question => requestTime.create(question, NOW).periods?.map(item => [item.words, item.from, item.to]) || [];
  for (const [question, words, from, to] of [
    ['hqua có bn giấy phép đc cấp', 'hqua', '2026-12-21', '2026-12-22'], ['có giấy phép nào cấp hnay ko', 'hnay', '2026-12-22', '2026-12-23'],
    ['giấy phép cấp hôm kia', 'hôm kia', '2026-12-20', '2026-12-21'], ['tuần vừa rồi có giấy phép nào ko', 'tuần vừa rồi', '2026-12-14', '2026-12-21'],
    ['tuần rồi cấp mấy giấy phép', 'tuần rồi', '2026-12-14', '2026-12-21'], ['tuan roi cap may giay phep', 'tuan roi', '2026-12-14', '2026-12-21'],
    ['tháng rồi', 'tháng rồi', '2026-11-01', '2026-12-01'], ['từ đầu tháng đến nay', 'từ đầu tháng đến nay', '2026-12-01', '2026-12-23'], ['7 ngày qua', '7 ngày qua', '2026-12-16', '2026-12-23']]) {
    assert.deepEqual(periods(question), [[words, from, to]], question);
    assert.equal(requestTime.create(question, NOW).periodScoped, true, question);
  }
  for (const question of ['quý 1 năm nay', 'tháng 3 năm nay', 'cùng kỳ năm ngoái', 'cấp trước hôm nay', 'từ tháng trước đến nay', 'cuối tháng này', 'thứ sáu tuần trước', 'cấp tháng sáu'])
    assert.deepEqual(periods(question), [], `${question}: the words do not name the whole period`);
  assert.equal(requestTime.create('trạm ở Việt Nam rồi', NOW).periodScoped, false);
  assert.equal(requestTime.create('3 tháng vừa qua', NOW).monthWindow.count, 3, 'a counted period keeps its meaning');
});

test('wrong dates for a named period are replaced by the backend calendar; open bounds are left alone', async t => {
  const plan = filters => ({ kind: 'data', root: 'T_Telecom', operation: 'aggregate', measures: [count], filters });
  const bound = (operator, value, evidence) => ({ ref: 'T_Telecom.LicenseDate', operator, value, evidence });
  // Live 21/12: "tuần vừa rồi" was read as the last seven days one time and as 07–13/12 another time.
  const wrong = await ask(t, { question: 'có bao nhiêu giấy phép cấp tuần vừa rồi', contracts: [plan([bound('gte', '2026-12-15', 'tuần vừa rồi'), bound('lt', '2026-12-22', 'tuần vừa rồi')])] });
  assert.match(wrong.queries.at(-1), />= '2026-12-14' AND .*< '2026-12-21'/);
  assert.ok(wrong.has('V2_PERIOD_APPLIED'));
  const right = await ask(t, { question: 'có bao nhiêu giấy phép cấp tháng trước', contracts: [plan([bound('period', '2026-11', 'tháng trước')])] });
  assert.ok(!right.has('V2_PERIOD_APPLIED'), 'the same range is not rewritten');
  const open = await ask(t, { question: 'giấy phép cấp trước hôm nay', contracts: [plan([bound('lt', '2026-12-22', 'trước hôm nay')])] });
  assert.match(open.queries.at(-1), /WHERE t0\.\[LicenseDate\] < '2026-12-22'$/);
});

test('the planning clock is short and carries the worked-out periods', () => {
  const time = requestTime.create('tuần rồi cấp mấy giấy phép', NOW);
  const short = requestTime.stageInstruction(time, 'v2_contract'), full = requestTime.stageInstruction(time, 'agent');
  assert.equal(requestTime.stageInstruction(time, 'v2_contract_repair'), short);
  assert.equal(full, requestTime.instruction(time));
  assert.ok(short.length < full.length / 2, `${short.length} of ${full.length}`);
  assert.match(short, /today is 2026-12-22 \(Thứ Ba\)/);
  assert.match(short, /"tuần rồi" = from 2026-12-14, before 2026-12-21/);
  assert.doesNotMatch(short, /10:00/, 'no time of day: the same prompt all day');
});

test('a licence table left out of the catalog shows its number and issue date in OTHER TABLES', async t => {
  const { prompts } = await ask(t, { question: 'có bao nhiêu giấy phép', contracts: [{ kind: 'data', root: 'T_Telecom', operation: 'aggregate', measures: [count] }] });
  const line = prompts[0].split('\n').find(text => text.startsWith('OTHER TABLES'));
  assert.match(line, /T_Postal \(Giấy phép bưu chính\) \[LicenseNo "Số giấy phép"; dates: LicenseDate "Ngày cấp giấy phép"\]/);
  assert.match(line, /T_BTS \(Trạm BTS\)(?:;|$)/, 'an unrelated table keeps its name only');
  assert.doesNotMatch(line, /CreatedDate/);
});

test('no connection to the SQL source stops at once; a refused query keeps the tool loop', async t => {
  const { decide } = require(`${root}agent/runtime/strategies/fallback`);
  const contract = { kind: 'data', root: 'T_Telecom', operation: 'aggregate', measures: [count] };
  const down = await ask(t, { question: 'có bao nhiêu giấy phép viễn thông', contracts: [contract], sql: () => ({ success: false, code: 'ETIMEOUT', error: 'Failed to connect to 10.0.0.1:1433 in 15000ms' }) });
  assert.deepEqual([down.result.fallback, down.result.failedAt], ['ETIMEOUT', 'sql']);
  assert.equal(decide({ failure: { failedAt: 'sql', code: 'ETIMEOUT' }, current: { id: 'x' } }).branch, 'unavailable');
  const refused = await ask(t, { question: 'có bao nhiêu giấy phép viễn thông', contracts: [contract], sql: () => ({ success: false, code: 'EREQUEST', error: 'Invalid object name' }) });
  assert.equal(refused.result.failedAt, undefined);
  assert.equal(decide({ failure: { failedAt: null, code: 'EREQUEST' }, current: { id: 'x' } }).branch, 'tool_loop');
  assert.equal(require(`${root}agent/pipeline/coverage`).cache.size, 0, 'a failed lookup read is not remembered as "no values"');
});

async function throughHarness(t, { model, sql }) {
  process.env.HARNESS_PIPELINE = 'v2';
  t.after(() => { delete process.env.HARNESS_PIPELINE; });
  t.mock.method(require(`${root}services/dictionary_service`), 'getGroupedTables', () => tables);
  t.mock.method(require(`${root}services/relationship_service`), 'verifiedRelationships', () => relations);
  const Harness = require(`${root}agent/harness/guarded_agent_harness`), Base = require(`${root}agent/tools/base_tool`), Manager = require(`${root}agent/tools/tool_manager`);
  const manager = new Manager(), calls = [];
  const register = (name, run) => { const tool = new Base({ name, description: name, parameters: { type: 'object' } }); tool.run = run; manager.registerTool(tool); };
  register('search_schema', async () => ({ mode: 'data', dbSourceId: 's', selectedTables: ['T_Telecom'], tableDirectory: directory, intentCatalog: [], tables: [] }));
  register('execute_sql_query', sql);
  const harness = new Harness({ toolManager: manager, dispatch: async (_provider, _messages, definitions) => { calls.push(definitions[0]?.function?.name || null); return model(); } });
  const run = harness.run({ userMessage: 'có bao nhiêu giấy phép viễn thông', provider: { id: 'p', supportsToolCalling: true, profileOverrides: { tools: { native: true, reliability: 1 }, structured: { reliability: 1 }, contextWindow: 128000 } },
    enabledToolNames: ['search_schema', 'execute_sql_query'], context: { governedController: true, lockProvider: true, dbSourceId: 's', requestPlan: { outputs: { data: true } } } });
  return { run, calls };
}

test('through the harness: a silent SQL source is told to the user after one model call', async t => {
  const { run, calls } = await throughHarness(t, { model: () => answer({ kind: 'data', root: 'T_Telecom', operation: 'aggregate', measures: [count] }),
    sql: async () => { throw Object.assign(new Error('Timeout: Request failed to complete in 15000ms'), { code: 'ETIMEOUT' }); } });
  const result = await run;
  assert.deepEqual(calls, ['plan_query']);
  assert.match(result.replyText, /nguồn SQL không phản hồi/);
  assert.equal(result.trace.completionStatus, 'PARTIAL');
});

test('through the harness: a refused model key ends the request without a second round', async t => {
  const { run, calls } = await throughHarness(t, { model: () => { throw Object.assign(new Error('OpenAI/compat API HTTP 401: Missing Authentication header'), { status: 401 }); }, sql: async () => ({ rows: [] }) });
  await assert.rejects(run, /401/);
  assert.equal(calls.length, 1);
});

test('reviewed examples are found for the same question typed in shorthand', () => {
  const learning = require(`${root}training/feedback_loop`);
  const example = { id: 'e', question: 'có bao nhiêu trạm BTS', contract: { kind: 'data', root: 'T_BTS', operation: 'aggregate', measures: [count] } };
  assert.equal(learning.similarity('có bn trạm bts', example.question), 1);
  assert.deepEqual(learning.selectExamples([example], 'ht có bn trạm bts', catalogOf(['T_BTS'])).map(item => item.id), ['e']);
  assert.deepEqual(learning.selectExamples([example], 'giấy phép nào sắp hết hạn', catalogOf(['T_BTS'])), []);
});

test('schema retrieval offers every kind the question names before tables that only mention it', async t => {
  const service = require(`${root}assistant/schema_context_service`), dictionary = require(`${root}services/dictionary_service`);
  const kinds = ['viễn thông', 'bưu chính', 'đài tàu', 'mạng nội bộ', 'nghiệp dư'].map((kind, index) => ({ ...licence(`T_L${index}`, `Giấy phép ${kind}`) }));
  // Details repeat "giấy phép" in several columns, so they score higher word by word.
  const details = [0, 1, 2, 3, 4, 5].map(index => ({ ...licence(`T_D${index}`, `Thiết bị giấy phép loại ${index}`), tableDescription: 'Giấy phép: thiết bị của giấy phép' }));
  t.mock.method(dictionary, 'getGroupedTables', () => [...details, ...kinds].map(table => ({ ...table, semanticModel: { ...table.semanticModel, aliases: table.tableName.startsWith('T_D') ? ['giấy phép được cấp'] : [] } })));
  t.mock.method(dictionary, 'getTableRelationships', () => []);
  t.mock.method(dictionary, 'getGlossary', () => []);
  t.mock.method(require(`${root}services/embedding_policy`), 'enabled', () => false);
  const { selectedTables } = await service.buildSchemaContext('có bao nhiêu giấy phép được cấp', { dbSourceId: 's', forceRetrieval: true, question: 'có bao nhiêu giấy phép được cấp' });
  assert.deepEqual(kinds.map(table => table.tableName).filter(name => !selectedTables.includes(name)), []);
});

// Live 22/12: "nhà mạng nào có nhiều trạm bts nhất" → Viettel, then "giấy phép đc cấp trong tháng này". The plan over
// all seven kinds of licence was sent back only for what it said about Viettel, and came back with one kind.
const KINDS = ['T_Telecom', 'T_Postal', 'T_Radio'];
const inMonth = (value = '2026-12', evidence = 'tháng này') => name => ({ ref: `${name}.LicenseDate`, operator: 'period', value, evidence });
const ofOperator = (value = 'Viettel') => name => ({ ref: `${name}.OrganizationID->T_Org.MNO`, operator: 'eq', value, evidence: value.toLowerCase() });
const overKinds = (filters, extra = {}) => ({ kind: 'data', root: KINDS[0], operation: 'aggregate', measures: [count], filters: filters.map(filter => filter(KINDS[0])),
  also: KINDS.slice(1).map(name => ({ root: name, measures: [count], filters: filters.map(filter => filter(name)) })), ...extra });
const conditionsOf = queries => queries.map(sql => ({ table: sql.match(/FROM \[dbo\]\.\[(\w+)\]/)[1], from: sql.match(/>= '(\d{4}-\d{2})/)?.[1] || null, name: sql.match(/= N'([^']+)'/)?.[1] || null }));
const allLimited = (from, name = null) => KINDS.map(table => ({ table, from, name }));

test('a plan sent back for its context keeps every kind, however the model answers', async t => {
  const question = 'giấy phép đc cấp trong tháng này', plan = overKinds([inMonth()]);
  const oneKind = context => ({ kind: 'data', root: 'T_Telecom', operation: 'aggregate', followup: true, measures: [count], filters: [inMonth()('T_Telecom')], context });
  for (const second of [oneKind(drop), { kind: 'data', context: drop }]) {
    const { result, prompts, queries, stages, steps } = await ask(t, { question, turns: [topTurn()], contracts: [plan, second] });
    assert.equal(stages.length, 2);
    assert.match(prompts[1], /V2_CONTEXT_UNSTATED[\s\S]*send only kind=data and context/);
    assert.deepEqual(conditionsOf(queries), allLimited('2026-12'));
    assert.match(result.reply, /^Tìm thấy dữ liệu trong tháng 12\/2026 ở 3\/3 loại:/);
    assert.deepEqual(steps.find(step => step.type === 'V2_PLAN_KEPT').roots, KINDS);
  }
  // Kept instead: Viettel limits every kind, not only the first.
  for (const second of [oneKind(keep), { kind: 'data', context: keep }]) {
    const { result, queries } = await ask(t, { question, turns: [topTurn()], contracts: [plan, second] });
    assert.deepEqual(conditionsOf(queries), allLimited('2026-12', 'Viettel'));
    assert.match(result.reply, /^Tìm thấy dữ liệu của nhà mạng Viettel trong tháng 12\/2026 ở 3\/3 loại:/);
  }
});

test('a plan that was kept is stored: the same question asks the model nothing', async t => {
  pipeline.contractCache.clear();
  t.after(() => pipeline.contractCache.clear());
  const question = 'giấy phép đc cấp trong tháng này', turns = [topTurn()];
  const first = await ask(t, { question, turns, contracts: [overKinds([inMonth()]), { kind: 'data', context: drop }], cache: 'on' });
  const second = await ask(t, { question, turns, contracts: [], cache: 'on' });
  assert.deepEqual([first.stages.length, second.stages.length], [2, 0]);
  assert.deepEqual(second.queries, first.queries);
});

test('a correction to the first kind does not lose the others; a correction to them may', async t => {
  const question = 'giấy phép cấp trong tháng này', month = inMonth();
  const wrong = overKinds([month], { filters: [{ ...month('T_Telecom'), ref: 'T_Telecom.IssueDate' }] });
  const { also, ...right } = overKinds([month]);
  const kept = await ask(t, { question, contracts: [wrong, right] });
  assert.deepEqual(conditionsOf(kept.queries), allLimited('2026-12'));
  const part = overKinds([month]); part.also[0].filters[0].ref = 'T_Postal.IssueDate';
  const left = await ask(t, { question, contracts: [part, right] });
  assert.deepEqual(conditionsOf(left.queries), [{ table: 'T_Telecom', from: '2026-12', name: null }]);
});

test('a whole answer, a new value or a table that reaches the condition is used as sent', () => {
  const { settle } = require(`${root}agent/pipeline/conversation_context`);
  const context = require(`${root}agent/pipeline/conversation_context`), catalog = catalogOf(['T_Telecom', 'T_BTS', 'T_Tech', 'T_Org']);
  const scope = context.read([topTurn()]), plan = overKinds([inMonth()]);
  const go = (answer, sent = plan, code = 'V2_CONTEXT_UNSTATED') => settle({ plan: sent, code, checked: false }, answer, scope, catalog).contract;
  const whole = overKinds([inMonth()], { context: drop, output: { chart: 'bar' } });
  assert.equal(go(whole), whole);
  const clarify = { kind: 'clarify', clarification: 'x' };
  assert.equal(go(clarify), clarify);
  const other = { kind: 'data', root: 'T_Telecom', operation: 'aggregate', measures: [count], filters: [ofOperator('Mobifone')('T_Telecom')], context: [{ n: 1, use: 'replace' }] };
  assert.deepEqual(go(other).filters, other.filters);
  assert.deepEqual(go(other).also, plan.also, 'the other kinds are carried over and follow the new value (limitPart)');
  // Organisations are not reached from this table, the answer names one that does.
  const loose = { kind: 'data', root: 'T_Loose', operation: 'aggregate', measures: [count], limit: 5 }, reaches = { kind: 'data', root: 'T_BTS', operation: 'aggregate', measures: [count], context: keep };
  assert.equal(go(reaches, loose), reaches);
});

test('a follow-up on several kinds changes all of them', async t => {
  const turn = (question, filters) => ({ question, status: 'SUCCESS', dbSourceId: 's', reply: 'x', contract: overKinds(filters), result: { rowCount: 1, columns: ['Số bản ghi'], preview: [[3]] } });
  const month = turn('giấy phép cấp tháng này', [inMonth()]), operator = turn('giấy phép của viettel', [ofOperator()]), both = turn('giấy phép của viettel cấp tháng này', [inMonth(), ofOperator()]);
  const next = (question, before, contract) => ask(t, { question, turns: [before], contracts: [{ kind: 'data', followup: true, ...contract }] });
  const later = await next('còn tháng trước thì sao', month, { context: [{ n: 1, use: 'replace' }], filters: [inMonth('2026-11', 'tháng trước')('T_Telecom')] });
  assert.deepEqual(conditionsOf(later.queries), allLimited('2026-11'));
  assert.match(later.result.reply, /^Tìm thấy dữ liệu trong tháng 11\/2026 ở 3\/3 loại:/);
  assert.deepEqual(later.result.contract.also.map(part => part.filters[0].value), ['2026-11', '2026-11'], 'the question after this one reads what was asked');
  const another = await next('còn mobifone thì sao', operator, { context: [{ n: 1, use: 'replace' }], filters: [ofOperator('Mobifone')('T_Telecom')] });
  assert.deepEqual(conditionsOf(another.queries), allLimited(null, 'Mobifone'));
  const added = await next('chỉ của viettel thôi', month, { context: keep, filters: [ofOperator()('T_Telecom')] });
  assert.deepEqual(conditionsOf(added.queries), allLimited('2026-12', 'Viettel'));
  const everyone = await next('tính cho tất cả doanh nghiệp', both, { context: [{ n: 1, use: 'keep' }, { n: 2, use: 'drop', evidence: 'tất cả doanh nghiệp' }] });
  assert.deepEqual(conditionsOf(everyone.queries), allLimited('2026-12'));
});

test('a kind with its own date, its own limit or no such column', () => {
  const { limitPart, partNote } = require(`${root}agent/pipeline/conversation_context`), catalog = catalogOf(['T_Telecom', 'T_Postal', 'T_BTS', 'T_Org']);
  const day = (ref, value) => ({ ref, operator: 'period', value, evidence: 'x' });
  const before = { root: 'T_Telecom', filters: [day('T_Telecom.LicenseDate', '2026-12')] }, now = { root: 'T_Telecom', filters: [day('T_Telecom.LicenseDate', '2026-11')] };
  // The other table held the same period on another column, written as a range: the new one goes there too.
  const range = { root: 'T_Postal', filters: [{ ref: 'T_Postal.CreatedDate', operator: 'gte', value: '2026-12-01' }, { ref: 'T_Postal.CreatedDate', operator: 'lt', value: '2027-01-01' }] };
  assert.deepEqual(limitPart(range, now, catalog, { before }), []);
  assert.deepEqual(range.filters.map(item => [item.ref, item.value]), [['T_Postal.CreatedDate', '2026-11']]);
  // A limit only the first table had stays its own while it does not change.
  const free = { root: 'T_Postal', filters: [] };
  assert.deepEqual([limitPart(free, before, catalog, { before }), free.filters], [[], []]);
  // Stations have no licence date: the answer says so.
  const stations = { root: 'T_BTS', filters: [] };
  const limits = limitPart(stations, now, catalog, { before });
  assert.deepEqual([limits, stations.filters], [['Ngày cấp giấy phép = 2026-11'], []]);
  assert.equal(partNote([{ label: 'Trạm BTS', limits }, { label: 'Tuyến cáp', limits }]), 'Chưa giới hạn được theo Ngày cấp giấy phép = 2026-11 ở: Trạm BTS, Tuyến cáp.');
});
