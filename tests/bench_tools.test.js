'use strict';

// Benchmark tooling (scripts/bench): the mock model server speaks the protocol the OpenAI
// adapter reads, faults happen as specified, the oracle replays recorded contracts, cassettes
// key requests stably and refuse personal data, and statistics are computed as documented.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const stats = require('../scripts/bench/lib/stats');
const { startMockServer } = require('../scripts/bench/lib/mock_server');
const { startFaultProxy, SCENARIOS } = require('../scripts/bench/lib/fault_proxy');
const { Cassette, keyOf, scanSensitive } = require('../scripts/bench/lib/cassette');
const oracle = require('../scripts/bench/lib/oracle');
const latency = require('../scripts/bench/lib/latency');
const providers = require('../scripts/bench/lib/providers');
const requestTime = require('../src/backend/services/request_time');
const callOpenAI = require('../src/backend/llm/adapters/openai_chat').call;

const HOST = '127.0.0.1';
const provider = baseUrl => ({ id: 'bench-test', baseUrl, model: 'bench', apiKey: 'bench', supportsToolCalling: true, supportsStreaming: true });
const tools = [{ type: 'function', function: { name: 'plan_query', description: 'contract', parameters: { type: 'object' } } }];
const ask = (url, options = {}, withTools = false) => callOpenAI(provider(url), [{ role: 'user', content: 'Có bao nhiêu trạm?' }], withTools ? tools : [], undefined, options);

test('stats: nearest-rank quantiles, summaries, paired comparison and a repeatable random source', () => {
  assert.equal(stats.quantile([5, 1, 3, 2, 4], 0.5), 3);
  assert.equal(stats.quantile([], 0.5), null);
  const summary = stats.summarize([10, 20, 30, null, 'x', 40]);
  assert.equal(summary.n, 4);
  assert.equal(summary.min, 10);
  assert.equal(summary.max, 40);
  assert.equal(stats.summarize([]).p50, null);
  const random = stats.seeded(7), again = stats.seeded(7);
  const first = [random(), random(), random()];
  assert.deepEqual(first, [again(), again(), again()]);
  assert.ok(first.every(value => value >= 0 && value < 1));
  const paired = stats.paired({ a: true, b: false, c: true, only: true }, { a: true, b: true, c: false });
  assert.deepEqual(paired, { cases: 3, wins: 1, losses: 1, ties: 1, winIds: ['b'], lossIds: ['c'] });
});

test('request time can be pinned for a benchmark and returns to the wall clock when unpinned', () => {
  try {
    const pinned = requestTime.pinNow('2026-10-26T04:13:31.269Z');
    assert.equal(pinned.toISOString(), '2026-10-26T04:13:31.269Z');
    assert.equal(requestTime.currentNow().toISOString(), '2026-10-26T04:13:31.269Z');
    assert.equal(requestTime.create('tháng này có bao nhiêu hóa đơn?').today, '2026-10-26');
    assert.throws(() => requestTime.pinNow('not a date'), /TEMPORAL_DATE_INVALID/);
  } finally {
    requestTime.pinNow(null);
  }
  assert.ok(Math.abs(requestTime.currentNow().getTime() - Date.now()) < 5000);
});

test('mock server answers text, streamed text and tool calls in the format the OpenAI adapter reads', async () => {
  const server = await startMockServer({ host: HOST, responder: body => (body.tools?.length
    ? { toolCalls: [{ name: 'plan_query', arguments: { kind: 'data', root: 'T_BTS' } }] }
    : { content: 'Có 12 trạm đang hoạt động.' }) });
  try {
    const plain = await ask(server.url);
    assert.equal(plain.content, 'Có 12 trạm đang hoạt động.');
    assert.ok(plain.usage.inputTokens > 0, 'usage is reported (estimated by the mock)');
    const events = [];
    const streamed = await ask(server.url, { onAnswer: event => events.push(event.type) });
    assert.equal(streamed.content, 'Có 12 trạm đang hoạt động.');
    assert.ok(events.length > 0, 'the streamed answer reaches onAnswer');
    const called = await ask(server.url, { onAnswer: () => {} }, true);
    assert.equal(called.tool_calls.length, 1);
    assert.equal(called.tool_calls[0].function.name, 'plan_query');
    assert.deepEqual(JSON.parse(called.tool_calls[0].function.arguments), { kind: 'data', root: 'T_BTS' });
    assert.equal(server.requests.length, 3);
    assert.deepEqual(server.requests.map(item => item.stream), [false, true, true]);
  } finally { await server.close(); }
});

