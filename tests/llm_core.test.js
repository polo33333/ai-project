'use strict';

// Gateway core: error classes, settings, token calibration, the middleware order, the time
// limits, the run context requirement, and dispatchToProvider going through the gateway.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const errors = require('../src/backend/llm/errors');
const config = require('../src/backend/llm/config');
const tokens = require('../src/backend/llm/tokens');
const middleware = require('../src/backend/llm/middleware');
const timeouts = require('../src/backend/llm/reliability/timeouts');
const llm = require('../src/backend/llm');
const adapters = require('../src/backend/assistant/adapters');
const protocolAdapters = require('../src/backend/llm/adapters');
const usage = require('../src/backend/services/ai_usage_service');
const governance = require('../src/backend/governance/context');

const status = (message, code) => Object.assign(new Error(message), { status: code });

test('each adapter error lands in the right class', () => {
  const table = [
    [status('OpenAI/compat API HTTP 429: Rate limit reached', 429), 'rate_limit'],
    [status('Gemini API: Resource has been exhausted (e.g. check quota). RESOURCE_EXHAUSTED', 429), 'rate_limit'],
    [new Error('Ollama HTTP 503: model is loading'), 'overloaded'],
    [status('Anthropic API: Overloaded', 529), 'overloaded'],
    [status('Gemini API: The model is overloaded. UNAVAILABLE', 503), 'overloaded'],
    [status('OpenAI Responses HTTP 500: server error', 500), 'overloaded'],
    [status('gateway', 504), 'timeout'],
    [status('Anthropic API: invalid x-api-key', 401), 'auth'],
    [status('Gemini API: API key not valid', 403), 'auth'],
    [status("OpenAI/compat API HTTP 400: This model's maximum context length is 8192 tokens", 400), 'context_overflow'],
    [status('Gemini API: The input token count exceeds the maximum', 400), 'context_overflow'],
    [status('OpenAI/compat API HTTP 400: Invalid schema for function', 400), 'invalid_request'],
    [status('OpenAI/compat API HTTP 400: content_filter triggered', 400), 'content_filter'],
    [new Error('Provider stream ended before completion'), 'network'],
    [new Error('Gemini stream ended before completion'), 'network'],
    [Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }), 'network'],
    [Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }), 'network'],
    [Object.assign(new Error('Request operation timed out'), { code: 'OPERATION_TIMEOUT' }), 'timeout'],
    [Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }), 'timeout'],
    [Object.assign(new Error('Ollama returned an empty response'), { code: 'OLLAMA_EMPTY_RESPONSE' }), 'output_invalid'],
    [new Error('Gemini không trả về candidate.'), 'output_invalid'],
    [Object.assign(status('Bạn đã dùng hết hạn mức AI hôm nay', 429), { code: 'AI_ACCOUNT_QUOTA' }), 'quota'],
    [Object.assign(status('Mô hình AI đang bị quản trị viên khóa.', 429), { code: 'AI_PROVIDER_LOCKED' }), 'quota'],
    [Object.assign(new Error('Không có quyền'), { code: 'MODEL_DESTINATION_DENIED', statusCode: 403 }), 'auth'],
    [Object.assign(new Error('Provider context budget exceeded.'), { code: 'CONTEXT_BUDGET_EXCEEDED' }), 'context_overflow']
  ];
  for (const [error, expected] of table) assert.equal(errors.classify(error).class, expected, error.message);
  const controller = new AbortController();
  controller.abort();
  assert.equal(errors.classify(Object.assign(new Error('aborted'), { name: 'AbortError' }), { signal: controller.signal }).class, 'cancelled');
});

test('a classified error keeps its message, status and code and gains the class fields', () => {
  const original = Object.assign(new Error('Gemini API: Please retry in 2.5s.'), { status: 429 });
  const classified = errors.classify(original, { providerId: 'p1', model: 'gemini', responseStarted: true });
  assert.equal(classified, original, 'the same object travels on');
  assert.equal(classified.message, 'Gemini API: Please retry in 2.5s.');
  assert.deepEqual([classified.class, classified.status, classified.retryAfterMs, classified.responseStarted, classified.replaySafe, classified.providerId],
    ['rate_limit', 429, 2500, true, false, 'p1']);
  assert.equal(classified.code, undefined, 'no code is invented');
  assert.equal(errors.classify(new Error('something odd')).unclassified, true);
  assert.equal(errors.policyOf('auth').retrySame, false);
  assert.equal(errors.policyOf('overloaded').breaker, true);
});

