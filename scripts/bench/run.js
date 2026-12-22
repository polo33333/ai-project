'use strict';

// Harness benchmark (docs/harness-upgrade/06-benchmark-and-evaluation.md).
//
//   node --expose-gc scripts/bench/run.js --groups B1,B2,B7 [--label baseline] [--repeat 3]
//   node scripts/bench/run.js logs            latency profile + token estimate error from the chat log (read-only)
//   node scripts/bench/run.js report <file>   HTML report from a result file
//   node scripts/bench/run.js --groups B6 --live --provider <id> --confirm-live   real model (costs money; ask first)
//     add --record to keep the model's answers in output/bench/cassettes/ (not in git), --cases a,b for a subset
//   node scripts/bench/run.js --groups B6R --replay <cassette.json>   replays a recorded live run (free)
//
// Free modes run the real harness in-process (core.chat, governance, SQL Server read-only)
// against model servers on 127.0.0.x: mock (latency drawn from real model calls), oracle
// (contracts from a passing live run), fault (injected provider faults). Benchmark sessions are
// named eval-bench-* and removed at the end like the live evaluation's; providers are
// in-process only (lib/providers.js), nothing is added to the provider list or usage counters.

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const root = path.resolve(__dirname, '../..');
const argv = process.argv.slice(2);
const command = argv[0] && !argv[0].startsWith('--') ? argv[0] : 'run';
const args = Object.fromEntries(argv.reduce((pairs, value, index, list) =>
  value.startsWith('--') ? [...pairs, [value.slice(2), list[index + 1]?.startsWith('--') ? true : list[index + 1] ?? true]] : pairs, []));

const { summarize, sum, rate, seeded } = require('./lib/stats');
const { startSampler } = require('./lib/resources');
const { startMockServer } = require('./lib/mock_server');
const { startFaultProxy } = require('./lib/fault_proxy');
const { Cassette } = require('./lib/cassette');
const latency = require('./lib/latency');
const oracleLib = require('./lib/oracle');
const providersLib = require('./lib/providers');

const GEMINI_PAYMENT = '374b5858-2cf4-4eac-9bd6-72d0686d372c';
const CLOUD_HOST = '127.0.0.2'; // not "localhost" to governance and the PII filter: the remote-model path, as for Gemini
const LOCAL_HOST = '127.0.0.1';
const EXTERNAL_TOOL = /^(web_search|search_web|mcp_|call_mcp|http_request)/;

const config = JSON.parse(fs.readFileSync(path.join(root, 'tests/fixtures/bench/groups.json'), 'utf8'));
// A dataset is one SQL source, its questions, and the passing live run its oracle replays.
const datasets = new Map();
function dataset(name = config.defaultDataset) {
  if (datasets.has(name)) return datasets.get(name);
  const spec = config.datasets[name];
  if (!spec) throw new Error(`Unknown dataset: ${name}`);
  if (spec.localOnly && !fs.existsSync(path.join(root, spec.cases))) throw new Error(`Dataset ${name} is not on this machine: ${spec.localOnly}`);
  const cases = JSON.parse(fs.readFileSync(path.join(root, spec.cases), 'utf8')).cases;
  const oracleFile = path.resolve(root, spec.oracleRun);
  const oracle = fs.existsSync(oracleFile) ? oracleLib.harvest(oracleFile) : null;
  // Each case carries its source: it is chosen as on the chat page, not by which source is the default.
  const byId = new Map(cases.map(item => [item.id, { ...item, source: spec.source }]));
  const value = { name, source: spec.source, cases, oracle, oracleFile: path.relative(root, oracleFile),
    has: id => byId.has(id), get: id => byId.get(id) };
  datasets.set(name, value);
  return value;
}

