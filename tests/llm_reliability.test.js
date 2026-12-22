'use strict';

// Phase 6.1–6.3: retry policy, circuit breaker, provider health (04 §H.2–§H.4).
const test = require('node:test');
const assert = require('node:assert/strict');
const retry = require('../src/backend/llm/reliability/retry');
const { createBreakers } = require('../src/backend/llm/reliability/circuit_breaker');
const { createHealth } = require('../src/backend/llm/reliability/health');

const httpError = (status, extra = {}) => Object.assign(new Error(`HTTP ${status}: x`), { status, ...extra });

test('retry: cloud backs off 500 ms × 2ⁿ ± 20 % up to 3 attempts, honours Retry-After, never after text or for refused classes', () => {
  const mid = () => 0.5;
  assert.deepEqual([0, 1, 2, 3, 4].map(attempt => retry.backoff(attempt, mid)), [500, 1000, 2000, 4000, 4000]);
  assert.equal(retry.backoff(0, () => 0), 400);
  assert.equal(retry.backoff(0, () => 1), 600);
  const first = retry.decide(httpError(503), { attempt: 0, random: mid });
  assert.deepEqual([first.retry, first.class, first.waitMs, first.attempt, first.source], [true, 'overloaded', 500, 1, 'backoff']);
  assert.equal(retry.decide(httpError(503), { attempt: 1, random: mid }).waitMs, 1000);
  assert.deepEqual([retry.decide(httpError(503), { attempt: 2 }).retry, retry.decide(httpError(503), { attempt: 2 }).reason], [false, 'attempts']);
  const told = retry.decide(httpError(429, { retryAfterMs: 3000 }), { attempt: 0, remainingMs: 60000 });
  assert.deepEqual([told.retry, told.waitMs, told.source], [true, 3000, 'retry_after']);
  assert.equal(retry.decide(httpError(429, { retryAfterMs: 30000 }), { attempt: 0, remainingMs: 20000 }).reason, 'deadline');
  assert.equal(retry.decide(httpError(503, { responseStarted: true }), { attempt: 0 }).reason, 'response_started');
  const auth = retry.decide(httpError(401), { attempt: 0 });
  assert.deepEqual([auth.retry, auth.class, auth.switchModel], [false, 'auth', false]);
  assert.deepEqual([retry.decide(httpError(400), {}).switchModel, retry.decide(Object.assign(new Error('q'), { code: 'AI_ACCOUNT_QUOTA' }), {}).class], [false, 'quota']);
  const open = retry.decide(Object.assign(new Error('open'), { code: 'CIRCUIT_OPEN', class: 'overloaded' }), {});
  assert.deepEqual([open.retry, open.reason, open.switchModel], [false, 'circuit_open', true]);
});

test('retry: a local model is retried once, only for network errors and timeouts', () => {
  const reset = Object.assign(new Error('socket'), { code: 'ECONNRESET' });
  assert.equal(retry.decide(reset, { local: true, attempt: 0 }).retry, true);
  assert.equal(retry.decide(reset, { local: true, attempt: 1 }).reason, 'attempts');
  assert.equal(retry.decide(httpError(503), { local: true, attempt: 0 }).reason, 'local_class');
  assert.equal(retry.decide(Object.assign(new Error('t'), { code: 'LLM_TTFT_TIMEOUT' }), { local: true }).retry, true);
});

test('breaker: opens at 3 failures in a row or ≥ 50 % of ≥ 5 calls, half-opens for one probe, closes on success', () => {
  let clock = 0;
  const breakers = createBreakers({ now: () => clock });
  const key = 'g|m';
  for (let index = 0; index < 2; index++) breakers.record(key, 'timeout');
  assert.equal(breakers.snapshot(key).state, 'closed');
  breakers.record(key, 'invalid_request');               // not counted, does not break the streak
  assert.equal(breakers.record(key, 'network'), 'open', 'three counted failures in a row');
  assert.equal(breakers.allow(key).allowed, false);
  clock += 29999;
  assert.equal(breakers.allow(key).allowed, false, 'cloud stays open 30 s');
  clock += 1;
  const probe = breakers.allow(key);
  assert.deepEqual([probe.allowed, probe.state, probe.probe], [true, 'half_open', true]);
  assert.equal(breakers.allow(key).allowed, false, 'one probe at a time');
  assert.equal(breakers.record(key, 'timeout'), 'open', 'a failed probe opens again');
  clock += 30000;
  breakers.allow(key);
  assert.equal(breakers.record(key, null), 'closed');
  // Rate rule: 3 failures among 6 calls, never 3 in a row.
  const rate = createBreakers({ now: () => clock });
  for (const outcome of [null, 'overloaded', null, 'overloaded', null]) rate.record('r', outcome);
  assert.equal(rate.snapshot('r').state, 'closed', '2 of 5');
  assert.equal(rate.record('r', 'overloaded'), 'open', '3 of 6');
  // Local models open for 15 s; calls older than 60 s do not count.
  const local = createBreakers({ now: () => clock });
  for (let index = 0; index < 3; index++) local.record('l', 'timeout', { local: true });
  clock += 15000;
  assert.equal(local.allow('l').state, 'half_open');
  const old = createBreakers({ now: () => clock });
  old.record('o', 'timeout'); old.record('o', 'timeout');
  clock += 61000;
  old.record('o', 'overloaded');
  assert.equal(old.snapshot('o').recentFailures, 1);
});

