'use strict';
// Phone numbers, citizen ID numbers and coordinates never reach a remote provider: each path that
// sends data to a model is checked with the real outgoing messages (assistant/pii_pseudonymizer.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const pii = require('../src/backend/assistant/pii_pseudonymizer');

const PHONE = '0912345678', PHONE2 = '0987654321', CCCD = '001203004567', LAT = '10.776889', LNG = '106.700981';
const REMOTE = { id: 'remote-1', name: 'Remote', model: 'm', baseUrl: 'https://api.example.test/v1', apiKey: 'k', supportsToolCalling: true };
const LOCAL = { id: 'local-1', name: 'Ollama', model: 'qwen', baseUrl: 'http://localhost:11434', type: 'Ollama (Local)' };
const raw = value => [PHONE, PHONE2, CCCD, LAT, LNG].filter(item => JSON.stringify(value).includes(item));

test('phone, citizen ID and coordinate values are replaced; amounts, dates and codes are kept', () => {
  const vault = pii.createVault();
  const text = JSON.stringify({ question: `SĐT 0912 345 678 hoặc +84 912 345 678, cccd ${CCCD}, cmnd: 123456789, trạm gần ${LAT}, ${LNG}`,
    rows: [{ Phone: PHONE, CMND: '987654321', Lat: 10.7769, KinhDo: '106.7', Amount: 150000000, Rate: 3.1415, Date: '2026-12-15', Lic: '12/GP-BTTTT', latest: 12.5 }] });
  const masked = pii.maskText(text, vault);
  assert.deepEqual(raw(masked), []);
  for (const value of ['0912 345 678', '+84 912 345 678', '123456789', '987654321', '10.7769', '106.7']) assert.ok(!masked.includes(value), value);
  for (const value of ['150000000', '3.1415', '2026-12-15', '12/GP-BTTTT', '12.5']) assert.ok(masked.includes(value), value);
  assert.match(masked, /\[PHONE_1\][\s\S]*\[IDNO_1\][\s\S]*\[COORD_1\]/);
  assert.equal(pii.restoreText(masked, vault), text);
  assert.equal(pii.restoreText('mã lạ [PHONE_99]', vault), 'mã lạ [PHONE_99]', 'an unknown placeholder is left as written');
});

test('only a remote provider is guarded, and the switch turns it off', t => {
  assert.equal(pii.guard(LOCAL), null);
  assert.ok(pii.guard(REMOTE));
  process.env.AI_PII_PSEUDONYMIZE = 'false';
  t.after(() => { delete process.env.AI_PII_PSEUDONYMIZE; });
  assert.equal(pii.guard(REMOTE), null);
});

test('the note is added only to a call carrying placeholders; one value keeps one placeholder in a request', async () => {
  const governance = require('../src/backend/governance/context');
  await governance.run(async () => {
    const first = pii.guard(REMOTE).outgoing([{ role: 'system', content: 'rules' }, { role: 'user', content: `gọi ${PHONE}` }]);
    assert.match(first[0].content, /\[PHONE_n\]/);
    assert.equal(first[1].content, 'gọi [PHONE_1]');
    const second = pii.guard(REMOTE).outgoing([{ role: 'system', content: 'rules' }, { role: 'user', content: `lại ${PHONE}, thêm ${PHONE2}` }]);
    assert.equal(second[1].content, 'lại [PHONE_1], thêm [PHONE_2]');
    const plain = pii.guard(REMOTE).outgoing([{ role: 'system', content: 'rules' }, { role: 'user', content: 'xin chào' }]);
    assert.equal(plain[0].content, 'rules');
  });
});

test('a placeholder cut between streamed chunks is shown with its real value', async () => {
  const shown = [];
  const result = await pii.run(REMOTE, [{ role: 'user', content: `số ${PHONE}` }], { onAnswer: delta => shown.push(delta) }, async (messages, options) => {
    assert.deepEqual(raw(messages), []);
    for (const chunk of ['Số của bạn là [PHO', 'NE_1', '] nhé']) options.onAnswer(chunk);
    return { content: 'Số của bạn là [PHONE_1] nhé' };
  });
  assert.equal(shown.join(''), `Số của bạn là ${PHONE} nhé`);
  assert.equal(result.content, `Số của bạn là ${PHONE} nhé`);
});