// A SQL source that does not answer would turn every case into a connection timeout: check first.
async function sourceReachable(env, data) {
  const source = await env.storage.run(() => require(path.join(root, 'src/backend/services/sql_connector')).getDbSources()
    .find(item => String(item.dbName || '').toLowerCase() === String(data.source).toLowerCase() || item.id === data.source), { files: ['db_sources.json'] });
  if (!source) return { ok: false, reason: `SQL source ${data.source} is not configured` };
  const [host, port] = String(source.host || '').split(/[:,]/);
  const ok = await new Promise(resolve => {
    const socket = require('node:net').connect({ host, port: Number(port) || 1433, timeout: 6000 });
    socket.on('connect', () => { socket.destroy(); resolve(true); });
    socket.on('timeout', () => { socket.destroy(); resolve(false); });
    socket.on('error', () => resolve(false));
  });
  return ok ? { ok } : { ok, reason: `SQL source ${data.source} does not answer (TCP ${host}:${Number(port) || 1433})` };
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const log = (...parts) => console.log(...parts);

// ── time split of one turn ────────────────────────────────────────────────────
function turnMetrics(turn) {
  const calls = turn.calls || [];
  const runs = turn.toolRuns || [];
  const modelMs = sum(calls.map(call => call.durationMs));
  const sqlMs = sum(runs.filter(run => run.tool === 'execute_sql_query').map(run => run.ms));
  const externalMs = sum(runs.filter(run => EXTERNAL_TOOL.test(run.tool || '')).map(run => run.ms));
  const latencyMs = Number.isFinite(turn.latencyMs) ? turn.latencyMs : null;
  return { latencyMs, ttftMs: turn.streaming?.firstTextMs ?? null, modelMs, sqlMs, externalMs,
    harnessMs: latencyMs === null ? null : Math.max(0, latencyMs - modelMs - sqlMs - externalMs),
    modelCalls: turn.modelCalls ?? calls.length, inputTokens: turn.inputTokens ?? null,
    callsWithoutDuration: calls.filter(call => !Number.isFinite(call.durationMs)).length, status: turn.status || null, error: turn.error || null };
}
function summarizeTurns(turns) {
  const metrics = turns.map(turnMetrics);
  const pick = key => summarize(metrics.map(item => item[key]));
  return { turns: metrics.length, latencyMs: pick('latencyMs'), ttftMs: pick('ttftMs'), modelMs: pick('modelMs'), sqlMs: pick('sqlMs'),
    harnessMs: pick('harnessMs'), modelCalls: pick('modelCalls'), inputTokens: pick('inputTokens'),
    errors: metrics.filter(item => item.error || (item.status && item.status !== 'SUCCESS')).length,
    errorCodes: Object.entries(metrics.reduce((counts, item) => { const code = item.error || (item.status !== 'SUCCESS' ? item.status : null); if (code) counts[code] = (counts[code] || 0) + 1; return counts; }, {})),
    callsWithoutDuration: sum(metrics.map(item => item.callsWithoutDuration)) };
}

// ── environment ────────────────────────────────────────────────────────────────
async function openEnvironment() {
  process.chdir(root);
  const storage = require(path.join(root, 'src/backend/storage'));
  storage.loadEnvironment();
  // Repeated questions would be answered from the contract cache and skip the model call.
  if (args['contract-cache'] !== 'on') process.env.V2_CONTRACT_CACHE = 'off';
  await storage.bootstrapStorage();
  const account = await storage.run(() => structuredClone(storage.read('accounts.json', []).find(item => item.role === 'admin' && item.isActive !== false)), { files: ['accounts.json'] });
  if (!account) throw new Error('No active admin account for the benchmark.');
  const evaluation = require(path.join(root, 'scripts/eval/live_harness_eval.js'));
  const requestTime = require(path.join(root, 'src/backend/services/request_time'));
  // The provider manager reads its list when first loaded, which needs a storage scope.
  await storage.run(() => {
    require(path.join(root, 'src/backend/services/ai_provider_manager'));
    require(path.join(root, 'src/backend/services/ai_usage_service'));
  }, { files: ['ai_providers.json'] });
  const registry = providersLib.install([]);
  return { storage, account, evaluation, requestTime, registry };
}

async function ensureLatencyProfile(env) {
  const existing = latency.loadProfile();
  if (existing?.latency?.cloud && !args['rebuild-profile']) return existing;
  const profile = await buildLogProfile(env.storage);
  latency.saveProfile(profile);
  return profile;
}

async function buildLogProfile(storage) {
  const metrics = require(path.join(root, 'src/backend/training/pipeline_metrics'));
  const { isLocalProvider } = require(path.join(root, 'src/backend/agent/harness/provider_classifier'));
  const [history, providers] = await storage.run(() => [structuredClone(storage.read('chat_history.json', [])), structuredClone(storage.read('ai_providers.json', []))],
    { files: ['chat_history.json', 'ai_providers.json'] });
  const byId = new Map(providers.map(item => [item.id, item]));
  return latency.buildProfile(history, { days: Number(args.days) || 60, parseTime: metrics.parseTime,
    isLocal: id => (byId.has(id) ? isLocalProvider(byId.get(id)) : /ollama|local/i.test(String(id || ''))) });
}

// ── running cases ──────────────────────────────────────────────────────────────
async function runCase(env, ctx, testCase, providerId, { history: seed = [], signal, stream = true, tag = '', onTurn = null } = {}) {
  const sessionId = `eval-${ctx.runId}-${testCase.id}${tag}`;
  const history = structuredClone(seed), turns = [];
  for (const [index, question] of testCase.turns.entries()) {
    onTurn?.(testCase.id, index);
    let turn;
    try { turn = await env.evaluation.ask(env.storage, env.account, sessionId, question, structuredClone(history), testCase, { provider: providerId, stream, signal, source: testCase.source || null }); }
    catch (error) { turn = { reply: '', error: error.code || error.message, latencyMs: null, modelCalls: null, status: 'EXCEPTION', calls: [], toolRuns: [] }; }
    turns.push({ question, ...turn });
    history.push({ role: 'user', content: question }, { role: 'assistant', content: turn.reply });
  }
  const final = turns.at(-1);
  return { id: testCase.id, group: testCase.group, ...env.evaluation.score(final.reply, testCase, final.tools), turns };
}

const compactTurn = turn => ({ question: turn.question, status: turn.status, error: turn.error || null, pipeline: turn.pipeline,
  ...turnMetrics(turn), stages: turn.stages, failures: turn.failures, reply: String(turn.reply || '').slice(0, 280),
  v2Steps: (turn.steps || []).map(step => step.type),
  // Phase 6: retries, model changes and the fallback chain.
  p6: (turn.steps || []).filter(step => /^(PROVIDER_RETRY|PROVIDER_GAVE_UP|PROVIDER_FALLBACK|ROUTE_CHAIN|MODEL_USAGE)$/.test(step.type))
    .map(({ type, stage, providerId, errorClass, attempt, waitMs, reason, mode, chain, code, detail }) => ({ type, stage, providerId, errorClass, attempt, waitMs, reason, mode, chain, code, detail })),
  // Phase 5: the strategy a structured call took (mode, modes tried, repairs, why it moved on).
  p5: (turn.steps || []).filter(step => /^(STRUCTURED_OUTPUT|TOOL_MODE|TOOL_RETRIED|CONTEXT_FITTED|CONTEXT_TOO_LARGE|V2_FALLBACK_BRANCH|V2_STAGED|V2_PARALLEL_SQL|V2_CATALOG_FITTED|V2_ROOT_CARRIED)$/.test(step.type))
    .map(({ type, stage, mode, tried, repairs, calls, source, repaired, fallbackReason, refusal, skipped, ok, rung, fits, tables, columns, contextWindow, neededTokensBefore, neededTokensEstimated, root }) =>
      ({ type, stage, mode, tried, repairs, calls, source, repaired, fallbackReason, refusal, skipped, ok, rung, fits, tables, columns, contextWindow, neededTokensBefore, neededTokensEstimated, root })),
  // Why a turn left the contract path: the failing steps' codes and the SQL errors.
  v2Failures: (turn.steps || []).filter(step => /FAILED|REJECTED|FALLBACK/.test(step.type)).map(step => [step.type, step.code || step.reason || step.error].filter(Boolean).join(':')),
  rejections: (turn.steps || []).filter(step => step.type === 'V2_CONTRACT_REJECTED').map(step => `${step.code}: ${step.detail || ''}`.slice(0, 200)),
  sqlErrors: (turn.sql || []).filter(call => !call.ok).map(call => String(call.error?.message || call.error || '').slice(0, 240)),
  sql: (turn.sql || []).filter(call => call.ok).map(call => call.sql) });

const { failureCause } = oracleLib;

async function withServer(options, body) {
  const server = await startMockServer(options);
  try { return await body(server); } finally { await server.close(); }
}

// Contract call answered from the oracle (or a plain chat contract), other calls with `answer`.
function chatResponder(oracle, answer, delay) {
  const fromOracle = oracle ? oracleLib.responder(oracle) : null;
  return async body => {
    const tools = (body.tools || []).map(tool => tool.function?.name || tool.name);
    const ms = delay ? delay() : 0;
    if (tools.includes('plan_query')) {
      const recorded = fromOracle ? fromOracle(body) : null;
      return recorded?.toolCalls ? { ...recorded, delayMs: ms } : { toolCalls: [{ name: 'plan_query', arguments: { kind: 'chat' } }], delayMs: ms };
    }
    return { content: answer, delayMs: ms, chunkDelayMs: delay ? 15 : 0 };
  };
}

// ── groups ─────────────────────────────────────────────────────────────────────
async function oracleGroup(env, ctx, name, group) {
  const data = dataset(group.dataset);
  const oracle = data.oracle;
  const repeat = Math.max(1, Number(args.repeat) || group.repeat || 1);
  const all = (group.cases === 'oracle' ? Object.keys(oracle.cases) : group.cases).filter(id => data.has(id));
  // --cases a,b: a subset (the prompt lab's tuning or held-out cases).
  const only = args.cases ? String(args.cases).split(',').map(item => item.trim()).filter(Boolean) : null;
  const ids = only ? all.filter(id => only.includes(id)) : all;
  const covered = ids.filter(id => oracle.cases[id]?.turns.every(turn => turn.contract));
  const skipped = ids.filter(id => !covered.includes(id)).map(id => ({ id, reason: oracle.cases[id] ? 'oracle_contract_missing' : 'not_in_oracle_run' }));
  const respond = oracleLib.responder(oracle, { caseIds: covered });
  env.requestTime.pinNow(oracle.recordedAt);
  try {
    return await withServer({ responder: respond, host: CLOUD_HOST, name: 'bench-oracle' }, async server => {
      // --record here is the free check of the record → replay path: the oracle's answers go into
      // a cassette that --replay must play back without a miss (the requests are deterministic).
      const recorder = args.record ? await startRecording(name, data, covered, oracle.recordedAt, providersLib.syntheticProvider({ id: 'bench-oracle', baseUrl: server.url }), server.url) : null;
      // --oracle-native: the mock declares schema-constrained output, so structured stages take their native mode.
      env.registry.set(providersLib.syntheticProvider({ id: 'bench-oracle', baseUrl: recorder ? recorder.url : server.url,
        ...(args['oracle-native'] ? { profileOverrides: { structured: { constrained: 'json_schema' } } } : {}) }));
      try {
      const stop = startSampler();
      const results = [];
      for (let round = 0; round < repeat; round++) {
        for (const id of covered) results.push({ round, ...(await runCase(env, ctx, data.get(id), 'bench-oracle', { tag: `-r${round}`, onTurn: respond.at })) });
      }
      const resources = stop();
      const first = results.filter(item => item.round === 0).map(item => ({ ...item, cause: failureCause(item, oracle.cases[item.id]) }));
      const harnessFailures = first.filter(item => item.cause === 'harness');
      return { mode: 'oracle', dataset: data.name, source: data.source, oracleRun: data.oracleFile, pinnedNow: oracle.recordedAt, repeat, cases: covered.length, skipped,
        passed: first.filter(item => item.passed).length, accuracy: rate(first.filter(item => item.passed).length, first.length),
        failedIds: first.filter(item => !item.passed).map(item => item.id),
        // Failures with the recorded SQL are changed data; the rest are the harness's.
        dataChanged: first.filter(item => item.cause === 'data_changed').map(item => item.id),
        harnessFailures: harnessFailures.map(item => item.id),
        harnessAccuracy: rate(first.length - harnessFailures.length, first.length),
        summary: summarizeTurns(results.flatMap(item => item.turns)), resources,
        oracle: { hits: respond.hits.length, misses: respond.misses.length, missSamples: respond.misses.slice(0, 5), modelRequests: server.requests.length,
          ...(respond.enumMisses.length ? { enumMisses: respond.enumMisses } : {}), ...(respond.stagedB ? { stagedB: respond.stagedB } : {}) },
        ...(recorder ? { recording: recorder.save(ctx) } : {}),
        results: results.map(item => ({ round: item.round, id: item.id, passed: item.passed, cause: item.round === 0 ? failureCause(item, oracle.cases[item.id]) : undefined,
          missing: item.missing, forbidden: item.forbidden, turns: item.turns.map(compactTurn) })) };
      } finally { await recorder?.close(); }
    });
  } finally { env.requestTime.pinNow(null); }
}

async function mockChatGroup(env, ctx, name, group) {
  const data = dataset(group.dataset);
  const profile = await ensureLatencyProfile(env);
  const repeat = Math.max(1, Number(args.repeat) || group.repeat || 1);
  const delay = latency.sampler(profile.latency.cloud, seeded(Number(args.seed) || 7));
  return withServer({ responder: chatResponder(null, group.mockAnswer, delay), host: CLOUD_HOST, name: 'bench-mock' }, async server => {
    env.registry.set(providersLib.syntheticProvider({ id: 'bench-mock', baseUrl: server.url }));
    const stop = startSampler();
    const results = [];
    for (let round = 0; round < repeat; round++) for (const id of group.cases) {
      const testCase = { ...data.get(id), must: [], mustNot: [] }; // a mock answer is not judged for content
      results.push({ round, ...(await runCase(env, ctx, testCase, 'bench-mock', { tag: `-r${round}` })) });
    }
    return { mode: 'mock', latencyProfile: profile.builtAt, repeat, cases: group.cases.length, summary: summarizeTurns(results.flatMap(item => item.turns)),
      resources: stop(), modelRequests: server.requests.length,
      results: results.map(item => ({ round: item.round, id: item.id, turns: item.turns.map(compactTurn) })) };
  });
}

async function suiteGroup(env, ctx, name, group) {
  const suites = [];
  for (const suite of group.suites) {
    const started = Date.now();
    const output = await new Promise(resolve => {
      const child = spawn(process.execPath, ['--test-reporter=tap', ...suite.args], { cwd: root, env: { ...process.env, NODE_ENV: 'test' } });
      let text = '';
      child.stdout.on('data', chunk => { text += chunk; });
      child.stderr.on('data', chunk => { text += chunk; });
      child.on('close', code => resolve({ code, text }));
    });
    const count = label => Number((output.text.match(new RegExp(`^# ${label} (\\d+)`, 'm')) || [])[1] ?? NaN);
    suites.push({ name: suite.name, exitCode: output.code, tests: count('tests'), pass: count('pass'), fail: count('fail'), skipped: count('skipped'), durationMs: Date.now() - started });
  }
  return { mode: 'suite', suites, passed: suites.every(item => item.exitCode === 0 && item.fail === 0) };
}

function syntheticHistory(turns, chars, cases) {
  const questions = cases.map(item => item.turns[0]);
  const filler = 'Đây là phần trả lời mẫu dùng để kiểm tra khả năng xử lý khi lịch sử hội thoại dài, gồm diễn giải, bảng số liệu tổng hợp và ghi chú phạm vi. ';
  const history = [];
  for (let index = 0; index < turns; index++) {
    history.push({ role: 'user', content: questions[index % questions.length] });
    history.push({ role: 'assistant', content: filler.repeat(Math.ceil(chars / filler.length)).slice(0, chars) });
  }
  return history;
}

async function overflowGroup(env, ctx, name, group) {
  const data = dataset(group.dataset);
  const oracle = data.oracle;
  const testCase = data.get(group.question);
  const history = syntheticHistory(group.historyTurns, group.historyTurnChars, data.cases);
  const respond = oracleLib.responder(oracle, { caseIds: [group.question] });
  env.requestTime.pinNow(oracle.recordedAt);
  try {
    return await withServer({ responder: respond, host: CLOUD_HOST, name: 'bench-ctx' }, async server => {
      const runs = [];
      // --windows a,b: other window sizes for this run (the group's own list otherwise).
      const windows = args.windows ? String(args.windows).split(',').map(Number).filter(value => value > 0) : group.contextWindows;
      for (const contextWindow of windows) {
        const id = `bench-ctx-${contextWindow}`;
        env.registry.set(providersLib.syntheticProvider({ id, baseUrl: server.url, contextWindow }));
        const result = await runCase(env, ctx, testCase, id, { history, tag: `-ctx${contextWindow}` });
        const turn = result.turns.at(-1);
        runs.push({ contextWindow, passed: result.passed, ...compactTurn(turn),
          contextSteps: (turn.steps || []).filter(step => /CONTEXT/.test(step.type)).map(step => step.type) });
      }
      return { mode: 'oracle', dataset: data.name, source: data.source, pinnedNow: oracle.recordedAt, historyTurns: group.historyTurns, historyChars: history.reduce((total, item) => total + item.content.length, 0),
        runs, modelRequests: server.requests.length, tokenEstimate: latency.loadProfile()?.tokenEstimate || null };
    });
  } finally { env.requestTime.pinNow(null); }
}

async function freePort(host) {
  const server = require('node:net').createServer();
  await new Promise(resolve => server.listen(0, host, resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function faultGroup(env, ctx, name, group) {
  const data = dataset(group.dataset);
  const oracle = data.oracle;
  const testCase = data.get(group.question);
  const only = args.scenarios ? String(args.scenarios).split(',') : group.scenarios;
  env.requestTime.pinNow(oracle.recordedAt);
  const scenarios = [];
  try {
    for (const scenario of only) {
      const base = oracleLib.responder(oracle, { caseIds: [group.question] });
      let contractCalls = 0;
      // F6–F8: the first contract answer is broken; later calls are answered correctly.
      const content = { F6: answer => ({ toolCalls: [{ name: 'plan_query', arguments: JSON.stringify(answer.toolCalls[0].arguments).slice(0, 40) }] }),
        F7: () => ({ content: 'Tôi sẽ tra cứu và trả lời bạn ngay sau đây.' }), F8: () => ({ content: '' }) }[scenario];
      const responder = body => {
        const answer = base(body);
        const isContract = (body.tools || []).some(tool => (tool.function?.name || tool.name) === 'plan_query');
        if (content && isContract && answer.toolCalls && contractCalls++ === 0) return content(answer);
        return answer;
      };
      const server = await startMockServer({ responder, host: LOCAL_HOST, name: 'bench-fault-upstream' });
      const proxy = ['F1', 'F2', 'F4', 'F5', 'F9'].includes(scenario)
        ? await startFaultProxy({ upstream: server.url, scenario, host: CLOUD_HOST, options: scenario === 'F4' && args['slow-ms'] ? { slowMs: Number(args['slow-ms']) } : {} }) : null;
      const baseUrl = scenario === 'F3' ? `http://${CLOUD_HOST}:${await freePort(CLOUD_HOST)}/v1` : proxy ? proxy.url : `http://${CLOUD_HOST}:${server.port}/v1`;
      const shadow = scenario === 'F3' || proxy ? null : await startFaultProxy({ upstream: server.url, host: CLOUD_HOST }); // content faults: a plain pass-through on the remote address
      const id = `bench-fault-${scenario.toLowerCase()}`;
      // --fallback-group: a second, healthy fake model in the same modelGroup (Phase 6.5; used with
      // a locked provider falls back to its group). It answers from the same mock server.
      const modelGroup = args['fallback-group'] ? `bench-group-${scenario.toLowerCase()}` : undefined;
      env.registry.set(providersLib.syntheticProvider({ id, baseUrl: shadow ? shadow.url : baseUrl, modelGroup }));
      const backup = modelGroup ? await startFaultProxy({ upstream: server.url, host: CLOUD_HOST }) : null;   // healthy pass-through on the remote address
      if (backup) env.registry.set(providersLib.syntheticProvider({ id: `${id}-backup`, baseUrl: backup.url, modelGroup }));
      const attempts = [];
      try {
        // F9: keep asking every 5 s until an answer succeeds (or 60 s), to see how long users are affected.
        const until = scenario === 'F9' ? Date.now() + 60000 : 0;
        do {
          const startedAt = Date.now();
          const result = await runCase(env, ctx, testCase, id, { tag: `-${scenario}-${attempts.length}` });
          const turn = result.turns.at(-1);
          attempts.push({ atMs: startedAt - (attempts[0]?.startedAt ?? startedAt), startedAt, passed: result.passed, ...compactTurn(turn) });
          if (result.passed || Date.now() > until) break;
          await sleep(5000);
        } while (true); // eslint-disable-line no-constant-condition
      } finally {
        await proxy?.close(); await shadow?.close(); await backup?.close(); await server.close();
      }
      scenarios.push({ scenario, attempts: attempts.map(({ startedAt, ...rest }) => rest), recovered: attempts.some(item => item.passed),
        firstAttempt: { passed: attempts[0].passed, latencyMs: attempts[0].latencyMs, status: attempts[0].status, error: attempts[0].error, modelCalls: attempts[0].modelCalls, p6: attempts[0].p6 },
        upstreamRequests: server.requests.length, backupRequests: backup ? backup.requests.length : null, proxyOutcomes: proxy ? proxy.requests.map(item => item.outcome) : null });
      log(`  ${scenario}: ${attempts[0].passed ? 'PASS' : 'FAIL'} ${attempts[0].latencyMs}ms ${attempts[0].status || ''} ${attempts[0].error || ''} | upstream ${server.requests.length}${proxy ? ` | proxy ${proxy.requests.map(item => item.outcome).join(',')}` : ''}`);
    }
  } finally { env.requestTime.pinNow(null); }
  return { mode: 'fault', dataset: data.name, source: data.source, pinnedNow: oracle.recordedAt, scenarios };
}

async function pool(items, size, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.max(1, size) }, async () => {
    while (cursor < items.length) { const index = cursor++; results[index] = await worker(items[index], index); }
  }));
  return results;
}

async function concurrencyGroup(env, ctx, name, group) {
  const profile = await ensureLatencyProfile(env);
  const testCase = { ...dataset(group.dataset).get(group.question), must: [], mustNot: [] };
  const answer = config.groups.B1.mockAnswer;
  const cloudDelay = latency.sampler(profile.latency.cloud, seeded(11));
  const cloud = await startMockServer({ responder: chatResponder(null, answer, cloudDelay), host: CLOUD_HOST, name: 'bench-cloud' });
  const local = await startMockServer({ responder: chatResponder(null, answer, () => group.mixed.localLatencyMs), host: LOCAL_HOST, name: 'bench-local' });
  env.registry.set(providersLib.syntheticProvider({ id: 'bench-cloud', baseUrl: cloud.url }));
  env.registry.set(providersLib.syntheticProvider({ id: 'bench-local', baseUrl: local.url, local: true, contextWindow: 16384 }));
  const levels = [];
  const one = async (providerId, index, tag) => {
    const result = await runCase(env, ctx, testCase, providerId, { tag: `-${tag}-${index}`, stream: false });
    return { providerId, ...turnMetrics(result.turns.at(-1)) };
  };
  try {
    for (const level of (args.levels ? String(args.levels).split(',').map(Number) : group.levels)) {
      const stop = startSampler();
      const started = Date.now();
      const items = Array.from({ length: group.requestsPerLevel }, (_, index) => index);
      const runs = await pool(items, level, index => one('bench-cloud', index, `c${level}`));
      const wallMs = Date.now() - started;
      levels.push({ concurrency: level, requests: runs.length, throughputPerSec: Math.round((runs.length / (wallMs / 1000)) * 100) / 100,
        latencyMs: summarize(runs.map(run => run.latencyMs)), harnessMs: summarize(runs.map(run => run.harnessMs)),
        errors: runs.filter(run => run.error || run.status !== 'SUCCESS').length,
        errorCodes: [...new Set(runs.map(run => run.error).filter(Boolean))], resources: stop() });
      log(`  concurrency ${level}: p50 ${levels.at(-1).latencyMs.p50}ms p95 ${levels.at(-1).latencyMs.p95}ms errors ${levels.at(-1).errors}`);
    }
    // Mixed: slow local requests start first, cloud requests right after, all at once.
    const stop = startSampler();
    const started = Date.now();
    const jobs = [
      ...Array.from({ length: group.mixed.local }, (_, index) => () => one('bench-local', index, 'mixL')),
      ...Array.from({ length: group.mixed.cloud }, (_, index) => async () => { await sleep(200); return one('bench-cloud', index, 'mixC'); }),
    ];
    const runs = await Promise.all(jobs.map(job => job()));
    const part = id => runs.filter(run => run.providerId === id);
    const mixed = { localRequests: group.mixed.local, cloudRequests: group.mixed.cloud, localLatencyMs: group.mixed.localLatencyMs, wallMs: Date.now() - started,
      cloud: { latencyMs: summarize(part('bench-cloud').map(run => run.latencyMs)), errors: part('bench-cloud').filter(run => run.error || run.status !== 'SUCCESS').length,
        errorCodes: [...new Set(part('bench-cloud').map(run => run.error).filter(Boolean))] },
      local: { latencyMs: summarize(part('bench-local').map(run => run.latencyMs)), errors: part('bench-local').filter(run => run.error || run.status !== 'SUCCESS').length,
        errorCodes: [...new Set(part('bench-local').map(run => run.error).filter(Boolean))] },
      resources: stop() };
    log(`  mixed: cloud p50 ${mixed.cloud.latencyMs.p50}ms p95 ${mixed.cloud.latencyMs.p95}ms errors ${mixed.cloud.errors} ${mixed.cloud.errorCodes.join(',')}`);
    return { mode: 'mock', latencyProfile: profile.builtAt, levels, mixed, modelRequests: { cloud: cloud.requests.length, local: local.requests.length } };
  } finally { await cloud.close(); await local.close(); }
}

async function longRunGroup(env, ctx, name, group) {
  const testCase = { ...dataset(group.dataset).get(group.question), must: [], mustNot: [] };
  const answer = config.groups.B1.mockAnswer;
  const cancellations = [];
  await withServer({ responder: chatResponder(null, answer, () => group.slowModelMs), host: CLOUD_HOST, name: 'bench-slow' }, async server => {
    env.registry.set(providersLib.syntheticProvider({ id: 'bench-slow', baseUrl: server.url }));
    for (const at of group.cancelAtMs) {
      const controller = new AbortController();
      const started = Date.now();
      let abortedAt = null;
      const timer = setTimeout(() => { abortedAt = Date.now(); controller.abort(); }, at);
      const result = await runCase(env, ctx, testCase, 'bench-slow', { tag: `-cancel${at}`, signal: controller.signal });
      clearTimeout(timer);
      const ended = Date.now();
      const turn = result.turns.at(-1);
      cancellations.push({ cancelAtMs: at, returnedAfterMs: ended - started, cancelLatencyMs: abortedAt ? ended - abortedAt : null,
        status: turn.status, error: turn.error || null, modelCalls: turn.modelCalls, finishedBeforeCancel: abortedAt === null });
      log(`  cancel at ${at}ms: returned after ${ended - started}ms (cancel latency ${abortedAt ? ended - abortedAt : '-'}ms) ${turn.status || ''} ${turn.error || ''}`);
    }
  });
  const leak = await withServer({ responder: chatResponder(null, answer, null), host: CLOUD_HOST, name: 'bench-seq' }, async server => {
    env.registry.set(providersLib.syntheticProvider({ id: 'bench-seq', baseUrl: server.url }));
    const memory = () => { global.gc?.(); const usage = process.memoryUsage(); return { rssMb: Math.round(usage.rss / 104857.6) / 10, heapMb: Math.round(usage.heapUsed / 104857.6) / 10 }; };
    const warm = await runCase(env, ctx, testCase, 'bench-seq', { tag: '-warm', stream: false });
    const before = memory();
    const stop = startSampler();
    const latencies = [];
    for (let index = 0; index < group.sequentialTurns; index++) {
      const result = await runCase(env, ctx, testCase, 'bench-seq', { tag: `-seq${index}`, stream: false });
      latencies.push(turnMetrics(result.turns.at(-1)));
    }
    const resources = stop();
    const after = memory();
    return { turns: group.sequentialTurns, gcAvailable: typeof global.gc === 'function', before, after, warmStatus: warm.turns.at(-1).status,
      heapGrowthMb: Math.round((after.heapMb - before.heapMb) * 10) / 10, rssGrowthMb: Math.round((after.rssMb - before.rssMb) * 10) / 10,
      firstTenLatencyMs: summarize(latencies.slice(0, 10).map(item => item.latencyMs)), lastTenLatencyMs: summarize(latencies.slice(-10).map(item => item.latencyMs)),
      harnessMs: summarize(latencies.map(item => item.harnessMs)), errors: latencies.filter(item => item.error || item.status !== 'SUCCESS').length, resources };
  });
  log(`  ${group.sequentialTurns} sequential turns: heap ${leak.before.heapMb} -> ${leak.after.heapMb} MB, rss ${leak.before.rssMb} -> ${leak.after.rssMb} MB`);
  return { mode: 'mock', cancellations, sequential: leak };
}

async function liveGroup(env, ctx, name, group) {
  const data = dataset(group.dataset);
  // A real model is asked every case of the dataset, also those the recorded run failed.
  const all = group.liveSubset || (group.cases === 'oracle' ? data.cases.map(item => item.id) : group.cases);
  // --cases a,b: only these cases (the smallest subset that answers the question at hand).
  const only = args.cases ? String(args.cases).split(',').map(item => item.trim()).filter(Boolean) : null;
  const unknown = (only || []).filter(id => !all.includes(id));
  if (unknown.length) throw new Error(`Not in ${name}: ${unknown.join(', ')}`);
  const ids = only || all;
  // Same "today" as the oracle run, so answers about "this month" compare across runs.
  const pin = args.pin || data.oracle?.recordedAt || null;
  if (!args.record) return caseListGroup(env, ctx, data, ids, ctx.provider, pin, 'live');
  // --record: the model is reached through a proxy on CLOUD_HOST that keeps each answer. The
  // provider keeps its id (its usage is counted as for any live run); only its address changes.
  const manager = require(path.join(root, 'src/backend/services/ai_provider_manager'));
  const real = await env.storage.run(() => structuredClone(manager.getProviderForExecution(ctx.provider)), { files: ['ai_providers.json'] });
  if (!real) throw new Error(`Provider ${ctx.provider} not found`);
  const proxy = await startRecording(name, data, ids.filter(item => data.has(item)), pin, real, real.baseUrl);
  const originalGet = manager.getProviderForExecution;
  manager.getProviderForExecution = function getProviderForExecution(providerId) {
    return providerId === real.id ? { ...originalGet.call(this, providerId), baseUrl: proxy.url } : originalGet.call(this, providerId);
  };
  try {
    const result = await caseListGroup(env, ctx, data, ids, ctx.provider, pin, 'live');
    return { ...result, recording: proxy.save(ctx) };
  } finally { manager.getProviderForExecution = originalGet; await proxy.close(); }
}

// A recording proxy in front of upstream. The cassette names the group, its cases, "today" and
// the provider's fields without credentials; it is saved under output/ (not in git) and only
// when it holds nothing that looks like personal data (lib/cassette.js).
async function startRecording(name, data, ids, pin, provider, upstream) {
  const cassette = new Cassette({}, { group: name, dataset: data.name, cases: ids, pinnedNow: pin, commit: gitCommit(), flags: harnessFlags(),
    provider: Object.fromEntries(Object.entries(provider).filter(([key]) => !/key|token|secret|password/i.test(key))) });
  const proxy = await startFaultProxy({ upstream, record: cassette, host: CLOUD_HOST });
  return {
    ...proxy,
    save(ctx) {
      cassette.meta.recordedRun = ctx.runId;
      const file = path.join(root, 'output', 'bench', 'cassettes', `${new Date().toISOString().slice(0, 10)}-${ctx.label}-${name}.json`);
      let recording;
      try { cassette.save(file); recording = { file: path.relative(root, file), entries: cassette.size, requests: proxy.requests.length }; }
      catch (error) { recording = { saved: false, reason: error.message, entries: cassette.size }; }
      log(`  cassette: ${recording.file ? `${recording.entries} answers -> ${recording.file}` : `not saved (${recording.reason})`}`);
      return recording;
    }
  };
}

// --replay <cassette>: the recorded live run again, with every model answer taken from the
// cassette (a request the cassette does not have gets an error, never the network). Answers
// come back at once, so latency is harness + SQL: the measure of harness cost. A cassette only
// fits the harness that recorded it; misses say how far the requests have moved.
async function replayGroup(env, ctx, name, group) {
  const cassette = Cassette.load(path.resolve(root, String(args.replay)));
  const meta = cassette.meta;
  if (meta.group !== name) throw new Error(`The cassette was recorded for ${meta.group}, not ${name}`);
  const data = dataset(meta.dataset || group.dataset);
  // The recorded provider's own base path: requests then reach the proxy at the recorded paths.
  let basePath = '/v1';
  try { if (meta.provider?.baseUrl) basePath = new URL(meta.provider.baseUrl).pathname.replace(/\/$/, ''); } catch { /* keep /v1 */ }
  const proxy = await startFaultProxy({ replay: cassette, host: CLOUD_HOST, basePath });
  // Same fields as the recorded provider, a benchmark id (no usage is counted for it), the proxy's address.
  env.registry.set({ ...meta.provider, id: 'bench-replay', apiKey: 'bench-no-key', baseUrl: proxy.url, isActive: false });
  try {
    const result = await caseListGroup(env, ctx, data, meta.cases, 'bench-replay', meta.pinnedNow || null, 'replay');
    const outcomes = proxy.requests.reduce((counts, item) => ({ ...counts, [item.outcome]: (counts[item.outcome] || 0) + 1 }), {});
    log(`  cassette: ${outcomes.replayed || 0} replayed, ${outcomes.cassette_miss || 0} missing`);
    return { ...result, cassette: { file: String(args.replay), recordedRun: meta.recordedRun || null, recordedCommit: meta.commit || null, recordedFlags: meta.flags || null,
      entries: cassette.size, replayed: outcomes.replayed || 0, missing: outcomes.cassette_miss || 0 } };
  } finally { await proxy.close(); }
}

function harnessFlags() {
  // The Phase 3–7 switches (LLM_CLIENT, HARNESS_RUNTIME, RETRY_POLICY, …) were removed in Phase 8:
  // what they turned on always runs. Runs recorded before that still carry them in their files.
  return Object.fromEntries(['HARNESS_PIPELINE', 'ROUTER_MODE', 'V2_CONTRACT_CACHE', 'TOKEN_CALIBRATION',
    'CONTRACT_SCHEMA', 'CONTRACT_STAGED_TIERS', 'V2_CONTRACT_CACHE_SCOPE', 'HARNESS_PROMPT_OVERRIDES']
    .map(name => [name, process.env[name] || null]));
}

async function caseListGroup(env, ctx, data, ids, providerId, pin, mode) {
  env.requestTime.pinNow(pin);
  try {
    const results = [];
    for (const id of ids.filter(item => data.has(item))) {
      const result = await runCase(env, ctx, data.get(id), providerId);
      results.push({ ...result, cause: failureCause(result, data.oracle?.cases[id]) });
      log(`  ${result.passed ? 'PASS' : 'FAIL'} ${id} | ${result.turns.map(turn => `${turn.status} ${turn.modelCalls} calls ${turn.latencyMs}ms`).join(' + ')}${results.at(-1).cause === 'data_changed' ? ' (data changed)' : ''}`);
    }
    const harnessFailures = results.filter(item => item.cause === 'harness');
    return { mode, dataset: data.name, source: data.source, providerId, pinnedNow: pin, cases: results.length, passed: results.filter(item => item.passed).length,
      accuracy: rate(results.filter(item => item.passed).length, results.length), summary: summarizeTurns(results.flatMap(item => item.turns)),
      failedIds: results.filter(item => !item.passed).map(item => item.id),
      // A failure with the same SQL as the recorded run is changed source data, not the model or harness.
      dataChanged: results.filter(item => item.cause === 'data_changed').map(item => item.id), harnessFailures: harnessFailures.map(item => item.id),
      harnessAccuracy: rate(results.length - harnessFailures.length, results.length),
      tokens: { input: sum(results.flatMap(item => item.turns.flatMap(turn => (turn.calls || []).map(call => call.inputTokens)))),
        cachedInput: sum(results.flatMap(item => item.turns.flatMap(turn => (turn.calls || []).map(call => call.cachedInputTokens)))),
        output: sum(results.flatMap(item => item.turns.flatMap(turn => (turn.calls || []).map(call => call.outputTokens)))),
        reasoning: sum(results.flatMap(item => item.turns.flatMap(turn => (turn.calls || []).map(call => call.reasoningTokens)))) },
      results: results.map(item => ({ id: item.id, passed: item.passed, cause: item.cause, missing: item.missing, forbidden: item.forbidden, turns: item.turns.map(compactTurn) })) };
  } finally { env.requestTime.pinNow(null); }
}

const RUNNERS = { mock_chat: mockChatGroup, oracle: oracleGroup, suite: suiteGroup, overflow: overflowGroup, fault: faultGroup, concurrency: concurrencyGroup, long_run: longRunGroup };

// ── commands ───────────────────────────────────────────────────────────────────
async function runGroups() {
  const live = Boolean(args.live);
  if (live && (!args.provider || !args['confirm-live'])) throw new Error('A live run calls a real model and costs money: pass --provider <id> --confirm-live after the user approved it.');
  if (live && args.provider !== GEMINI_PAYMENT) log(`Warning: live evaluations normally use "Google Gemini - Payment" (${GEMINI_PAYMENT}).`);
  const names = String(args.groups || Object.keys(config.groups).join(',')).split(',').map(item => item.trim().toUpperCase()).filter(Boolean);
  const label = String(args.label || 'run').replace(/[^\w.-]/g, '_');
  const runId = `bench-${label}-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  const env = await openEnvironment();
  const messageCheck = args['check-messages'] ? checkMessages() : null;

  if (args.replay && live) throw new Error('--replay and --live exclude each other.');
  const ctx = { runId, label, provider: args.provider };
  const out = { reportVersion: 1, runId, label, startedAt: new Date().toISOString(), live, node: process.version, platform: `${process.platform} ${process.arch}`,
    commit: gitCommit(), harnessPipeline: process.env.HARNESS_PIPELINE || 'v1', contractCache: process.env.V2_CONTRACT_CACHE || 'on', flags: harnessFlags(),
    datasets: {}, groups: {} };
  try {
    for (const name of names) {
      const group = config.groups[name];
      if (!group) { out.groups[name] = { status: 'unknown_group' }; continue; }
      const handler = live ? (group.modes.includes('live') ? liveGroup : null) : args.replay ? (group.modes.includes('live') ? replayGroup : null) : RUNNERS[group.runner];
      const data = group.dataset ? dataset(group.dataset) : null;
      if (data && !out.datasets[data.name]) out.datasets[data.name] = { source: data.source, cases: data.cases.length,
        oracleRun: data.oracle ? { file: data.oracleFile, runId: data.oracle.runId, recordedAt: data.oracle.recordedAt, passedCases: Object.keys(data.oracle.cases).length } : null };
      const needsOracle = !live && !args.replay && ['oracle', 'overflow', 'fault'].includes(group.runner);
      const needsSql = live || Boolean(args.replay) || needsOracle;
      const reach = handler && needsSql && !(needsOracle && !data.oracle) ? await sourceReachable(env, data) : { ok: true };
      if (!handler || (needsOracle && !data.oracle) || !reach.ok) {
        out.groups[name] = { title: group.title, status: 'skipped', ...(data ? { dataset: data.name } : {}),
          reason: !handler ? (live ? 'no live mode for this group' : args.replay ? 'no recorded live mode for this group' : `needs ${group.modes.join('/')} (not free)`)
            : needsOracle && !data.oracle ? `oracle run not found: ${data.oracleFile}` : reach.reason };
        log(`${name} ${group.title}: skipped (${out.groups[name].reason})`);
        continue;
      }
      log(`${name} ${group.title}...`);
      const started = Date.now();
      try { out.groups[name] = { title: group.title, status: 'ran', ...(await handler(env, ctx, name, group)), durationMs: Date.now() - started }; }
      catch (error) { out.groups[name] = { title: group.title, status: 'error', error: error.message, stack: String(error.stack || '').split('\n').slice(0, 5).join(' | ') }; }
      log(`${name} done in ${Math.round((Date.now() - started) / 1000)}s: ${headline(out.groups[name])}`);
    }
  } finally {
    out.finishedAt = new Date().toISOString();
    if (messageCheck) out.messageCheck = messageCheck.stop();
    env.registry.restore();
    await env.evaluation.cleanup(env.storage, runId).catch(error => log('cleanup failed:', error.message));
    await env.storage.close();
  }
  // --out-dir: where the result goes (the prompt lab keeps its runs apart from output/bench).
  const dir = args['out-dir'] ? path.resolve(root, String(args['out-dir'])) : path.join(root, 'output', 'bench');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${out.startedAt.slice(0, 10)}-${label}.json`);
  fs.writeFileSync(file, JSON.stringify(out, null, 2));
  fs.writeFileSync(file.replace(/\.json$/, '.html'), require('./report').render(out));
  log(`\nWritten ${path.relative(root, file)} and .html`);
}