test('settings have their defaults and refuse an unknown switch value', () => {
  const values = config.defaults();
  assert.ok(Object.isFrozen(values));
  assert.equal(values.remoteTimeoutMs, 30000);
  assert.equal(values.localTimeoutMs, 180000);
  assert.equal(values.remoteRequestTimeoutMs, 120000);
  assert.equal(values.maxRepairs, 2);
  assert.equal(values.localMaxModelCalls, 9);
  assert.equal(values.remoteContextWindow, 64000);
  assert.equal(values.localContextWindow, 16384);
  assert.equal(values.outputReserve, 2048);
  assert.equal(values.piiPseudonymize, true);
  assert.equal(values.geminiStableSystem, false);
  assert.equal(values.ttftTimeoutMs, null, 'new limits are off unless set');
  assert.equal(values.routerMode, 'shadow', 'the router records its pick until the 7-day shadow run decides (7.7)');
  assert.equal(config.load({ AI_PII_PSEUDONYMIZE: 'false' }).piiPseudonymize, false);
  assert.equal(config.load({ AI_DEFAULT_TIMEOUT_MS: 'abc' }).remoteTimeoutMs, 30000, 'an unusable number falls back, as positive() does');
  assert.equal(config.load({ AI_PROVIDER_MAX_REPAIRS: 'abc' }).maxRepairs, 0, 'as Math.max(0, Number(x) || 0) does');
  assert.throws(() => config.load({ ROUTER_MODE: 'sometimes' }), /LLM_CONFIG_INVALID/);
  for (const name of ['client', 'adapters', 'retryPolicy', 'circuitBreaker', 'admissionMode', 'retryWaitMs']) assert.equal(name in values, false, `${name} was removed in Phase 8`);
  for (const spec of Object.values(config.SPEC)) assert.match(spec.env, /^(AI_|LOCAL_MODEL_|TOKEN_|MEMORY_|ROUTER_)/);
});

test('token calibration keeps a clamped moving average and only changes estimates in "on" mode', () => {
  assert.equal(tokens.estimate('x'.repeat(32)), 10);
  const log = tokens.createCalibrator({ mode: 'log' });
  for (let i = 0; i < 6; i++) log.observe('p:m', 1000, 730);
  assert.equal(log.ratio('p:m').samples, 6);
  assert.ok(Math.abs(log.ratio('p:m').ratio - 0.73) < 1e-9);
  assert.equal(log.adjusted('p:m', 1000), 1000, 'log mode does not change a budget decision');
  const on = tokens.createCalibrator({ mode: 'on' });
  on.observe('p:m', 1000, 500);
  assert.equal(on.adjusted('p:m', 1000), 1000, 'not used before enough calls');
  for (let i = 0; i < 5; i++) on.observe('p:m', 1000, 500);
  assert.equal(on.adjusted('p:m', 1000), 500);
  const record = on.observe('p:m', 100, 1000);
  assert.equal(record.estimatedInput, 100);
  assert.ok(on.ratio('p:m').ratio < 2, 'one wild call moves the average by at most the clamp');
  const off = tokens.createCalibrator({ mode: 'off' });
  assert.equal(off.observe('p:m', 1000, 700), null);
});

const runCtx = (extra = {}) => ({ requestId: 'r-test', signal: new AbortController().signal, deadline: Date.now() + 60000, ...extra });
const remote = { id: 'remote-1', name: 'Remote', model: 'm', baseUrl: 'https://api.example.test/v1', apiFormat: 'openai' };

test('a client cannot be built without a run context, and an unknown purpose is refused', async () => {
  assert.throws(() => llm.createLlmClient(), /LLM_CONTEXT_REQUIRED/);
  assert.throws(() => llm.createLlmClient({ requestId: 'r' }), /signal/);
  assert.throws(() => llm.createLlmClient({ requestId: 'r', signal: new AbortController().signal }), /deadline/);
  const client = llm.createLlmClient(runCtx(), { replace: Object.fromEntries(middleware.ORDER.map(name => [name, (req, next) => next(req)])) });
  await assert.rejects(client.generate({ provider: remote, messages: [], purpose: 'guessing' }), /LLM_PURPOSE_UNKNOWN/);
});