test('mock server plays error answers and a dropped connection', async () => {
  let turn = 0;
  const server = await startMockServer({ host: HOST, responder: () => (++turn === 1 ? { status: 429, headers: { 'retry-after': '1' } } : { destroy: true }) });
  try {
    await assert.rejects(ask(server.url), /429/);
    await assert.rejects(ask(server.url));
    assert.deepEqual(server.requests.map(item => item.outcome), ['http_429', 'destroyed']);
  } finally { await server.close(); }
});

test('fault proxy: 429 then pass-through, 503 three times, a cut stream, a provider down for a window', async () => {
  const upstream = await startMockServer({ host: HOST, responder: () => ({ content: 'Một câu trả lời đủ dài để bị cắt giữa chừng khi truyền theo dòng sự kiện.' }) });
  try {
    const f1 = await startFaultProxy({ upstream: upstream.url, scenario: 'F1', host: HOST });
    await assert.rejects(ask(f1.url), /429/);
    assert.match((await ask(f1.url)).content, /Một câu trả lời/);
    assert.deepEqual(f1.requests.map(item => item.outcome), ['http_429', 'http_200']);
    await f1.close();

    const f2 = await startFaultProxy({ upstream: upstream.url, scenario: 'F2', host: HOST });
    for (let index = 0; index < SCENARIOS.F2.count; index++) await assert.rejects(ask(f2.url), /503/);
    assert.match((await ask(f2.url)).content, /Một câu trả lời/);
    await f2.close();

    const f5 = await startFaultProxy({ upstream: upstream.url, scenario: 'F5', host: HOST, options: { cutAfterBytes: 60 } });
    await assert.rejects(ask(f5.url, { onAnswer: () => {} }));
    assert.equal(f5.requests[0].outcome, 'cut');
    await f5.close();

    const f9 = await startFaultProxy({ upstream: upstream.url, scenario: 'F9', host: HOST, options: { downMs: 300 } });
    await assert.rejects(ask(f9.url));
    await new Promise(resolve => setTimeout(resolve, 350));
    assert.match((await ask(f9.url)).content, /Một câu trả lời/);
    assert.deepEqual(f9.requests.map(item => item.outcome), ['dropped', 'http_200']);
    await f9.close();
  } finally { await upstream.close(); }
});

test('fault proxy records answers into a cassette and replays them without the upstream', async () => {
  const upstream = await startMockServer({ host: HOST, responder: () => ({ content: 'Đã ghi.' }) });
  const cassette = new Cassette({}, { purpose: 'test' });
  const recorder = await startFaultProxy({ upstream: upstream.url, host: HOST, record: cassette });
  assert.equal((await ask(recorder.url)).content, 'Đã ghi.');
  await recorder.close();
  await upstream.close();
  assert.equal(cassette.size, 1);
  const player = await startFaultProxy({ replay: cassette, host: HOST });
  try {
    assert.equal((await ask(player.url)).content, 'Đã ghi.');
    assert.equal(player.requests[0].outcome, 'replayed');
  } finally { await player.close(); }
});