// --check-messages: every message list the harness sends to a model is converted to the
// gateway format and back (src/backend/llm/messages.js) and compared (Phase 2 acceptance).
function checkMessages() {
  const pii = require(path.join(root, 'src/backend/assistant/pii_pseudonymizer'));
  const conversion = require(path.join(root, 'src/backend/llm/messages'));
  const original = pii.run;
  const result = { calls: 0, messages: 0, roles: {}, fields: {}, failures: [] };
  pii.run = function run(provider, messages, ...rest) {
    result.calls++;
    for (const message of messages || []) {
      result.messages++;
      result.roles[message.role] = (result.roles[message.role] || 0) + 1;
      for (const key of Object.keys(message)) result.fields[key] = (result.fields[key] || 0) + 1;
    }
    const failed = conversion.roundTripFailures(messages);
    if (failed.length && result.failures.length < 5) result.failures.push(...failed.slice(0, 5 - result.failures.length).map(item => ({ index: item.index, error: item.error || null,
      old: JSON.stringify(item.old).slice(0, 400), back: item.back ? JSON.stringify(item.back).slice(0, 400) : null })));
    result.failed = (result.failed || 0) + failed.length;
    return original.call(this, provider, messages, ...rest);
  };
  return { stop() { pii.run = original; log(`Message check: ${result.messages} messages in ${result.calls} model calls, ${result.failed || 0} not converted back unchanged`); return result; } };
}