// The provider dispatcher used by every feature: the request body leaves without the values and
// the answer comes back with them, its tool call arguments included.
test('dispatchToProvider sends placeholders to a remote provider and restores its answer and tool calls', async t => {
  const usage = require('../src/backend/services/ai_usage_service');
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const original = usage.service, directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-usage-'));
  usage.service = new usage.AiUsageService({ directory });
  const originalFetch = global.fetch, bodies = [];
  t.after(() => { usage.service = original; global.fetch = originalFetch; fs.rmSync(directory, { recursive: true, force: true }); });
  global.fetch = async (url, init) => {
    const body = JSON.parse(init.body); bodies.push(body);
    if (String(url).includes('11434')) return new Response(JSON.stringify({ message: { content: 'ok' }, done: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    return new Response(JSON.stringify({ choices: [{ message: { content: 'Trạm ở [COORD_1], [COORD_2], liên hệ [PHONE_1].',
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 'execute_sql_query', arguments: JSON.stringify({ sql: "SELECT * FROM T WHERE Phone = N'[PHONE_1]'" }) } }] } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const governance = require('../src/backend/governance/context');
  const adapters = require('../src/backend/assistant/adapters');
  const messages = [{ role: 'user', content: `Trạm nào ở ${LAT}, ${LNG} có số ${PHONE}?` }];
  const response = await governance.run(() => { governance.setPrincipal({ subject: 'account:pii', role: 'admin' }); return adapters.dispatchToProvider(REMOTE, messages, []); });
  assert.deepEqual(raw(bodies[0]), [], 'the remote provider never receives the values');
  assert.equal(response.content, `Trạm ở ${LAT}, ${LNG}, liên hệ ${PHONE}.`);
  assert.match(response.tool_calls[0].function.arguments, new RegExp(PHONE));
  await governance.run(() => { governance.setPrincipal({ subject: 'account:pii', role: 'admin' }); return adapters.dispatchToProvider(LOCAL, messages, []); });
  assert.ok(JSON.stringify(bodies[1]).includes(PHONE), 'a local model on this machine gets the data as it is');
});

// ─── v2 paths: question, PREVIOUS and the commentary ─────────────────────────
const table = { tableId: 's::torg', tableName: 'TOrg', schemaName: 'dbo', dbSourceId: 's', isActive: true, semanticModel: { entity: 'Tổ chức', summaryFields: ['Name', 'Phone'] },
  columns: [{ columnName: 'ID', dataType: 'INT', isPrimaryKey: true, displayName: 'ID' }, { columnName: 'Name', dataType: 'NVARCHAR', displayName: 'Tên' },
    { columnName: 'Phone', dataType: 'NVARCHAR', displayName: 'Số điện thoại' }, { columnName: 'Lat', dataType: 'FLOAT', displayName: 'Vĩ độ' }] };
const call = (name, args) => ({ tool_calls: [{ id: `${name}-1`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });

async function runV2(t, { question, contracts, rows = [], turns = [], narration = '' }) {
  process.env.HARNESS_PIPELINE = 'v2';
  t.after(() => { delete process.env.HARNESS_PIPELINE; });
  t.mock.method(require('../src/backend/services/dictionary_service'), 'getGroupedTables', () => [table]);
  t.mock.method(require('../src/backend/services/relationship_service'), 'verifiedRelationships', () => []);
  const Harness = require('../src/backend/agent/harness/guarded_agent_harness');
  const Base = require('../src/backend/agent/tools/base_tool');
  const Manager = require('../src/backend/agent/tools/tool_manager');
  const manager = new Manager(), seen = { sql: [], sent: [] };
  const register = (name, run) => { const tool = new Base({ name, description: name, parameters: { type: 'object' } }); tool.run = run; manager.registerTool(tool); };
  register('search_schema', async () => ({ mode: 'data', dbSourceId: 's', selectedTables: ['TOrg'], tableDirectory: [{ tableName: 'TOrg' }], intentCatalog: [], tables: [] }));
  register('execute_sql_query', async args => { seen.sql.push(args.sql); return { sql: args.sql, rows }; });
  const pending = [...contracts];
  // The same guard dispatchToProvider applies, around a fixture model.
  const dispatch = (_provider, messages, definitions, _signal, options = {}) => pii.run(REMOTE, messages, options, async outgoing => {
    seen.sent.push({ stage: options.stage, messages: outgoing });
    if (definitions[0]?.function?.name === 'plan_query') return call('plan_query', pending.shift());
    return { content: options.stage === 'v2_narration' ? narration : '' };
  });
  const result = await new Harness({ toolManager: manager, dispatch }).run({ userMessage: question, provider: { id: 'fixture', supportsToolCalling: true },
    enabledToolNames: ['search_schema', 'execute_sql_query'],
    context: { governedController: true, lockProvider: true, dbSourceId: 's', requestPlan: { outputs: { data: true } }, resolutionContext: { candidates: [], recent: [], turns } } });
  return { result, seen };
}

test('the question reaches the contract model as placeholders; the filter it writes runs with the real value', async t => {
  const { result, seen } = await runV2(t, { question: `tổ chức nào có số điện thoại ${PHONE}`,
    rows: [{ 'Tên': 'Công ty A', 'Số điện thoại': PHONE }],
    contracts: [{ kind: 'data', root: 'TOrg', operation: 'list', filters: [{ ref: 'TOrg.Phone', operator: 'eq', value: '[PHONE_1]', evidence: '[PHONE_1]' }] }] });
  const contractCall = seen.sent.find(item => item.stage === 'v2_contract');
  assert.ok(JSON.stringify(contractCall.messages).includes('[PHONE_1]'));
  assert.deepEqual(seen.sent.flatMap(item => raw(item.messages)), []);
  assert.ok(seen.sql.some(sql => sql.includes(PHONE)), 'the SQL filter uses the real phone number');
  assert.equal(result.trace.pipeline, 'v2');
  assert.match(result.replyText, new RegExp(PHONE));
});

test('rows of earlier answers (PREVIOUS) reach the contract model as placeholders', async t => {
  const previous = { question: 'danh sách tổ chức', status: 'SUCCESS', dbSourceId: 's', contract: { kind: 'data', root: 'TOrg', operation: 'list' },
    result: { rowCount: 2, columns: ['Tên', 'Số điện thoại', 'CCCD', 'Vĩ độ'], preview: [['Công ty A', PHONE, CCCD, Number(LAT)], ['Công ty B', PHONE2, '', null]] } };
  const { seen } = await runV2(t, { question: 'công ty đầu tiên tên gì', turns: [previous], rows: [{ 'Tên': 'Công ty A' }],
    contracts: [{ kind: 'data', root: 'TOrg', operation: 'list', fields: ['TOrg.Name'] }] });
  const contractCall = seen.sent.find(item => item.stage === 'v2_contract');
  assert.ok(JSON.stringify(contractCall.messages).includes('Công ty A'), 'the rows are in the prompt');
  assert.deepEqual(raw(contractCall.messages), []);
  assert.match(JSON.stringify(contractCall.messages), /\[PHONE_1\][\s\S]*\[IDNO_1\][\s\S]*\[COORD_1\]/);
});

test('the commentary model gets the rows as placeholders and its text shows the real values', async t => {
  const { result, seen } = await runV2(t, { question: 'số bản ghi theo số điện thoại',
    rows: [{ 'Số điện thoại': PHONE, 'Số bản ghi': 3 }, { 'Số điện thoại': PHONE2, 'Số bản ghi': 5 }],
    narration: 'Số [PHONE_2] có nhiều bản ghi nhất (5).',
    contracts: [{ kind: 'data', root: 'TOrg', operation: 'aggregate', measures: [{ ref: '*', aggregation: 'COUNT' }], groupBy: [{ ref: 'TOrg.Phone' }] }] });
  const narration = seen.sent.find(item => item.stage === 'v2_narration');
  assert.ok(narration, 'the commentary was asked for');
  assert.deepEqual(raw(narration.messages), []);
  assert.match(JSON.stringify(narration.messages), /\[PHONE_1\][\s\S]*\[PHONE_2\]/);
  assert.match(result.replyText, new RegExp(`\\*\\*Nhận xét:\\*\\* Số ${PHONE2} có nhiều bản ghi nhất \\(5\\)\\.`));
});

// ─── agent loop: SQL tool results ────────────────────────────────────────────
test('SQL rows returned to the agent loop reach the model as placeholders', async () => {
  const Harness = require('../src/backend/agent/harness/guarded_agent_harness');
  const Base = require('../src/backend/agent/tools/base_tool');
  const Manager = require('../src/backend/agent/tools/tool_manager');
  const manager = new Manager();
  const register = (name, run) => { const tool = new Base({ name, description: name,
    parameters: { type: 'object', properties: { sql: { type: 'string' }, query: { type: 'string' } } } }); tool.run = run; manager.registerTool(tool); };
  register('list_workflows', async () => ({ workflows: [] }));
  register('search_schema', async () => ({ mode: 'data', dbSourceId: 'fixture', selectedTables: ['Records'],
    tables: [{ tableName: 'Records', columns: [{ name: 'Phone' }, { name: 'Lat' }, { name: 'Lng' }, { name: 'CCCD' }] }] }));
  register('execute_sql_query', async args => ({ sql: args.sql, dbSourceId: 'fixture',
    rows: [{ Phone: PHONE, Lat: Number(LAT), Lng: Number(LNG), CCCD }] }));
  const responses = [call('list_workflows', {}), call('search_schema', { query: 'Records' }),
    call('execute_sql_query', { sql: 'SELECT Phone, Lat, Lng, CCCD FROM Records' })];
  const sent = [], received = [];
  const dispatch = (_provider, messages, _definitions, _signal, options = {}) => pii.run(REMOTE, messages, options, async outgoing => {
    sent.push(structuredClone(outgoing));
    return responses.shift() || { content: 'Liên hệ [PHONE_1], trạm tại [COORD_1], [COORD_2].' };
  }).then(response => { received.push(response); return response; });
  await new Harness({ toolManager: manager, dispatch }).run({ userMessage: 'thông tin liên hệ', provider: { id: 'fixture', supportsToolCalling: true },
    context: { governedController: true, lockProvider: true, dbSourceId: 'fixture', mode: 'data', requestPlan: {
      table: 'Records', intent: 'list', schemaColumns: ['Phone', 'Lat', 'Lng', 'CCCD'], outputs: { data: true }, schemaScope: { filters: [] },
      conversationState: { operation: 'list', requestedAttributes: [] } } } });
  const afterSql = sent.filter(messages => messages.some(message => message.role === 'tool' && /PHONE_|COORD_|IDNO_/.test(String(message.content))));
  assert.ok(afterSql.length, 'the SQL rows were sent back to the model');
  assert.deepEqual(sent.flatMap(messages => raw(messages)), []);
  assert.ok(received.some(response => response.content === `Liên hệ ${PHONE}, trạm tại ${LAT}, ${LNG}.`));
});