test('health: per model calls, error classes, latency quantiles, tokens per second, retries and circuit state over 15 minutes', () => {
  let clock = 1_000_000;
  const breakers = createBreakers({ now: () => clock });
  const health = createHealth({ now: () => clock });
  const provider = { id: 'g', name: 'Gemini', model: 'flash' };
  for (const totalMs of [1000, 2000, 3000]) health.recordCall('g|flash', { provider, ok: true, totalMs, ttftMs: 500, outputTokens: 100 });
  health.recordCall('g|flash', { provider, ok: false, errorClass: 'timeout', totalMs: 30000 });
  health.recordCall('g|flash', { provider, ok: false, errorClass: 'overloaded', rejected: true });
  health.recordEvent('g|flash', 'retry', { provider });
  breakers.record('g|flash', 'timeout');
  const [model] = health.snapshot({ breakers }).models;
  assert.deepEqual([model.providerName, model.calls, model.ok, model.errors, model.errorRate, model.rejectedByCircuit, model.retries],
    ['Gemini', 4, 3, { timeout: 1 }, 0.25, 1, 1]);
  assert.deepEqual(model.latencyMs, { p50: 3000, p95: 30000 });
  assert.equal(model.ttftMs.p50, 500);
  assert.equal(model.outputTokensPerSecond, 66.7, 'median of 100 tokens over 0.5, 1.5 and 2.5 s');
  assert.equal(model.circuit.state, 'closed');
  clock += 16 * 60 * 1000;
  assert.equal(health.snapshot({ breakers }).models[0].calls, 0, 'older than 15 minutes');
});

test('gateway breaker link: counts every call and refuses an open model at once', async t => {
  const link = require('../src/backend/llm/middleware/breaker');
  const { shared, keyOf } = require('../src/backend/llm/reliability/circuit_breaker');
  const health = require('../src/backend/llm/reliability/health').shared;
  shared.reset(); health.reset();
  t.after(() => { shared.reset(); health.reset(); });
  const provider = { id: 'bench-breaker', model: 'm', name: 'B', baseUrl: 'https://example.invalid' };
  const req = () => ({ provider, config: {}, ctx: { signal: new AbortController().signal }, state: {} });
  const failing = async () => { throw httpError(503); };
  for (let index = 0; index < 3; index++) await assert.rejects(link(req(), failing), /503/);
  assert.equal(shared.snapshot(keyOf(provider)).state, 'open');
  let reached = false;
  await assert.rejects(link(req(), async () => { reached = true; }), error => error.code === 'CIRCUIT_OPEN' && error.class === 'overloaded' && error.replaySafe === true);
  assert.equal(reached, false);
  const snapshot = health.snapshot().models.find(item => item.providerId === 'bench-breaker');
  assert.equal(snapshot.rejectedByCircuit, 1);
  // A request the user stopped is not counted against the model.
  shared.reset();
  const stopped = new AbortController(); stopped.abort();
  await assert.rejects(link({ provider, config: {}, ctx: { signal: stopped.signal }, state: {} }, failing));
  assert.equal(shared.snapshot(keyOf(provider)).recentCalls, 0);
});

test('retry policy in dispatch: retries by class, gives up on refused classes', async () => {
  const Harness = require('../src/backend/agent/harness/guarded_agent_harness');
  const Manager = require('../src/backend/agent/tools/tool_manager');
  const run = async answers => {
    let calls = 0;
    const harness = new Harness({ toolManager: new Manager(), dispatch: async () => { calls++; const next = answers.shift(); if (next instanceof Error) throw next; return next; } });
    const result = await harness.run({ userMessage: 'chào', messages: [{ role: 'user', content: 'chào' }], provider: { id: 'fixture', supportsToolCalling: true }, enabledToolNames: [], context: {} })
      .catch(error => ({ error }));
    return { result, calls };
  };
  const quick = status => httpError(status, { retryAfterMs: 5 });
  const twice = await run([quick(503), quick(503), { content: 'Xin chào.' }]);
  assert.equal(twice.calls, 3);
  assert.deepEqual(twice.result.trace.steps.filter(step => step.type === 'PROVIDER_RETRY').map(step => [step.attempt, step.errorClass, step.waitMs]), [[1, 'overloaded', 5], [2, 'overloaded', 5]]);
  const refused = await run([httpError(401), { content: 'x' }]);
  assert.equal(refused.calls, 1, 'auth is not retried');
  // Three attempts on the model, then the next model in the list (the test data has a second one).
  const exhausted = await run([quick(503), quick(503), quick(503), { content: 'x' }]);
  const steps = exhausted.result.trace.steps;
  assert.equal(steps.filter(step => step.type === 'PROVIDER_RETRY' && step.providerId === 'fixture').length, 2);
  assert.deepEqual(steps.filter(step => step.type === 'PROVIDER_GAVE_UP').map(step => [step.providerId, step.reason, step.switchModel]), [['fixture', 'attempts', true]]);
  assert.notEqual(steps.find(step => step.type === 'MODEL_USAGE')?.providerId, 'fixture');
});