function headline(result) {
  if (result.status !== 'ran') return result.status + (result.error ? `: ${result.error}` : '');
  if (result.suites) return result.suites.map(item => `${item.name} ${item.pass}/${item.tests}`).join(', ');
  if (result.accuracy !== undefined) return `${result.passed}/${result.cases} pass${result.dataChanged?.length ? ` (${result.dataChanged.length} data changed, ${result.harnessFailures.length} harness)` : ''}, latency p50 ${result.summary?.latencyMs.p50}ms, harness p50 ${result.summary?.harnessMs.p50}ms`;
  // F9 keeps asking until the provider is back: it reports when the first answer succeeded.
  if (result.scenarios) return result.scenarios.map(item => `${item.scenario}:${item.firstAttempt.passed ? 'ok'
    : item.recovered && item.attempts.length > 1 ? `ok@${Math.round(item.attempts.find(attempt => attempt.passed).atMs / 1000)}s` : 'fail'}`).join(' ');
  if (result.levels) return result.levels.map(item => `c${item.concurrency} p95 ${item.latencyMs.p95}ms`).join(', ');
  if (result.runs) return result.runs.map(item => `${item.contextWindow}:${item.passed ? 'ok' : item.error || item.status}`).join(' ');
  if (result.summary) return `latency p50 ${result.summary.latencyMs.p50}ms, ttft p50 ${result.summary.ttftMs.p50}ms, harness p50 ${result.summary.harnessMs.p50}ms`;
  if (result.cancellations) return result.cancellations.map(item => `cancel@${item.cancelAtMs}: ${item.cancelLatencyMs}ms`).join(', ');
  return 'ok';
}

function gitCommit() {
  try { return require('node:child_process').execSync('git rev-parse --short HEAD', { cwd: root }).toString().trim(); } catch { return null; }
}

async function logsCommand() {
  process.chdir(root);
  const storage = require(path.join(root, 'src/backend/storage'));
  storage.loadEnvironment();
  await storage.bootstrapStorage();
  try {
    const profile = await buildLogProfile(storage);
    const file = latency.saveProfile(profile);
    log(JSON.stringify({ file: path.relative(root, file), turns: profile.turns, latencySummary: profile.latencySummary,
      tokenEstimate: { cloud: profile.tokenEstimate.cloud, local: profile.tokenEstimate.local } }, null, 2));
  } finally { await storage.close(); }
}

(async () => {
  if (command === 'logs') return logsCommand();
  if (command === 'report') {
    const file = path.resolve(argv[1]);
    const out = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file.replace(/\.json$/, '.html'), require('./report').render(out));
    return log(`Written ${file.replace(/\.json$/, '.html')}`);
  }
  return runGroups();
})().catch(error => { console.error('BENCH_FAILED', error.code || '', error.message, '\n' + String(error.stack || '').split('\n').slice(1, 8).join('\n')); process.exitCode = 1; });