test('middleware runs in the fixed order and the order cannot be changed', async t => {
  const seen = [];
  const replace = Object.fromEntries(middleware.ORDER.map(name => [name, async (req, next) => { seen.push(name); return next(req); }]));
  t.mock.method(protocolAdapters, 'call', async () => { seen.push('adapter'); return { role: 'assistant', content: 'ok' }; });
  const response = await llm.createLlmClient(runCtx(), { replace }).generate({ provider: remote, messages: [{ role: 'user', content: 'hi' }], purpose: 'chat' });
  assert.deepEqual(seen, ['trace', 'governance', 'pii', 'quota', 'budget', 'queue', 'cost', 'breaker', 'timeouts', 'adapter']);
  assert.equal(response.text, 'ok');
  assert.deepEqual(middleware.ORDER.slice(0, 4), ['trace', 'governance', 'pii', 'quota'], 'governance and PII come before anything leaves');
  assert.throws(() => middleware.compose(() => {}, { retry: () => {} }), /LLM_MIDDLEWARE_UNKNOWN/);
});

function isolatedUsage(t) {
  const original = usage.service, directory = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-usage-'));
  usage.service = new usage.AiUsageService({ directory });
  t.after(() => { usage.service = original; fs.rmSync(directory, { recursive: true, force: true }); });
  return usage.service;
}
const asAccount = (id, operation) => governance.run(() => { governance.setPrincipal({ subject: `account:${id}`, role: 'user' }); return operation(); });
const openAiReply = (content, extra = {}) => new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 }, ...extra }), { status: 200, headers: { 'Content-Type': 'application/json' } });

test('a destination the data policy forbids stops the call before PII masking and the adapter', async t => {
  const original = governance.refresh;
  governance.refresh = async () => { throw Object.assign(new Error('Nguồn chỉ cho AI cục bộ'), { code: 'MODEL_DESTINATION_DENIED', statusCode: 403 }); };
  t.after(() => { governance.refresh = original; });
  const seen = [], spans = [];
  const replace = Object.fromEntries(middleware.ORDER.filter(name => !['trace', 'governance'].includes(name)).map(name => [name, async (req, next) => { seen.push(name); return next(req); }]));
  const client = llm.createLlmClient(runCtx({ span: { record: entry => spans.push(entry) } }), { replace });
  await assert.rejects(client.generate({ provider: remote, messages: [{ role: 'user', content: 'x' }], purpose: 'contract' }),
    error => error.code === 'MODEL_DESTINATION_DENIED' && error.class === 'auth' && error.message === 'Nguồn chỉ cho AI cục bộ');
  assert.deepEqual(seen, []);
  const call = spans.find(entry => entry.type === 'LLM_CALL');   // ROUTER_MODE=shadow adds a route.shadow span first
  assert.equal(call.ok, false);
  assert.equal(call.errorClass, 'auth');
});

test('a remote model sees masked phone numbers and the answer comes back unmasked', async t => {
  isolatedUsage(t);
  const bodies = [], originalFetch = global.fetch;
  global.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    const masked = body.messages.at(-1).content.match(/\[[^\]]+\]|⟦[^⟧]+⟧|\{\{[^}]+\}\}|PII_[A-Z0-9_]+|<[^>]+>/)?.[0] || '';
    return openAiReply(`Đã gọi ${masked}`);
  };
  t.after(() => { global.fetch = originalFetch; });
  const response = await asAccount('u1', () => llm.createLlmClient(runCtx()).generate({ provider: remote, messages: [{ role: 'user', content: 'Gọi số 0912345678 giúp tôi' }], purpose: 'chat' }));
  assert.ok(!JSON.stringify(bodies[0]).includes('0912345678'), 'the number did not leave');
  assert.match(response.text, /0912345678/, 'the answer shows the real number again');
  assert.deepEqual(response.usage, { input: 40, output: 10, reasoning: 0, cachedInput: 0, reported: true });
});