test('GET /api/admin/ai/health: admins read the per-model health; other accounts are refused', async t => {
  const http = require('node:http');
  process.env.BOOTSTRAP_ADMIN_PASSWORD ||= 'test-admin-bootstrap';
  const auth = require('../src/backend/services/auth_service');
  const previous = { accounts: auth.accounts, sessions: auth.sessions };
  t.after(() => { auth.accounts = previous.accounts; auth.sessions = previous.sessions; });
  t.mock.method(auth, 'persistAccounts', () => {}); t.mock.method(auth, 'persistSessions', () => {});
  auth.accounts = [{ id: 'root', username: 'root', role: 'admin', isActive: true, passwordHash: auth.hashPassword('root-test-pass') },
    { id: 'u1', username: 'user', role: 'user', isActive: true, passwordHash: auth.hashPassword('user-test-pass') }];
  auth.sessions = {};
  const health = require('../src/backend/llm/reliability/health').shared;
  health.reset();
  t.after(() => health.reset());
  health.recordCall('bench-h|m', { provider: { id: 'bench-h', name: 'Health test', model: 'm' }, ok: true, totalMs: 900 });
  const server = http.createServer((req, res) => require('../src/backend/routes/router').handleRequest(req, res));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async token => { const response = await fetch(`${base}/api/admin/ai/health`, { headers: { Cookie: `kh_session=${token}` } }); return { status: response.status, data: await response.json() }; };
  const admin = await get(auth.login('root', 'root-test-pass').token);
  assert.equal(admin.status, 200);
  assert.equal(admin.data.windowMinutes, 15);
  assert.equal(admin.data.settings.routerMode, require('../src/backend/llm/config').load().routerMode);
  assert.ok(Array.isArray(admin.data.settings.admission.models));
  const model = admin.data.models.find(item => item.providerId === 'bench-h');
  assert.deepEqual([model.providerName, model.calls, model.latencyMs.p50, model.circuit.state], ['Health test', 1, 900, 'closed']);
  assert.equal((await get(auth.login('user', 'user-test-pass').token)).status, 403);
  const anonymous = await fetch(`${base}/api/admin/ai/health`);
  assert.ok([401, 403].includes(anonymous.status));
});

test('per-model queues: a busy local model does not hold cloud places; the global cap still applies', async t => {
  const admission = require('../src/backend/governance/admission');
  const outer = { cap: process.env.GOVERNED_MODEL_GLOBAL_CONCURRENCY };
  t.after(() => {
    if (outer.cap === undefined) delete process.env.GOVERNED_MODEL_GLOBAL_CONCURRENCY; else process.env.GOVERNED_MODEL_GLOBAL_CONCURRENCY = outer.cap;
    admission.reset();
  });
  const local = { id: 'l', model: 'q', type: 'ollama', baseUrl: 'http://localhost:11434' };
  const cloud = { id: 'c', model: 'g', type: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com' };
  assert.deepEqual([admission.placesFor(local), admission.placesFor(cloud), admission.placesFor({ ...cloud, concurrency: 3 })], [1, 8, 3]);
  const hold = () => { let release; const gate = new Promise(resolve => { release = resolve; }); return { gate, release }; };
  admission.reset();
  const slow = hold();
  const busyLocal = admission.runModel(local, () => slow.gate, { timeoutMs: 1000 });
  await assert.rejects(admission.runModel(local, async () => 'x', { timeoutMs: 30 }), error => error.code === 'QUEUE_TIMEOUT', 'one place for a local model');
  assert.equal(await admission.runModel(cloud, async () => 'cloud', { timeoutMs: 30 }), 'cloud', 'the cloud model is not behind the local one');
  slow.release(); await busyLocal;
  // Global cap: 2 places for all models together.
  process.env.GOVERNED_MODEL_GLOBAL_CONCURRENCY = '2';
  admission.reset();
  const a = hold(), b = hold();
  const running = [admission.runModel(cloud, () => a.gate, { timeoutMs: 1000 }), admission.runModel({ ...cloud, id: 'c2' }, () => b.gate, { timeoutMs: 1000 })];
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(admission.runModel({ ...cloud, id: 'c3' }, async () => 'x', { timeoutMs: 30 }), error => error.code === 'QUEUE_TIMEOUT');
  assert.equal(admission.queues().global.active, 2);
  a.release(); b.release(); await Promise.all(running);
});
