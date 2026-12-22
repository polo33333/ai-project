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

// A tax code / identifier column may hold a company's tax code, an agency code or a person's CCCD:
// it is masked by its name, in rows, in an earlier answer's text and in its markdown table.
test('identifier columns are masked by their name, whatever the value looks like', () => {
  const vault = pii.createVault();
  const rows = JSON.stringify({ rows: [{ OrganizationName: 'Viettel Thành phố Hồ Chí Minh', TaxCode: '000.00.81.G11', OtherIdentification: '079203001234',
    'Mã số thuế (mã số doanh nghiệp)': '0312345678', Address: '285CMT8, P. Hòa Hưng', LicenseNo: '12345/GP-SKHCN', TaxCodeCount: 3 }] });
  const masked = pii.maskText(rows, vault);
  for (const value of ['000.00.81.G11', '079203001234', '0312345678']) assert.ok(!masked.includes(value), value);
  for (const value of ['Viettel Thành phố Hồ Chí Minh', '285CMT8, P. Hòa Hưng', '12345/GP-SKHCN', '"TaxCodeCount":3']) assert.ok(masked.includes(value), value);
  assert.equal(pii.restoreText(masked, vault), rows);
  assert.equal(pii.maskText(JSON.stringify({ content: rows }), vault).includes('000.00.81.G11'), false, 'a JSON text inside JSON');

  const answer = ['Kết quả, tính với nhà mạng Viettel:', '- **Mã số thuế (mã số doanh nghiệp):** 000.00.81.G11', '- MST: 0100109106', 'mst là gì?',
    '', '| Tên | Mã số thuế | Số trạm |', '|---|---|---|', '| Viettel | 0100109106-001 | 9.444 |', '| VNPT | 000.00.81.G11 | 6.700 |'].join('\n');
  const text = pii.maskText(answer, vault);
  for (const value of ['000.00.81.G11', '0100109106']) assert.ok(!text.includes(value), value);
  for (const value of ['mst là gì?', '9.444', '6.700', 'Viettel |']) assert.ok(text.includes(value), value);
  assert.equal(pii.restoreText(text, vault), answer);

  // The scope the query compiler writes for a filter, sent with the rows for the commentary and
  // shown under a code-written answer ("Phạm vi"), which later turns carry in their history.
  const scope = JSON.stringify(['Mã số thuế (mã số doanh nghiệp) = 0100109106', 'MST chứa "01001"', 'Mã số thuế: 0101234567, 0109876543',
    'Mã số thuế không phải: 0101111111', 'Tên doanh nghiệp chứa "Viettel"', 'Ngày cấp: 01/01/2026 – trước 01/01/2027']);
  const scoped = pii.maskText(scope, vault);
  for (const value of ['0100109106', '01001"', '0101234567', '0109876543', '0101111111']) assert.ok(!scoped.includes(value), value);
  for (const value of ['chứa \\"Viettel', '01/01/2026 – trước 01/01/2027']) assert.ok(scoped.includes(value), value);
  assert.equal(pii.restoreText(scoped, vault), scope);
});

test('rows sent as arrays under column names (PREVIOUS) hide the cells of identifier columns', () => {
  const vault = pii.createVault();
  const previous = [{ question: 'chi tiết nhà mạng viettel', status: 'SUCCESS', result: { columns: ['Tên doanh nghiệp/tổ chức', 'Mã số thuế (mã số doanh nghiệp)', 'Địa chỉ trụ sở chính', 'Số trạm'],
    rowCount: 2, rows: [[1, 'Viettel Thành phố Hồ Chí Minh', '000.00.81.G11', '285CMT8, P. Hòa Hưng, Tp HCM', 9444], [2, 'VNPT', 100684378, 'Hà Nội', 12]] } }];
  const text = `PREVIOUS (oldest first): ${JSON.stringify(previous)}\nQUESTION: còn vinaphone thì sao`;
  const masked = pii.maskText(text, vault);
  for (const value of ['000.00.81.G11', '100684378']) assert.ok(!masked.includes(value), value);
  for (const value of ['Viettel Thành phố Hồ Chí Minh', '285CMT8, P. Hòa Hưng, Tp HCM', '9444', '[1,', '[2,', 'QUESTION: còn vinaphone thì sao']) assert.ok(masked.includes(value), value);
  assert.equal(pii.restoreText(masked, vault).replace('"100684378"', '100684378'), text);
  // Rows without a row number, the "preview" key, and no identifier column: nothing else changes.
  const plain = JSON.stringify({ columns: ['MST', 'Tên'], preview: [['0312345678', 'A']] });
  assert.ok(!pii.maskText(plain, vault).includes('0312345678'));
  const other = JSON.stringify({ columns: ['Tên', 'Số trạm'], rows: [['Viettel', 9444]] });
  assert.equal(pii.maskText(other, vault), other);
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

// The chat shows one neutral filter step; only the admin flow page (privacyCounts) is told how many
// values of each kind were masked, again whenever a later call masks more, and never the values.
test('the filter step is neutral in the chat and counts masked values on the flow page only', async () => {
  const governance = require('../src/backend/governance/context');
  const { privacyReporter } = require('../src/backend/assistant/core');
  const ask = async withCounts => {
    const events = [];
    await governance.run(async () => {
      governance.current().reportPrivacy = privacyReporter(event => events.push(event), withCounts);
      const call = async messages => ({ content: 'ok', sent: messages });
      await pii.run(REMOTE, [{ role: 'user', content: 'tìm dn có mst 0312345670' }], {}, call);
      await pii.run(REMOTE, [{ role: 'user', content: JSON.stringify({ rows: [{ TaxCode: '0312345670', Phone: PHONE }] }) }], {}, call);
    });
    return events;
  };
  const chat = await ask(false);
  assert.equal(chat.length, 1);
  assert.deepEqual([chat[0].label, chat[0].items], ['Đã chuẩn bị yêu cầu', []]);
  const flow = await ask(true);
  assert.deepEqual(flow.map(event => event.label), ['Đã che 1 giá trị trước khi gửi mô hình bên ngoài', 'Đã che 2 giá trị trước khi gửi mô hình bên ngoài']);
  assert.deepEqual(flow[1].items, ['Số điện thoại: 1', 'Số định danh (CCCD/CMND, mã số thuế, mã định danh): 1']);
  assert.ok(!JSON.stringify(flow).includes('0312345670') && !JSON.stringify(flow).includes(PHONE));
});
