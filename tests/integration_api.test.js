'use strict';
// Integration API (RFC 6750 Bearer, RFC 9457 errors, CloudEvents) and the
// host action manifest / host_action tool.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');

process.env.BOOTSTRAP_ADMIN_PASSWORD ||= 'integration-api-test-password';
process.env.INTEGRATION_ISSUER = 'https://ai.test';
process.env.INTEGRATION_DEV_MODE = 'false';

const clients = require('../src/backend/integrations/clients');
const actions = require('../src/backend/integrations/actions');
const assertion = require('../src/backend/integrations/assertion');
const routes = require('../src/backend/integrations/routes');
const api = require('../src/backend/integrations/api');
const events = require('../src/backend/integrations/events');
const jwtLib = require('../src/backend/integrations/jwt');

const ORIGIN = 'https://host.example';
const TOKEN_ENDPOINT = 'https://ai.test/integrations/oauth/token';
const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const schema = (properties, required = []) => ({ $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', properties, required, additionalProperties: false });
const MANIFEST = {
  manifest_version: '1.0',
  actions: [
    { id: 'map.open', title: 'Mở bản đồ', description: 'Mở bản đồ tra cứu.', params: schema({}), requires: 'Map.View', confirm: true },
    { id: 'map.focus', title: 'Xem trên bản đồ', description: 'Mở bản đồ tại tọa độ.', params: schema({ lat: { type: 'number', minimum: 8.3, maximum: 11.8 }, lng: { type: 'number', minimum: 105.8, maximum: 108 }, title: { type: 'string', maxLength: 100 } }, ['lat', 'lng']), requires: 'Map.View', confirm: true },
    { id: 'page.detail', title: 'Mở chi tiết', description: 'Mở chi tiết một bản ghi.', params: schema({ page: { enum: ['telecomLicense', 'bts'] }, id: { type: 'integer', minimum: 1 } }, ['page', 'id']),
      requires: { param: 'page', entitlements: { telecomLicense: 'Manage_TelecomLicense.View', bts: 'Manage_BTS.View' } }, confirm: true }
  ]
};

function sign(claims = {}) {
  const t = Math.floor(Date.now() / 1000);
  return jwtLib.sign({ alg: 'RS256', typ: 'JWT', kid: 'k1' }, { iss: 'host', sub: 'user-1', aud: TOKEN_ENDPOINT, iat: t, exp: t + 120,
    jti: crypto.randomBytes(16).toString('hex'), kh_data_scope: {}, entitlements: ['Map.View', 'Manage_BTS.View'], name: 'Người dùng 1', ...claims }, rsa.privateKey);
}

let base, server, chatCalls;
const core = require('../src/backend/assistant').core;
test.before(async () => {
  const router = require('../src/backend/routes/router');
  server = http.createServer((req, res) => router.handleRequest(req, res));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });

test.beforeEach(t => {
  for (const client of [...clients.list()]) clients.remove(client.client_id);
  clients.create({ client_id: 'host', client_name: 'Host', scope: 'chat chat:data actions feedback', kh_allowed_origins: [ORIGIN],
    jwks: { keys: [{ ...rsa.publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256' }] }, kh_action_manifest: MANIFEST });
  routes.resetForTests(); api.resetForTests(); assertion.resetForTests();
  chatCalls = [];
  t.mock.method(core, 'chat', async (question, options) => {
    const governance = require('../src/backend/governance/context');
    const tool = require('../src/backend/agent').defaultToolManager.getTool('host_action');
    const toolNames = require('../src/backend/agent').defaultToolManager.getToolDefinitions({ permissions: ['sql:read', 'knowledge:read'] }).map(item => item.function?.name || item.name);
    chatCalls.push({ question, options, principal: governance.current()?.principal, definition: tool.toDefinition(), toolNames });
    const proposal = await tool.execute({ action: 'page.detail', params: { page: 'bts', id: 42 }, label: 'Mở trạm <b>42</b>' }, {});
    return { success: true, replyText: 'Đây là trạm 42.', toolCalls: [{ toolName: 'host_action', args: {}, success: proposal.success, result: proposal.result }],
      trace: { completionStatus: 'SUCCESS' } };
  });
});

async function token(claims, scope) {
  const body = new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: sign(claims) });
  if (scope) body.set('scope', scope);
  const response = await fetch(`${base}/integrations/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
  const data = await response.json();
  assert.equal(response.status, 200, JSON.stringify(data));
  return data.access_token;
}

function call(path, accessToken, body, headers = {}) {
  return fetch(`${base}/api/v1/integrations/${path}`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}), ...headers }, body: JSON.stringify(body) });
}

test('chat returns the answer, the proposed buttons and an audit id; principal and tools follow the token', async () => {
  const response = await call('chat', await token(), { question: 'Trạm 42 ở đâu?', sessionId: 'session-1' }, { Origin: ORIGIN, traceparent: `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01` });
  const data = await response.json();
  assert.equal(response.status, 200, JSON.stringify(data));
  assert.equal(response.headers.get('access-control-allow-origin'), ORIGIN);
  assert.equal(data.reply, 'Đây là trạm 42.');
  assert.deepEqual(data.actions, [{ id: 'page.detail', params: { page: 'bts', id: 42 }, label: 'Mở trạm b42/b' }]);
  assert.equal(data.traceId, 'a'.repeat(32));
  assert.ok(data.auditId);
  const [seen] = chatCalls;
  assert.equal(seen.principal.channel, 'integration');
  assert.equal(seen.principal.subject, 'integration:host:user-1');
  assert.deepEqual(seen.options.permissions, ['sql:read', 'knowledge:read']);
  // Only actions the user is entitled to; the enum of page.detail narrows to "bts".
  assert.deepEqual(seen.definition.function.parameters.properties.action.enum, ['map.open', 'map.focus', 'page.detail']);
  assert.match(seen.definition.function.description, /"enum":\["bts"\]/);
  // Workflows are off for integration clients (their principal is not a KnowledgeHub account).
  assert.ok(seen.toolNames.includes('host_action'));
  assert.ok(!seen.toolNames.some(name => ['list_workflows', 'run_workflow', 'get_workflow_status', 'resume_workflow', 'cancel_workflow'].includes(name)));
});

test('a question back to the user reaches the widget marked as clarify, so it stays in the conversation', async t => {
  t.mock.method(core, 'chat', async () => ({ success: true, replyText: 'Bạn muốn xem loại giấy phép nào?', toolCalls: [],
    disposition: 'clarify', trace: { completionStatus: 'PARTIAL' } }));
  const response = await call('chat', await token(), { question: 'giấy phép cấp ngày hôm qua', sessionId: 'session-1' }, { Origin: ORIGIN });
  const data = await response.json();
  assert.equal(response.status, 200, JSON.stringify(data));
  assert.equal(data.completionStatus, 'PARTIAL');
  assert.equal(data.answerEnvelope.disposition, 'clarify');
  // The widget keeps a clarify turn in the history it sends with the next question.
  const widget = require('node:fs').readFileSync(require('node:path').join(__dirname, '../src/frontend/embed-client/knowledgehub-chat.js'), 'utf8');
  assert.match(widget, /function keepsTurn\(data\) \{ return data\?\.completionStatus === 'SUCCESS' \|\| isClarify\(data\); \}/);
  assert.doesNotMatch(widget, /history\.push\(\.\.\.pair\)[^\n]*completionStatus === 'SUCCESS'|completionStatus === 'SUCCESS'\) history\.push/);
});

test('the next questions an answer offers reach the widget, which asks one when it is pressed', async t => {
  t.mock.method(core, 'chat', async () => ({ success: true, replyText: '**Giấy phép đài tàu**\n\n**Số bản ghi:** 4', toolCalls: [],
    followupSuggestions: [{ speaker: 'user', label: 'Liệt kê giấy phép đài tàu', prompt: 'Liệt kê giấy phép đài tàu ngày 03/12/2026', icon: 'fa-list' }, { label: 'no prompt' }],
    trace: { completionStatus: 'SUCCESS' } }));
  const response = await call('chat', await token(), { question: 'giấy phép cấp ngày 03/12/2026', sessionId: 'session-1' }, { Origin: ORIGIN });
  const data = await response.json();
  assert.equal(response.status, 200, JSON.stringify(data));
  assert.deepEqual(data.followupSuggestions, [{ label: 'Liệt kê giấy phép đài tàu', prompt: 'Liệt kê giấy phép đài tàu ngày 03/12/2026' }]);
  const widget = require('node:fs').readFileSync(require('node:path').join(__dirname, '../src/frontend/embed-client/knowledgehub-chat.js'), 'utf8');
  assert.match(widget, /renderSuggestions\(answerNode, data\.followupSuggestions\)/);
  assert.match(widget, /button\.onclick = \(\) => submitEmbedQuestion\(String\(item\.prompt\)\)/);
});

test('a navigation request gets buttons from the action planner without running the answer pipeline', async t => {
  const adapters = require('../src/backend/assistant/adapters');
  const dispatch = t.mock.method(adapters, 'dispatchToProvider', async (provider, messages, tools) => ({
    content: 'Mời bạn bấm nút để mở bản đồ.', finish_reason: 'STOP', usage: null,
    tool_calls: tools.length ? [{ type: 'function', function: { name: 'host_action', arguments: JSON.stringify({ action: 'map.open', params: {}, label: 'Mở bản đồ' }) } },
      { type: 'function', function: { name: 'host_action', arguments: JSON.stringify({ action: 'page.detail', params: { page: 'telecomLicense', id: 1 } }) } }] : []
  }));
  t.mock.method(require('../src/backend/services/ai_provider_manager'), 'getActiveProvider', () => ({ id: 'test-provider', name: 'Test', model: 'test' }));
  const response = await call('chat', await token(), { question: 'Mở bản đồ tra cứu cho tôi' });
  const data = await response.json();
  assert.equal(response.status, 200, JSON.stringify(data));
  // The answer comes from the action itself, not from the model's prose.
  assert.equal(data.reply, 'Mở bản đồ.');
  // page.detail for telecomLicense is dropped: the user lacks Manage_TelecomLicense.View.
  assert.deepEqual(data.actions, [{ id: 'map.open', params: {}, label: 'Mở bản đồ' }]);
  assert.equal(chatCalls.length, 0, 'the answer pipeline did not run');
  assert.equal(dispatch.mock.calls[0].arguments[2][0].function.name, 'host_action');
});

test('client skills: answer skills reach the principal, action skills the planner, both recorded in the audit', async t => {
  clients.update('host', { ...clients.get('host'), kh_skills: [
    { id: 'map-page', name: 'Trang bản đồ', applies_to: ['actions'], when: { paths: ['/Map'] }, instructions: 'Đang ở bản đồ thì mở bản đồ.' },
    { id: 'count', name: 'Đếm', applies_to: ['answer'], when: { keywords: ['bao nhieu'] }, instructions: 'Nêu số trước.' }] });
  await call('chat', await token(), { question: 'Có bao nhiêu trạm?' });
  assert.equal(chatCalls[0].principal.integration.skills.answer, '- Đếm: Nêu số trước.');
  const adapters = require('../src/backend/assistant/adapters');
  const dispatch = t.mock.method(adapters, 'dispatchToProvider', async () => ({ content: '', tool_calls: [{ type: 'function', function: { name: 'host_action', arguments: JSON.stringify({ action: 'map.open', params: {} }) } }] }));
  t.mock.method(require('../src/backend/services/ai_provider_manager'), 'getActiveProvider', () => ({ id: 'test-provider', name: 'Test', model: 'test' }));
  const response = await call('chat', await token(), { question: 'Mở bản đồ', context: { page: { title: 'Bản đồ', path: '/Map/Index' } } });
  assert.equal(response.status, 200);
  assert.match(dispatch.mock.calls[0].arguments[1][0].content, /Hướng dẫn riêng của hệ thống này:?[^]*- Trang bản đồ: Đang ở bản đồ thì mở bản đồ\./);
  const audit = require('../src/backend/services/logger_service').chatHistory[0];
  assert.equal(audit.question, 'Mở bản đồ');
  assert.deepEqual(audit.requestPayload.skills, { answer: [], actions: ['map-page'] });
});

test('a restricted data scope without a mapping, or a token without chat:data, reads no data', async () => {
  await call('chat', await token({ kh_data_scope: { ward: [12] } }), { question: 'Có bao nhiêu trạm?' });
  await call('chat', await token({}, 'chat actions'), { question: 'Có bao nhiêu trạm?' });
  assert.deepEqual(chatCalls.map(item => item.options.permissions), [[], []]);
});

test('a restricted data scope the client maps reads data inside that scope only', async () => {
  const current = clients.get('host');
  clients.update('host', { ...current, kh_data_scope_mapping: { ward: { T_BTS: 'WardID' }, unscoped: ['M_Master'] },
    kh_entitlement_tables: { 'Manage_TelecomLicense.View': ['T_TelecomLicense'] } });
  await call('chat', await token({ kh_data_scope: { ward: [12] } }), { question: 'Có bao nhiêu trạm?' });
  await call('chat', await token({ kh_data_scope: { organization: [3] } }), { question: 'Có bao nhiêu trạm?' });
  assert.deepEqual(chatCalls.map(item => item.options.permissions), [['sql:read', 'knowledge:read'], []]);
  const restriction = chatCalls[0].principal.dataRestriction;
  assert.deepEqual(restriction.dimensions, { ward: [12] });
  assert.deepEqual(restriction.allow, ['m_master', 't_bts']);
  assert.deepEqual(restriction.deny, ['t_telecomlicense'], 'the user lacks Manage_TelecomLicense.View');
});

test('Bearer errors follow RFC 6750 and API errors RFC 9457', async () => {
  const missing = await call('chat', null, { question: 'x' });
  assert.equal(missing.status, 401);
  assert.match(missing.headers.get('www-authenticate'), /^Bearer realm="knowledgehub"/);
  assert.equal(missing.headers.get('content-type'), 'application/problem+json; charset=UTF-8');
  const invalid = await call('chat', 'abc.def.ghi', { question: 'x' });
  assert.match(invalid.headers.get('www-authenticate'), /error="invalid_token"/);
  const noFeedbackScope = await call('feedback', await token({}, 'chat'), { auditId: 'x', rating: 'like' });
  assert.equal(noFeedbackScope.status, 403);
  assert.match(noFeedbackScope.headers.get('www-authenticate'), /error="insufficient_scope", error_description="[^"]+", scope="feedback"/);
  const wrongOrigin = await call('chat', await token(), { question: 'x' }, { Origin: 'https://evil.example' });
  assert.equal(wrongOrigin.status, 403);
  const empty = await call('chat', await token(), { question: '  ' });
  assert.equal(empty.status, 400);
  assert.equal((await empty.json()).status, 400);
  const preflight = await fetch(`${base}/api/v1/integrations/chat`, { method: 'OPTIONS', headers: { Origin: ORIGIN, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type' } });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get('access-control-allow-headers'), /Authorization/);
  const deniedPreflight = await fetch(`${base}/api/v1/integrations/chat`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } });
  assert.equal(deniedPreflight.status, 403);
});

test('per-user limits from kh_limits return 429 with Retry-After', async () => {
  clients.update('host', { ...clients.get('host'), kh_limits: { per_user_per_minute: 1 } });
  const access = await token();
  assert.equal((await call('chat', access, { question: 'một' })).status, 200);
  const limited = await call('chat', access, { question: 'hai' });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
});

test('feedback and action events only for answers of the same user', async () => {
  const own = await token();
  const answer = await (await call('chat', own, { question: 'Trạm 42?' })).json();
  assert.equal((await call('feedback', own, { auditId: answer.auditId, rating: 'like' })).status, 200);
  const other = await token({ sub: 'user-2' });
  assert.equal((await call('feedback', other, { auditId: answer.auditId, rating: 'like' })).status, 404);
  const cloudEvent = { specversion: '1.0', id: 'evt-1', source: ORIGIN, type: 'kh.action.executed', subject: answer.auditId, data: { action: 'page.detail', params: { page: 'bts', id: 42 }, status: 'ok' } };
  const accepted = await call('events', own, cloudEvent, { 'Content-Type': 'application/cloudevents+json' });
  assert.equal(accepted.status, 202);
  assert.equal(events.list('host')[0].action, 'page.detail');
  assert.equal((await call('events', own, { ...cloudEvent, data: { ...cloudEvent.data, action: 'map.open' } }, { 'Content-Type': 'application/cloudevents+json' })).status, 404);
  assert.equal((await call('events', other, cloudEvent, { 'Content-Type': 'application/cloudevents+json' })).status, 404);
  assert.equal((await call('events', own, { ...cloudEvent, specversion: '0.3' }, { 'Content-Type': 'application/cloudevents+json' })).status, 400);
});

test('action manifest validation, entitlement filtering and proposals', () => {
  const ok = actions.normalizeManifest(MANIFEST);
  assert.equal(ok.actions.length, 3);
  const bad = (change, pattern) => assert.throws(() => actions.normalizeManifest({ ...MANIFEST, actions: [{ ...MANIFEST.actions[0], ...change }] }), pattern);
  bad({ confirm: false }, /confirm/);
  bad({ params: { type: 'object', properties: {} } }, /additionalProperties/);
  bad({ params: schema({ q: { type: 'string' } }) }, /maxLength/);
  bad({ params: schema({ q: { type: 'object' } }) }, /string, integer/);
  bad({ params: { ...schema({}), $schema: 'http://json-schema.org/draft-07/schema#' } }, /2020-12/);
  bad({ id: 'Bad Id' }, /Mã thao tác/);
  assert.throws(() => actions.normalizeManifest({ ...MANIFEST, actions: [{ ...MANIFEST.actions[2], requires: { param: 'page', entitlements: { bts: 'Manage_BTS.View' } } }] }), /thiếu quyền/);
  assert.deepEqual(actions.forUser(ok, ['Manage_TelecomLicense.View']).map(item => item.id), ['page.detail']);
  assert.deepEqual(actions.forUser(ok, ['Manage_TelecomLicense.View'])[0].params.properties.page.enum, ['telecomLicense']);
  assert.deepEqual(actions.forUser(ok, []).map(item => item.id), []);
  assert.equal(actions.forUser(ok, ['*']).length, 3);
  const offered = actions.forUser(ok, ['Map.View']);
  assert.equal(actions.propose(offered, { action: 'map.focus', params: { lat: 10.8, lng: 106.7 } }).ok, true);
  assert.equal(actions.propose(offered, { action: 'map.focus', params: { lat: 50, lng: 106.7 } }).ok, false);
  // Coordinates copied from a text column are coerced to numbers.
  assert.deepEqual(actions.propose(offered, { action: 'map.focus', params: { lat: '10.49388', lng: '107.17055' } }).proposal.params, { lat: 10.49388, lng: 107.17055 });
  assert.equal(actions.propose(offered, { action: 'map.focus', params: { lat: 'abc', lng: '107' } }).ok, false);
  assert.equal(actions.propose(offered, { action: 'map.focus', params: { lat: 10.8, lng: 106.7, url: 'javascript:alert(1)' } }).ok, false);
  assert.equal(actions.propose(offered, { action: 'page.detail', params: { page: 'bts', id: 1 } }).ok, false, 'not entitled');
  // Labels stay short: a long one falls back to the host's action title, the details belong in the answer.
  const focus = { action: 'map.focus', params: { lat: 10.8, lng: 106.7 } };
  assert.equal(actions.propose(offered, { ...focus, label: '  Xem   vị trí ' }).proposal.label, 'Xem vị trí');
  const title = offered.find(item => item.id === 'map.focus').title;
  assert.equal(actions.propose(offered, { ...focus, label: 'Mở bản đồ trạm 5G MobiFone ở phường Tân Sơn Hòa' }).proposal.label, title);
  assert.equal(actions.propose(offered, focus).proposal.label, title);
});

test('record ids: the shown list query is re-run with the primary key and coordinates for the action planner only', async () => {
  const recordIds = require('../src/backend/integrations/record_ids');
  const dictionary = { getGroupedTables: () => [{ isActive: true, schemaName: 'dbo', tableName: 'T_BTS',
    columns: [{ columnName: 'BTSStationID', isPrimaryKey: true }, { columnName: 'BTSName' }, { columnName: 'Latitude' }, { columnName: 'Longitude' }] }] };
  let executed;
  const toolManager = { executeTool: async (name, args) => { executed = { name, args }; return { success: true, result: { rows: [{ 'Mã bản ghi (id)': 7, 'Vĩ độ (lat)': '10.77', 'Kinh độ (lng)': '106.70', 'Tên trạm': 'A' }] } }; } };
  const sql = 'SELECT TOP 100 t0.[BTSName] AS [Tên trạm] FROM [dbo].[T_BTS] t0 WHERE t0.[BTSName] LIKE N\'%A%\' ORDER BY t0.[BTSName] ASC';
  const result = await recordIds.enrich({ sqlExecutions: [{ sql, rows: [{ 'Tên trạm': 'A' }] }], dictionary, toolManager });
  assert.equal(executed.name, 'execute_sql_query');
  assert.equal(executed.args.sql, 'SELECT TOP 100 t0.[BTSStationID] AS [Mã bản ghi (id)], t0.[Latitude] AS [Vĩ độ (lat)], t0.[Longitude] AS [Kinh độ (lng)], t0.[BTSName] AS [Tên trạm] FROM [dbo].[T_BTS] t0 WHERE t0.[BTSName] LIKE N\'%A%\' ORDER BY t0.[BTSName] ASC');
  assert.equal(result.rows[0]['Mã bản ghi (id)'], 7);
  assert.equal(await recordIds.enrich({ sqlExecutions: [{ sql: 'SELECT t0.[A] AS [x], COUNT(*) AS [n] FROM [dbo].[T_BTS] t0 GROUP BY t0.[A]', rows: [{}] }], dictionary, toolManager }), null, 'aggregates are skipped');
  assert.equal(await recordIds.enrich({ sqlExecutions: [{ sql: 'SELECT name FROM T_BTS', rows: [{}] }], dictionary, toolManager }), null, 'only compiler-shaped list queries');
});

test('an AI failure reaches the caller as one generic message; the detail stays in the server log', async t => {
  core.chat.mock.mockImplementation(async () => { throw new Error('connect ECONNREFUSED 10.0.0.5:1433 (secret detail)'); });
  const logged = t.mock.method(require('../src/backend/services/logger_service'), 'addLog', () => ({}));
  const response = await call('chat', await token(), { question: 'Có bao nhiêu trạm?' });
  const body = await response.text();
  assert.equal(response.status, 502);
  assert.ok(!body.includes('ECONNREFUSED'));
  assert.match(body, /vui lòng thử lại/);
  assert.ok(logged.mock.calls.some(call => String(call.arguments[2]).includes('ECONNREFUSED')));
});

test('integration users get no durable (long-term) memory, like embed visitors', async () => {
  const governance = require('../src/backend/governance/context');
  await governance.run(async () => {
    governance.setPrincipal({ subject: 'integration:host:user-1', channel: 'integration', role: 'khach_widget', permissions: ['chat.use'] });
    assert.deepEqual(require('../src/backend/memory/durable_memory').memory.context(), []);
    assert.equal(require('../src/backend/memory/tools').available(), false);
    assert.throws(() => require('../src/backend/memory/durable_memory').memory.actor(), /tài khoản đã đăng nhập/);
  });
});

test('host_action is unavailable outside the integration channel', async () => {
  const tool = require('../src/backend/agent').defaultToolManager.getTool('host_action');
  assert.equal(tool.available(), false);
  const result = await tool.execute({ action: 'map.open', params: {} }, {});
  assert.equal(result.success, false);
});

test('the SDK is public and versioned', async () => {
  const response = await fetch(`${base}/sdk/v1/knowledgehub.js`);
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.match(text, /KnowledgeHub Integration SDK v1\.0\.0/);
  assert.match(response.headers.get('content-type'), /javascript/);
});

test('navigation answers name the action and its readable conditions only', () => {
  const { summarize } = require('../src/backend/integrations/action_planner');
  const offered = [{ id: 'map.filterBts', title: 'Lọc trạm BTS trên bản đồ' }, { id: 'page.detail', title: 'Mở chi tiết' }];
  assert.equal(summarize([{ id: 'map.filterBts', label: 'Mở bản đồ BTS', params: { technology: '5G', operator: 'Viettel', ward: 'Tân Sơn Hòa' } }], offered),
    'Lọc trạm BTS trên bản đồ theo **5G**, **Viettel**, **Tân Sơn Hòa**.');
  // Internal codes and raw numbers are not shown.
  assert.equal(summarize([{ id: 'page.detail', label: 'Chi tiết', params: { page: 'telecomLicense', id: 12 } }], offered), 'Mở chi tiết.');
  assert.equal(summarize([], offered), 'Thao tác bạn cần đã sẵn sàng.');
});

test('on a page with in-place actions any question is first offered to those actions, and they come first', async t => {
  const adapters = require('../src/backend/assistant/adapters');
  const dispatch = t.mock.method(adapters, 'dispatchToProvider', async (provider, messages, tools) => ({
    content: '', finish_reason: 'STOP', usage: null,
    tool_calls: tools.length ? [{ type: 'function', function: { name: 'host_action', arguments: JSON.stringify({ action: 'map.open', params: {}, label: 'Mở bản đồ' }) } },
      { type: 'function', function: { name: 'host_action', arguments: JSON.stringify({ action: 'map.focus', params: { lat: 10.8, lng: 106.7, title: 'Trạm A' }, label: 'Xem vị trí' }) } }] : []
  }));
  t.mock.method(require('../src/backend/services/ai_provider_manager'), 'getActiveProvider', () => ({ id: 'test-provider', name: 'Test', model: 'test' }));
  // No navigation word: only the page context sends it to the action planner.
  const response = await call('chat', await token(), { question: 'trạm A', context: { page: { title: 'Bản đồ <b>', path: '/Map' }, actions: ['map.focus', 'not.offered'] } });
  const data = await response.json();
  assert.equal(response.status, 200, JSON.stringify(data));
  assert.equal(chatCalls.length, 0, 'the answer pipeline did not run');
  assert.deepEqual(data.actions.map(item => item.id), ['map.focus', 'map.open']);
  const sent = JSON.parse(dispatch.mock.calls[0].arguments[1][1].content.replace(/^[^{]*/, ''));
  assert.deepEqual(sent.currentPage, { title: 'Bản đồ b', path: '/Map', inPlaceActions: ['map.focus'] });
  assert.match(dispatch.mock.calls[0].arguments[1][0].content, /currentPage/);
});

test('the page the user is on reaches the data answer as reading context only', async () => {
  const response = await call('chat', await token(), { question: 'Có bao nhiêu cái sắp hết hạn?', context: { page: { title: 'Quản lý trạm BTS', path: '/Manage/BTS' } } });
  assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
  assert.deepEqual(chatCalls.at(-1).options.pageContext, { title: 'Quản lý trạm BTS', path: '/Manage/BTS' });
  await call('chat', await token(), { question: 'Có bao nhiêu cái sắp hết hạn?' });
  assert.equal(chatCalls.at(-1).options.pageContext, null);
  const pageContext = require('../src/backend/agent/harness/page_context');
  assert.equal(pageContext.searchQuery('bao nhiêu cái sắp hết hạn', { title: 'Quản lý trạm BTS' }), 'bao nhiêu cái sắp hết hạn\nQuản lý trạm BTS');
  assert.equal(pageContext.searchQuery('bao nhiêu', null), 'bao nhiêu');
  assert.match(pageContext.note({ title: 'Trạm <b>BTS</b>', path: '/Manage/BTS' }), /^CURRENT_PAGE: \{"title":"Trạm bBTS\/b","path":"\/Manage\/BTS"\}\n.*never evidence for a filter/s);
  assert.equal(pageContext.note(null), '');
});

test('map requests with common typos still reach the action planner', () => {
  const { isNavigation } = require('../src/backend/integrations/action_planner');
  for (const question of ['show trên bản đò các trạm wifi Phường Phú Nhuận', 'trạm 5g viettel trên map', 'hiện các tuyến ngầm của FPT']) assert.equal(isNavigation(question), true, question);
  assert.equal(isNavigation('Có bao nhiêu giấy phép sắp hết hạn?'), false);
});

test('a file produced for a user downloads with that user token only', async () => {
  const fs = require('node:fs'), path = require('node:path');
  const governance = require('../src/backend/governance/context');
  const dir = require('../src/backend/utils/export_paths').getExportsDirectory();
  fs.mkdirSync(dir, { recursive: true });
  const filename = `integration_export_${Date.now()}.csv`;
  fs.writeFileSync(path.join(dir, filename), 'Tên,Địa chỉ\nA,B\n');
  // Registered the way an answer does: owned by the integration principal of host user-1.
  await governance.run(async () => {
    governance.setPrincipal({ subject: 'integration:host:user-1', channel: 'integration' });
    require('../src/backend/governance/artifacts').register({ downloadUrl: `/api/exports/${filename}` });
  });
  const own = await call('export', await token(), { filename }, { Origin: ORIGIN });
  assert.equal(own.status, 200);
  assert.equal(own.headers.get('access-control-allow-origin'), ORIGIN);
  assert.match(own.headers.get('content-disposition'), /attachment/);
  assert.equal(await own.text(), 'Tên,Địa chỉ\nA,B\n');
  assert.equal((await call('export', await token({ sub: 'user-2' }), { filename })).status, 404, 'another user of the same client');
  assert.equal((await call('export', await token(), { filename: '../secret.csv' })).status, 400);
  assert.equal((await call('export', await token(), { filename: 'x.exe' })).status, 400);
  assert.equal((await call('export', null, { filename })).status, 401);
});

test('a record button opens the host page of the table the answer rows came from, whatever page the model guessed', async t => {
  const manifest = structuredClone(MANIFEST);
  const detail = manifest.actions.find(action => action.id === 'page.detail');
  detail.params.properties.page = { enum: ['telecomLicense', 'bts', 'frequencyLicense'],
    'x-kh-source-tables': { telecomLicense: ['T_TelecomLicense'], bts: ['T_BTS'], frequencyLicense: ['T_RFLicense'] } };
  detail.requires.entitlements.frequencyLicense = 'Manage_RFLicense.View';
  clients.update('host', { ...clients.get('host'), kh_action_manifest: manifest });
  t.mock.method(core, 'chat', async () => {
    const tool = require('../src/backend/agent').defaultToolManager.getTool('host_action');
    const proposal = await tool.execute({ action: 'page.detail', params: { page: 'bts', id: 852 } }, {});
    return { success: true, replyText: 'Có 1 giấy phép.', trace: { completionStatus: 'SUCCESS' },
      toolCalls: [{ toolName: 'host_action', args: {}, success: proposal.success, result: proposal.result }],
      sqlExecutions: [{ sql: "SELECT TOP 100 t0.[LicenseNo] AS [Số giấy phép] FROM [dbo].[T_RFLicense] t0 LEFT JOIN [dbo].[T_Organization] t1 ON t1.[OrganizationID] = t0.[OrganizationID] WHERE t1.[TaxCode] = N'1'", rows: [{ 'Số giấy phép': '3408/GP' }] }] };
  });
  const response = await call('chat', await token({ entitlements: ['Manage_BTS.View', 'Manage_RFLicense.View'] }), { question: 'Doanh nghiệp có giấy phép nào?' });
  const data = await response.json();
  assert.equal(response.status, 200, JSON.stringify(data));
  assert.deepEqual(data.actions.map(action => action.params), [{ page: 'frequencyLicense', id: 852 }]);
});

test('a reply table cut to its first rows comes with the rest of that table for paging, never the ids', async t => {
  const rows = Array.from({ length: 23 }, (_, index) => ({ BTSStationID: index + 1, 'Tên trạm': `Trạm ${index + 1}` }));
  const sql = 'SELECT TOP 100 t0.[BTSStationID], t0.[BTSName] AS [Tên trạm] FROM [dbo].[T_BTS] t0';
  t.mock.method(core, 'chat', async question => {
    const tool = require('../src/backend/agent').defaultToolManager.getTool('host_action');
    const proposal = await tool.execute({ action: 'page.detail', params: { page: 'bts', id: 1 } }, {});
    return { success: true, question, trace: { completionStatus: 'SUCCESS' },
      replyText: require('../src/backend/agent/harness/grounded_reply').buildSqlRowsFallbackReply({ result: { rows } }),
      toolCalls: [{ toolName: 'execute_sql_query', success: true, args: { sql }, result: { sql, rows } },
        { toolName: 'host_action', args: {}, success: proposal.success, result: proposal.result }],
      sqlExecutions: [{ index: 1, sql, rows, columns: Object.keys(rows[0]), rowCount: rows.length }] };
  });
  const data = await (await call('chat', await token(), { question: 'Danh sách trạm' })).json();
  assert.match(data.reply, /Hiển thị 10\/23 kết quả\./);
  assert.deepEqual(data.table.columns, ['Tên trạm']);
  assert.equal(data.table.rows.length, 23); assert.equal(data.table.total, 23); assert.equal(data.table.pageSize, 10);
  assert.deepEqual(data.table.rows[22], ['Trạm 23']);
  // The paged table never carries the internal id column, and no raw rows are sent.
  assert.ok(!JSON.stringify(data.table).includes('BTSStationID') && !data.table.rows.some(row => row.includes(1) || row.includes('1')));
  assert.equal(data.toolResult, undefined); assert.equal(data.sqlExecutions, undefined);
});

test('a short follow-up of a button answer goes to the action planner with the last turns', async t => {
  const adapters = require('../src/backend/assistant/adapters');
  const dispatch = t.mock.method(adapters, 'dispatchToProvider', async () => ({ content: '', usage: null,
    tool_calls: [{ type: 'function', function: { name: 'host_action', arguments: JSON.stringify({ action: 'map.open', params: {} }) } }] }));
  t.mock.method(require('../src/backend/services/ai_provider_manager'), 'getActiveProvider', () => ({ id: 'test-provider', name: 'Test', model: 'test' }));
  const history = [{ role: 'user', content: 'mở bản đồ tra cứu giúp tôi' }, { role: 'assistant', content: 'Mở bản đồ.' }];
  const response = await call('chat', await token(), { question: 'phường Bình Đông thì sao', history });
  const data = await response.json();
  assert.equal(response.status, 200, JSON.stringify(data));
  assert.deepEqual(data.actions.map(action => action.id), ['map.open']);
  assert.equal(chatCalls.length, 0, 'answered by the planner, not the data pipeline');
  const [system, user] = dispatch.mock.calls[0].arguments[1];
  assert.match(system.content, /câu nối tiếp ngắn của lượt trước/);
  assert.deepEqual(JSON.parse(user.content.replace(/^[^{]*/, '')).previousTurns, history);
});

test('follow-ups reach the planner only after a button answer; history is clipped to the last turns', () => {
  const { followsAction, recentTurns } = require('../src/backend/integrations/action_planner');
  const offered = actions.forUser(actions.normalizeManifest(MANIFEST), ['*']);
  assert.equal(followsAction([{ role: 'assistant', content: '**Mở bản đồ**.' }], offered), true);
  assert.equal(followsAction([{ role: 'assistant', content: 'Có 12 trạm.' }], offered), false);
  assert.equal(followsAction([], offered), false);
  const long = Array.from({ length: 6 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', content: `${index} ${'x'.repeat(500)}` }));
  const turns = recentTurns([...long, { role: 'system', content: 'bỏ' }]);
  assert.equal(turns.length, 4); assert.ok(turns[0].content.startsWith('2 ')); assert.equal(turns[0].content.length, 400);
});
