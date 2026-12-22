'use strict';

// Every way into the chat keeps the same conversation (22/12/2026): the real routes, core, memory and contract
// pipeline run over HTTP; only the model, the schema search and the SQL answers are scripted.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');

process.env.BOOTSTRAP_ADMIN_PASSWORD ||= 'channel-memory-test-password';
process.env.INTEGRATION_ISSUER = 'https://ai.test';
process.env.HARNESS_PIPELINE = 'v2';
process.env.MEMORY_PENDING_TURN_ENABLED = 'true';
process.env.V2_DATA_LOOKUP = 'off';
process.env.ROUTER_MODE = 'off';
const root = '../src/backend/';
const providers = require(`${root}services/ai_provider_manager`);
const { defaultToolManager } = require(`${root}agent`);

const ORIGIN = 'https://site.example', MODEL = 'https://model.invalid';
const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const provider = { id: 'scripted', name: 'Scripted', model: 'scripted-model', apiFormat: 'openai', executionClass: 'remote', baseUrl: MODEL, supportsToolCalling: true };
const column = (columnName, dataType, displayName = '', isPrimaryKey = false) => ({ columnName, dataType, displayName, isPrimaryKey });
const tables = [{ tableId: 's::T_Station', tableName: 'T_Station', schemaName: 'dbo', dbSourceId: 's', isActive: true, semanticModel: { entity: 'Trạm BTS' },
  columns: [column('ID', 'INT', 'ID', true), column('Operator', 'NVARCHAR', 'Nhà mạng'), column('Technology', 'NVARCHAR', 'Công nghệ'), column('Height', 'FLOAT', 'Chiều cao')] }];
const directory = [{ tableName: 'T_Station', entity: 'Trạm BTS' }];

const ASK = 'có bao nhiêu trạm BTS của Viettel', NEXT = 'phân bố theo công nghệ', LATER = 'chiều cao trung bình các trạm đó';
const count = [{ ref: '*', aggregation: 'COUNT' }], operator = { ref: 'T_Station.Operator', operator: 'eq', value: 'Viettel', evidence: 'Viettel' };
const PLANS = {
  [ASK]: () => ({ kind: 'data', root: 'T_Station', operation: 'aggregate', measures: count, filters: [operator] }),
  [NEXT]: kept => ({ kind: 'data', followup: true, root: 'T_Station', operation: 'aggregate', measures: count, groupBy: [{ ref: 'T_Station.Technology' }], ...kept }),
  [LATER]: kept => ({ kind: 'data', followup: true, root: 'T_Station', operation: 'aggregate', measures: [{ ref: 'T_Station.Height', aggregation: 'AVG' }], ...kept })
};