test('cassette keys ignore key order and streaming, and personal data blocks saving', () => {
  const a = keyOf('POST', '/v1/chat/completions?key=secret', { model: 'm', messages: [{ role: 'user', content: 'x' }], stream: true });
  const b = keyOf('post', '/v1/chat/completions', JSON.stringify({ messages: [{ content: 'x', role: 'user' }], model: 'm' }));
  assert.equal(a, b);
  assert.notEqual(a, keyOf('POST', '/v1/chat/completions', { model: 'm', messages: [{ role: 'user', content: 'y' }] }));
  assert.deepEqual(scanSensitive('Gọi 0912345678 hoặc a.b@example.com').map(item => item.name).sort(), ['email', 'phone']);
  assert.deepEqual(scanSensitive('Tổng 24.368 thiết bị, mã 2026-11-26'), []);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-cassette-'));
  try {
    const cassette = new Cassette();
    cassette.put('k1', { status: 200, body: '{"content":"CCCD 012345678901"}' });
    assert.throws(() => cassette.save(path.join(dir, 'c.json')), error => error.code === 'CASSETTE_SENSITIVE');
    assert.equal(fs.existsSync(path.join(dir, 'c.json')), false);
    const clean = new Cassette();
    clean.put('k2', { status: 200, body: '{"content":"Có 12 trạm."}' });
    // Keys are request hashes: twelve hex digits in a row there are not a citizen ID.
    clean.put('ab123456789012cd', { status: 200, body: '{}' });
    clean.save(path.join(dir, 'c.json'));
    assert.equal(Cassette.load(path.join(dir, 'c.json')).get('k2').body, '{"content":"Có 12 trạm."}');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('oracle harvests the compiled contract and SQL of each passing case and answers only the contract call', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-oracle-'));
  try {
    const file = path.join(dir, 'run.json');
    fs.writeFileSync(file, JSON.stringify({ summary: { runId: 'rftpms-2026-11-26T08-07-18-617Z', providerId: 'p' }, results: [
      { id: 'bts', group: 'aggregate', passed: true, turns: [{ question: 'Có bao nhiêu trạm BTS đang hoạt động?', sql: [{ ok: true, sql: 'SELECT 1' }],
        steps: [{ type: 'V2_CONTRACT', contract: { kind: 'data', root: 'Wrong' } }, { type: 'V2_CONTRACT_REJECTED' },
          { type: 'V2_CONTRACT', contract: { kind: 'data', root: 'T_BTS' } }, { type: 'V2_COMPILED' }] }] },
      { id: 'bts-list', group: 'list', passed: true, turns: [{ question: 'Có bao nhiêu trạm BTS đang hoạt động? Liệt kê kèm địa chỉ', steps: [{ type: 'V2_CONTRACT', contract: { kind: 'data', root: 'T_BTS', operation: 'list' } }, { type: 'V2_COMPILED' }] }] },
      { id: 'failed', group: 'list', passed: false, turns: [{ question: 'x', steps: [] }] }] }));
    const harvested = oracle.harvest(file);
    assert.equal(harvested.recordedAt, '2026-11-26T08:07:18.617Z');
    assert.deepEqual(Object.keys(harvested.cases), ['bts', 'bts-list']);
    assert.deepEqual(harvested.cases.bts.turns[0].contract, { kind: 'data', root: 'T_BTS' }, 'the contract that compiled, not the rejected one');
    assert.deepEqual(harvested.cases.bts.turns[0].sql, ['SELECT 1']);
    const respond = oracle.responder(harvested);
    const body = question => ({ tools, messages: [{ role: 'system', content: 'rules' }, { role: 'user', content: `TODAY: 2026-11-26\nQUESTION: ${question}` }] });
    assert.deepEqual(respond(body('Có bao nhiêu trạm BTS đang hoạt động? Liệt kê kèm địa chỉ')).toolCalls[0].arguments.operation, 'list', 'the longest recorded question wins');
    assert.equal(respond(body('Có bao nhiêu trạm BTS đang hoạt động?')).toolCalls[0].arguments.root, 'T_BTS');
    const repair = body('Có bao nhiêu trạm BTS đang hoạt động?');
    repair.messages.push({ role: 'assistant', content: null }, { role: 'user', content: 'The contract was rejected: v2_contract_invalid. Fix only that problem.' });
    assert.equal(respond(repair).toolCalls[0].arguments.root, 'T_BTS', 'a repair round finds the question one message back');
    assert.deepEqual(respond(body('Câu hỏi chưa ghi')), { content: '' });
    assert.deepEqual(respond({ messages: [{ role: 'user', content: 'Có bao nhiêu trạm BTS đang hoạt động?' }] }), { content: '' }, 'only the contract call is answered');
    assert.equal(respond.hits.length, 3);
    assert.equal(respond.misses.length, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('latency profile: real model-call durations by provider kind, estimate error, and sampling within the recorded range', () => {
  const now = Date.parse('2026-12-19T00:00:00Z');
  const record = (sessionId, providerId, durationMs, inputTokens, inputTokensEstimated, timestamp = '2026-12-18T10:00:00Z') => ({ timestamp,
    requestPayload: { sessionId, diagnostics: { steps: [{ type: 'MODEL_USAGE', providerId, model: 'm', durationMs, inputTokens, inputTokensEstimated }] } } });
  const records = [record('s1', 'cloud', 1000, 700, 1000), record('s2', 'cloud', 3000, 800, 1000), record('s3', 'ollama', 9000, 1000, 1000),
    record('eval-x', 'cloud', 99999, 1, 1), record('s4', 'cloud', 88888, 1, 1, '2026-01-01T00:00:00Z')];
  const profile = latency.buildProfile(records, { now, days: 60, isLocal: id => id === 'ollama' });
  assert.equal(profile.turns, 3, 'evaluation sessions and old records are left out');
  assert.equal(profile.latency.cloud.n, 2);
  assert.equal(profile.latency.local.n, 1);
  assert.equal(profile.tokenEstimate.cloud.actualOverEstimate.p50, 0.7);
  assert.equal(profile.tokenEstimate.local.absoluteError.p50, 0);
  const draw = latency.sampler(profile.latency.cloud, stats.seeded(3));
  for (let index = 0; index < 50; index++) { const value = draw(); assert.ok(value >= 1000 && value <= 3000, `${value} within the recorded range`); }
});

test('benchmark providers exist only in the benchmark process and leave the usage counter alone', async () => {
  const manager = require('../src/backend/services/ai_provider_manager');
  const usage = require('../src/backend/services/ai_usage_service');
  const original = { get: manager.getProviderForExecution, record: usage.service.record };
  const synthetic = providers.syntheticProvider({ id: 'bench-unit', baseUrl: 'http://127.0.0.2:1/v1' });
  assert.throws(() => providers.syntheticProvider({ id: 'real', baseUrl: 'x' }), /bench-/);
  assert.equal(synthetic.executionClass, 'remote');
  assert.equal(providers.syntheticProvider({ id: 'bench-l', baseUrl: 'x', local: true }).executionClass, 'local');
  const registry = providers.install([synthetic]);
  try {
    assert.equal(manager.getProviderForExecution('bench-unit'), synthetic);
    assert.equal(await usage.service.record({ providerId: 'bench-unit', tokens: 10 }), undefined);
  } finally { registry.restore(); }
  assert.equal(manager.getProviderForExecution, original.get);
  assert.equal(usage.service.record, original.record);
});

test('benchmark group file names datasets that exist and runners the benchmark knows', () => {
  const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/bench/groups.json'), 'utf8'));
  const runners = new Set(['mock_chat', 'oracle', 'suite', 'overflow', 'fault', 'concurrency', 'long_run', 'live_only', 'live_local']);
  const missing = spec => Boolean(spec.localOnly) && !fs.existsSync(path.join(__dirname, '..', spec.cases));
  for (const [name, spec] of Object.entries(config.datasets)) {
    if (missing(spec)) continue;
    const cases = JSON.parse(fs.readFileSync(path.join(__dirname, '..', spec.cases), 'utf8')).cases;
    assert.ok(cases.length > 0, `${name} has cases`);
  }
  for (const [name, group] of Object.entries(config.groups)) {
    assert.ok(runners.has(group.runner), `${name} runner ${group.runner}`);
    if (group.runner === 'suite') continue;
    assert.ok(config.datasets[group.dataset], `${name} dataset ${group.dataset}`);
    if (missing(config.datasets[group.dataset])) continue;
    const ids = new Set(JSON.parse(fs.readFileSync(path.join(__dirname, '..', config.datasets[group.dataset].cases), 'utf8')).cases.map(item => item.id));
    for (const id of [...(Array.isArray(group.cases) ? group.cases : []), ...(group.liveSubset || []), ...(group.question ? [group.question] : [])]) {
      assert.ok(ids.has(id), `${name}: case ${id} exists in ${group.dataset}`);
    }
  }
});

test('a failure with the recorded SQL is changed data; another query is the harness', () => {
  const recorded = { turns: [{ sql: ['SELECT COUNT(*) AS [Số bản ghi] FROM [dbo].[T_Wifi] t0'] }] };
  const run = sql => ({ passed: false, turns: [{ sql: [{ ok: true, sql }] }] });
  assert.equal(oracle.failureCause(run('SELECT  COUNT(*) AS [Số điểm wifi công cộng]\nFROM [dbo].[T_Wifi] t0'), recorded), 'data_changed');
  assert.equal(oracle.failureCause(run('SELECT COUNT(*) AS [Số bản ghi] FROM [dbo].[T_Wifi] t0 WHERE t0.[IsActive] = 1'), recorded), 'harness');
  assert.equal(oracle.failureCause({ passed: false, turns: [{ sql: [] }] }, recorded), 'harness', 'no SQL run is not changed data');
  assert.equal(oracle.failureCause(run('SELECT 1'), undefined), 'harness');
  assert.equal(oracle.failureCause({ passed: true, turns: [] }, recorded), null);
});