test('dispatchToProvider goes through the gateway: same request body each time, usage counted', async t => {
  const service = isolatedUsage(t);
  const bodies = [], originalFetch = global.fetch;
  global.fetch = async (url, init) => { bodies.push({ url: String(url), body: JSON.parse(init.body) }); return openAiReply('Có 12 trạm.'); };
  t.after(() => { global.fetch = originalFetch; });
  const messages = [{ role: 'system', content: 'Trợ lý.' }, { role: 'user', content: 'Có bao nhiêu trạm?' }];
  const tools = [{ type: 'function', function: { name: 'plan_query', description: 'x', parameters: { type: 'object', properties: {} } } }];
  const before = await asAccount('u1', () => adapters.dispatchToProvider(remote, messages, tools, undefined, { stage: 'v2_chat' }));
  const after = await asAccount('u1', () => adapters.dispatchToProvider(remote, messages, tools, undefined, { stage: 'v2_chat' }));
  assert.equal(before.content, 'Có 12 trạm.');
  assert.deepEqual(after, before);
  assert.deepEqual(bodies[1], bodies[0]);
  assert.ok(before.gatewayTimings, 'the gateway timings ride on the answer');
  const counted = await service.usage();
  assert.equal(counted['account|u1'].dayRequests, 2);
  assert.equal(counted['account|u1'].day, 100);
});

test('time limits: whole call, first text and silence, each cut to the request deadline', async () => {
  const values = config.load({ AI_TTFT_TIMEOUT_MS: '40', AI_STREAM_IDLE_TIMEOUT_MS: '30' });
  assert.deepEqual(timeouts.plan({ local: false, config: config.defaults(), remainingMs: 5000 }), { totalMs: 5000, ttftMs: null, idleMs: null });
  assert.deepEqual(timeouts.plan({ local: true, config: config.defaults() }), { totalMs: 180000, ttftMs: null, idleMs: null });
  assert.deepEqual(timeouts.plan({ config: values, owner: 'caller', remainingMs: 35 }), { totalMs: null, ttftMs: 35, idleMs: 30 });

  const hang = () => new Promise(() => {});
  let started = Date.now();
  await assert.rejects(timeouts.guard(hang, { limits: { totalMs: 30 } }), error => error.code === 'LLM_CALL_TIMEOUT' && errors.classify(error).class === 'timeout');
  assert.ok(Date.now() - started < 500);
  await assert.rejects(timeouts.guard(hang, { limits: { ttftMs: 20 } }), /no first text/);
  // Text arrives every 10 ms: the silence limit of 30 ms never fires; then the stream stops.
  const steady = async (signal, hooks) => { for (let i = 0; i < 5; i++) { await new Promise(resolve => setTimeout(resolve, 10)); hooks.activity(); } return 'done'; };
  assert.equal(await timeouts.guard(steady, { limits: { ttftMs: 40, idleMs: 30 } }), 'done');
  const stalls = async (signal, hooks) => { hooks.activity(); return new Promise(() => {}); };
  await assert.rejects(timeouts.guard(stalls, { limits: { idleMs: 25 } }), /stream went silent/);
  // The caller's own cancel wins at once, even when the call ignores its signal.
  const controller = new AbortController();
  started = Date.now();
  setTimeout(() => controller.abort(), 15);
  await assert.rejects(timeouts.guard(hang, { signal: controller.signal, limits: { totalMs: 10000 } }), error => error.name === 'AbortError');
  assert.ok(Date.now() - started < 200);
});

test('the gateway applies its whole-call limit to a hanging model', async t => {
  isolatedUsage(t);
  const originalFetch = global.fetch;
  global.fetch = (url, init) => new Promise((resolve, reject) => init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
  t.after(() => { global.fetch = originalFetch; });
  const started = Date.now();
  await assert.rejects(asAccount('u1', () => llm.createLlmClient(runCtx({ deadline: Date.now() + 60 })).generate({ provider: remote, messages: [{ role: 'user', content: 'x' }], purpose: 'chat' })),
    error => error.class === 'timeout' && error.code === 'LLM_CALL_TIMEOUT');
  assert.ok(Date.now() - started < 1000, 'the request deadline cut the 30 s limit');
});

test('stream() yields text deltas, tool calls, usage and the finish reason', async t => {
  isolatedUsage(t);
  const originalFetch = global.fetch;
  global.fetch = async () => openAiReply(null, { choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'plan_query', arguments: '{"kind":"data"}' } }] }, finish_reason: 'tool_calls' }] });
  t.after(() => { global.fetch = originalFetch; });
  const events = [];
  await asAccount('u1', async () => { for await (const event of llm.createLlmClient(runCtx()).stream({ provider: remote, messages: [{ role: 'user', content: 'x' }], purpose: 'contract' })) events.push(event.type); });
  assert.deepEqual(events, ['start', 'tool_call_end', 'usage', 'finish']);
});