let base, server, admin, embed, prompts, statements;
const realFetch = global.fetch;
test.before(async () => {
  const router = require(`${root}routes/router`);
  server = http.createServer((req, res) => router.handleRequest(req, res));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  const auth = require(`${root}services/auth_service`);
  auth.accounts = [{ id: 'owner', username: 'owner', displayName: 'Owner', role: 'admin', isActive: true, passwordHash: auth.hashPassword('owner-password') }];
  admin = auth.login('owner', 'owner-password').token;
  embed = require(`${root}services/embed_chat_service`).createConfig({ name: 'Widget', allowedOrigins: [ORIGIN], rateLimit: 500 });
  require(`${root}integrations/clients`).create({ client_id: 'host', client_name: 'Host', scope: 'chat chat:data', kh_allowed_origins: [ORIGIN],
    jwks: { keys: [{ ...rsa.publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256' }] } });
});
test.after(() => { global.fetch = realFetch; server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });

test.beforeEach(t => {
  prompts = []; statements = [];
  t.mock.method(providers, 'getActiveProvider', () => provider);
  t.mock.method(providers, 'getProviderForExecution', () => provider);
  t.mock.method(providers, 'getProvidersForExecution', () => [provider]);
  t.mock.method(require(`${root}services/dictionary_service`), 'getGroupedTables', () => tables);
  t.mock.method(require(`${root}services/relationship_service`), 'verifiedRelationships', () => []);
  t.mock.method(require(`${root}governance/metrics`), 'list', () => []);
  t.mock.method(require(`${root}knowledge/rag/signal`), 'documentSignal', async () => ({ strength: 'none' }));
  t.mock.method(require(`${root}knowledge/rag/signal`), 'routableDocuments', () => []);
  t.mock.method(require(`${root}knowledge/services/library_service`), 'getDocuments', () => []);
  t.mock.method(defaultToolManager, 'executeTool', async (name, args) => {
    if (name === 'search_schema') return { success: true, result: { mode: 'data', dbSourceId: 's', selectedTables: ['T_Station'], tableDirectory: directory, intentCatalog: [], tables: [] } };
    statements.push(args.sql);
    const grouped = /GROUP BY/.test(args.sql);
    if (/AVG\(/.test(args.sql)) return { success: true, result: { rows: [{ 'Trung bình Chiều cao': 42 }] } };
    return { success: true, result: { rows: grouped ? [{ 'Công nghệ': '4G', 'Số bản ghi': 5 }, { 'Công nghệ': '5G', 'Số bản ghi': 2 }] : [{ 'Số bản ghi': 7 }] } };
  });
  global.fetch = async (url, options) => {
    if (!String(url).startsWith(MODEL)) return realFetch(url, options);
    const request = JSON.parse(options.body), text = request.messages.map(item => typeof item.content === 'string' ? item.content : JSON.stringify(item.content)).join('\n');
    const planning = (request.tools || []).some(tool => tool.function?.name === 'plan_query');
    if (planning) prompts.push(text);
    const asked = Object.keys(PLANS).filter(question => text.includes(`QUESTION: ${question}`) || text.includes(`QUESTION: ${JSON.stringify(question)}`)).at(-1);
    const kept = /\nCONTEXT \(/.test(text) ? { context: [{ n: 1, use: 'keep' }] } : /\nRECENT \(/.test(text) ? { filters: [{ ...operator, inherited: true }] } : {};
    const message = planning ? { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'plan_query', arguments: JSON.stringify(PLANS[asked]?.(kept) || { kind: 'chat' }) } }] } : { content: 'Xong.' };
    return new Response(JSON.stringify({ choices: [{ message, finish_reason: planning ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
});

async function post(path, body, headers) {
  const response = await realFetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const text = await response.text();
  assert.equal(response.status, 200, `${path}: ${text.slice(0, 300)}`);
  if (!text.startsWith('event:')) return JSON.parse(text);
  const events = text.split('\n\n').filter(Boolean).map(part => ({ name: part.match(/^event: (.+)$/m)?.[1], data: JSON.parse(part.match(/^data: (.+)$/m)?.[1] || 'null') }));
  assert.ok(!events.some(event => event.name === 'error'), JSON.stringify(events.at(-1)));
  return events.find(event => ['final', 'result'].includes(event.name)).data;
}
async function integrationToken() {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url'), t = Math.floor(Date.now() / 1000);
  const input = `${encode({ alg: 'RS256', typ: 'JWT', kid: 'k1' })}.${encode({ iss: 'host', sub: 'user-1', aud: 'https://ai.test/integrations/oauth/token', iat: t, exp: t + 120, jti: crypto.randomUUID(), kh_data_scope: {}, entitlements: [], name: 'U' })}`;
  const assertion = `${input}.${crypto.sign('RSA-SHA256', Buffer.from(input), rsa.privateKey).toString('base64url')}`;
  const response = await realFetch(`${base}/integrations/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }) });
  return (await response.json()).access_token;
}

// One conversation on one channel. ask(question, { history, retry }) → the reply text.
const cookie = () => ({ Cookie: `kh_session=${admin}` });
const CHANNELS = {
  'main chat (stream)': () => { const sessionId = crypto.randomUUID(); return (question, { history }) => post('/api/intelligent-core/chat/stream', { question, sessionId, history }, cookie()); },
  'main chat (no stream)': () => { const sessionId = crypto.randomUUID(); return (question, { history }) => post('/api/intelligent-core/chat', { question, sessionId, history }, cookie()); },
  'chat API': () => { const sessionId = crypto.randomUUID(); return (message, { history }) => post('/api/chat', { message, sessionId, history }, cookie()); },
  'chat API, history only': () => (message, { history }) => post('/api/chat', { message, history }, cookie()),
  'OpenAI-compatible API': () => { const sessionId = crypto.randomUUID(); return (question, { history }) => post('/api/v1/chat/completions', { sessionId, messages: [...history, { role: 'user', content: question }] }, cookie()); },
  'OpenAI-compatible API, messages only': () => (question, { history }) => post('/api/v1/chat/completions', { messages: [...history, { role: 'user', content: question }] }, cookie()),
  'website widget': () => { const sessionId = `kh-${crypto.randomUUID()}`; let workflowToken; return async (question, { history, retry }) => {
    const data = await post('/api/embed/chat', { embedId: embed.id, sessionId, workflowToken, question, history, stream: true, ...(retry ? { retry } : {}) }, { Origin: ORIGIN });
    workflowToken = data.workflowToken; return data; }; },
  'host application widget': () => { const sessionId = `kh-${crypto.randomUUID()}`; return async (question, { history, retry }) =>
    post('/api/v1/integrations/chat', { question, sessionId, history, stream: true, ...(retry ? { retry } : {}) }, { Origin: ORIGIN, Authorization: `Bearer ${await integrationToken()}` }); }
};
const say = data => data.reply || data.replyText || data.choices?.[0]?.message?.content || '';

const exchange = (question, data) => [{ role: 'user', content: question }, { role: 'assistant', content: say(data) }];
// The previous turns the model was given, as their questions.
const known = prompt => JSON.parse(prompt.match(/\nPREVIOUS \(oldest first\): (.+)\n/)?.[1] || '[]').map(turn => turn.question);
const byTechnology = /WHERE t0\.\[Operator\] = N'Viettel' GROUP BY t0\.\[Technology\]/;

for (const [name, open] of Object.entries(CHANNELS)) test(`${name}: the next questions stay within the last one`, async () => {
  const ask = open(), history = [];
  history.push(...exchange(ASK, await ask(ASK, { history: [] })));
  history.push(...exchange(NEXT, await ask(NEXT, { history })));
  assert.match(statements.at(-1), byTechnology);
  await ask(LATER, { history });
  assert.match(statements.at(-1), /AVG\(.*WHERE t0\.\[Operator\] = N'Viettel'/);
  assert.equal(prompts.length, 3, 'one model call for each plan');
  // Another conversation on the same channel knows nothing of this one.
  await open()(NEXT, { history: [] });
  assert.ok(!/\n(?:PREVIOUS|RECENT|CONTEXT) /.test(prompts.at(-1)));
  assert.doesNotMatch(statements.at(-1), /Viettel/);
});

for (const name of ['website widget', 'host application widget']) test(`${name}: an answer redone in place reads the conversation before it and takes its place`, async () => {
  const ask = CHANNELS[name](), first = exchange(ASK, await ask(ASK, { history: [] }));
  await ask(NEXT, { history: first });
  await ask(NEXT, { history: first, retry: 'latest' });
  assert.deepEqual(known(prompts.at(-1)), [ASK]);
  assert.match(statements.at(-1), byTechnology);
  const second = [...first, ...exchange(NEXT, {})];
  await ask(LATER, { history: second });
  assert.deepEqual(known(prompts.at(-1)), [ASK, NEXT], 'the redone answer is not kept twice');
  // An earlier answer: read as it was then, and the conversation goes on from its last answer.
  await ask(NEXT, { history: first, retry: 'earlier' });
  assert.deepEqual(known(prompts.at(-1)), [ASK]);
  await ask(NEXT, { history: second });
  assert.deepEqual(known(prompts.at(-1)), [ASK, NEXT, LATER]);
});

test('website widget: files sent join the conversation, and the visitor keeps one identity', async t => {
  t.mock.method(require(`${root}services/chat_attachment_service`), 'submit', async () => ({ replyText: 'Tệp có 3 trạm.', reply: 'Tệp có 3 trạm.', completionStatus: 'SUCCESS', fileProcessingStatus: 'processed', attachments: [{ name: 'tram.xlsx' }] }));
  const sessionId = `kh-${crypto.randomUUID()}`, send = body => post('/api/embed/chat', { embedId: embed.id, sessionId, ...body }, { Origin: ORIGIN });
  const { workflowToken } = await send({ question: 'tệp này có gì', files: [{ name: 'tram.xlsx' }] });
  assert.ok(workflowToken);
  await send({ question: ASK, workflowToken });
  assert.deepEqual(known(prompts.at(-1)), ['tệp này có gì [tệp đính kèm: tram.xlsx]']);
});

test('a conversation continued from an older one starts with its summary', async () => {
  const sessionId = crypto.randomUUID(), continuationContext = 'Người dùng đang xem các trạm của Viettel.';
  await post('/api/intelligent-core/chat/stream', { question: NEXT, sessionId, history: [], continuationContext }, cookie());
  assert.match(prompts.at(-1), /\nRECENT .*đang xem các trạm của Viettel/);
  assert.match(statements.at(-1), byTechnology);
  await post('/api/intelligent-core/chat/stream', { question: LATER, sessionId, history: [], continuationContext }, cookie());
  assert.match(statements.at(-1), /AVG\(.*N'Viettel'/);
});

test('a session closed because access changed is not reopened from the messages of the client', () => {
  const { MemoryService } = require(`${root}memory`);
  const memory = new MemoryService({ store: { sessions: {} }, save() {} });
  const decision = { sessionId: 's', accountId: 'a', fallbackHistory: [{ role: 'system', content: 'x' }, { role: 'user', content: 'trạm Viettel' }] };
  assert.deepEqual(memory.getResolutionContext(decision).recent.map(item => item.content), ['trạm Viettel'], 'nothing kept by the server');
  memory.getSession('s', true, 'a');
  assert.equal(memory.getResolutionContext(decision).recent.length, 1, 'a session without turns yet');
  memory.getSession('s', false, 'a').closedForAccess = true;
  assert.deepEqual(memory.getResolutionContext(decision).recent, []);
});

test('a redone answer that is a question back replaces the old one too', () => {
  const { MemoryService } = require(`${root}memory`);
  const memory = new MemoryService({ store: { sessions: {} }, save() {} }), call = { sessionId: 's', accountId: 'a', question: 'trạm viettek' };
  const answer = (replyText, completionStatus) => ({ replyText, toolCalls: [], trace: { completionStatus, training: { responseEvaluation: { valid: true, failures: [] } } } });
  memory.requestView({ ...call, history: [] }).remember({ ...call, result: answer('Không có.', 'SUCCESS') });
  const view = memory.requestView({ ...call, history: [], retry: true, latest: true });
  assert.deepEqual(view.remember({ ...call, result: answer('Ý bạn là Viettel phải không?', 'PARTIAL') }), { memoryPersisted: false, pendingTurnRecorded: true });
  assert.deepEqual(memory.getSession('s', false, 'a').turns.map(turn => turn.reply), ['Ý bạn là Viettel phải không?']);
});
