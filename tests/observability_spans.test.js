'use strict';

// Phase 6.6–6.8: spans read from request traces (old and new), pipeline metrics per model /
// tool / purpose, and the optional OTLP export (off: never loaded; on: OTLP/HTTP JSON).
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { fromTrace } = require('../src/backend/observability/spans');
const metrics = require('../src/backend/training/pipeline_metrics');

// An audit diagnostics object as older records hold it: no timings, no Phase 6 steps.
const oldTrace = { harness: 'provider_guarded', pipeline: 'v2', completionStatus: 'SUCCESS', steps: [
  { type: 'V2_CONTRACT' }, { type: 'MODEL_USAGE', stage: 'v2_contract', providerId: 'gem', model: 'flash', durationMs: 1800, inputTokens: 8000, outputTokens: 120, inputTokensEstimated: 8400 },
  { type: 'V2_COMPILED', operation: 'aggregate' }, { type: 'MODEL_USAGE', stage: 'narration', providerId: 'gem', model: 'flash', durationMs: 900, inputTokens: 1200, outputTokens: 80, inputTokensEstimated: 1000 }] };

// A new in-memory trace: retries, a give-up, the fallback chain, structured output, tool calls.
const newTrace = { harness: 'provider_guarded', pipeline: 'v2', completionStatus: 'SUCCESS', durationMs: 5200, startTime: 1_700_000_000_000, steps: [
  { type: 'ROUTE_CHAIN', mode: 'model_group', group: 'g', chain: ['a', 'b'] },
  { type: 'PROVIDER_RETRY', stage: 'v2_contract', providerId: 'a', errorClass: 'overloaded', attempt: 1, waitMs: 500 },
  { type: 'PROVIDER_GAVE_UP', stage: 'v2_contract', providerId: 'a', errorClass: 'overloaded', reason: 'attempts', switchModel: true },
  { type: 'STRUCTURED_OUTPUT', stage: 'v2_contract', providerId: 'b', mode: 'native' },
  { type: 'MODEL_USAGE', stage: 'v2_contract', providerId: 'b', model: 'm-b', durationMs: 2000, ttftMs: 400, queueMs: 12, inputTokens: 5000, outputTokens: 160, inputTokensEstimated: 5200, tier: 'T1', profileFingerprint: 'abc' },
  { type: 'V2_SQL_FAILED', code: 'X' }],
  toolCalls: [{ toolName: 'execute_sql_query', success: true, durationMs: 300, result: { rows: [{ a: 1 }, { a: 2 }] }, args: { sql: 'SELECT secret' } },
    { toolName: 'search_schema', success: true, durationMs: 40, result: { tables: ['T'] } }] };

test('spans: old traces map without new fields; new traces give gen_ai.generate, route.decision, tool and SQL spans without text', () => {
  const old = fromTrace(oldTrace);
  assert.equal(old[0].name, 'chat.request');
  assert.deepEqual(old[0].attributes, { route: 'v2', strategy: 'contract', status: 'SUCCESS' });
  const generate = old.filter(span => span.name === 'gen_ai.generate');
  assert.equal(generate.length, 2);
  assert.deepEqual(generate[0].attributes, { 'gen_ai.request.model': 'flash', 'harness.provider_id': 'gem', 'gen_ai.usage.input_tokens': 8000, 'gen_ai.usage.output_tokens': 120,
    'harness.purpose': 'v2_contract', totalMs: 1800, estimatedInput: 8400 });
  assert.deepEqual(old.filter(span => span.name === 'harness.step').map(span => span.attributes['step.name']), ['V2_CONTRACT', 'V2_COMPILED']);

  const spans = fromTrace(newTrace, { requestId: 'r1', providers: new Map([['b', { apiFormat: 'openai' }]]) });
  assert.equal(spans[0].attributes['request.id'], 'r1');
  assert.equal(spans[0].durationMs, 5200);
  assert.deepEqual(spans.find(span => span.name === 'route.decision').attributes, { mode: 'model_group', chain: 'a > b', group: 'g' });
  const [failed, ok] = spans.filter(span => span.name === 'gen_ai.generate');
  assert.deepEqual([failed.status, failed.attributes.errorClass, failed.attributes['harness.give_up_reason']], ['error', 'overloaded', 'attempts']);
  assert.deepEqual([ok.attributes['gen_ai.system'], ok.attributes['harness.output_mode'], ok.attributes.ttftMs, ok.attributes.queueMs, ok.attributes['harness.tier'], ok.attributes['harness.profile_fingerprint']],
    ['openai', 'native', 400, 12, 'T1', 'abc']);
  assert.equal(spans.find(span => span.attributes['step.name'] === 'V2_SQL_FAILED').status, 'error');
  assert.deepEqual(spans.find(span => span.name === 'sql.execute').attributes, { durationMs: 300, rows: 2, policyDecision: 'allowed' });
  assert.equal(spans.find(span => span.name === 'tool.execute').attributes['tool.name'], 'search_schema');
  assert.doesNotMatch(JSON.stringify(spans), /SELECT secret/, 'no SQL text in spans');
  assert.ok(spans.every(span => span.parentId === null || span.parentId === 'root'));
});

test('pipeline metrics: per model, tool and purpose; harness cost; token estimate error; contract cache; old records still compute', () => {
  const at = minute => new Date(Date.UTC(2026, 11, 20, 8, minute)).toISOString();
  const record = (id, minute, diagnostics, extra = {}) => ({ id, timestamp: at(minute), status: 'SUCCESS', latencyMs: 6000,
    requestPayload: { sessionId: `s-${id}`, diagnostics, tokenUsage: { inputTokens: 1 }, ...extra } });
  const records = [
    record('old', 1, oldTrace),
    record('new', 2, { ...newTrace, steps: [...newTrace.steps, { type: 'V2_CONTRACT_CACHE', hit: true }] },
      { toolCalls: [{ name: 'execute_sql_query', success: true, durationMs: 300 }, { name: 'mcp_lookup', success: false, durationMs: 700, error: 'timeout' }],
        providerFallbacks: [{ fromProviderId: 'a', toProviderId: 'b' }] })
  ];
  const result = metrics.computeMetrics(records);
  const byId = Object.fromEntries(result.models.map(item => [item.providerId, item]));
  assert.deepEqual([byId.gem.calls, byId.gem.latencyMs.p50, byId.gem.ttftMs.measured, byId.gem.outputTokensPerSecond], [2, 900, 0, null], 'old records: no TTFT, no speed');
  assert.deepEqual([byId.a.calls, byId.a.failedCalls, byId.a.errors, byId.a.retries, byId.a.switchesAway], [0, 1, { overloaded: 1 }, 1, 1]);
  assert.deepEqual([byId.b.calls, byId.b.ttftMs.p50, byId.b.outputTokensPerSecond], [1, 400, 100]);
  assert.deepEqual(result.tools.map(item => [item.name, item.calls, item.successRate, item.timeouts]), [['execute_sql_query', 1, 1, 0], ['mcp_lookup', 1, 0, 1]]);
  const contract = result.purposes.find(item => item.purpose === 'v2_contract');
  assert.deepEqual([contract.calls, contract.outputModes], [2, { native: 1 }]);
  // 6000 − 2700 (model) = 3300 for the old record; 6000 − 2000 − 300 (SQL) − 700 (external) = 3000.
  assert.deepEqual([result.harnessCostMs.count, result.harnessCostMs.mean, result.harnessCostMs.overlapping], [2, 3150, 0]);
  assert.equal(result.tokenEstimate.calls, 3);
  assert.equal(result.tokenEstimate.medianError, 0.04, '(8400−8000)/8000=0.05, (1000−1200)/1200=−0.167, (5200−5000)/5000=0.04');
  assert.deepEqual(result.contractCache, { requests: 2, hits: 1, hitRate: 0.5 });
  const html = require('../scripts/report_pipeline_metrics').render(result, { days: 14 });
  assert.match(html, /Thời gian riêng của harness/);
  assert.match(html, /Theo mô hình/);
});

test('OTLP export: off loads nothing; on posts OTLP/HTTP JSON spans with ids and attributes', async t => {
  const otlp = require.resolve('../src/backend/observability/exporters/otlp');
  delete require.cache[otlp];
  const outer = process.env.OTEL_EXPORTER;
  delete process.env.OTEL_EXPORTER;
  t.after(() => { if (outer === undefined) delete process.env.OTEL_EXPORTER; else process.env.OTEL_EXPORTER = outer; });
  const Harness = require('../src/backend/agent/harness/guarded_agent_harness');
  const Manager = require('../src/backend/agent/tools/tool_manager');
  await new Harness({ toolManager: new Manager(), dispatch: async () => ({ content: 'Xin chào.' }) })
    .run({ userMessage: 'chào', messages: [{ role: 'user', content: 'chào' }], provider: { id: 'fixture', supportsToolCalling: true }, enabledToolNames: [], context: {} });
  assert.equal(require.cache[otlp], undefined, 'off: the exporter is not loaded');
  assert.ok(!Object.keys(require.cache).some(file => file.includes(`${path.sep}@opentelemetry${path.sep}`)), 'no OpenTelemetry package is loaded');

  const received = [];
  const server = http.createServer((req, res) => { let body = ''; req.on('data', chunk => { body += chunk; }); req.on('end', () => { received.push({ url: req.url, headers: req.headers, body: JSON.parse(body) }); res.end('{}'); }); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const exporter = require('../src/backend/observability/exporters/otlp');
  const env = { OTEL_EXPORTER: 'otlp', OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${server.address().port}/`, OTEL_EXPORTER_OTLP_HEADERS: 'x-team=ai' };
  assert.equal(exporter.exportTrace(newTrace, { env: {} }), null, 'no endpoint: nothing is sent');
  assert.equal(await exporter.exportTrace(newTrace, { requestId: 'r1', env }), 200);
  const [{ url, headers, body }] = received;
  assert.equal(url, '/v1/traces');
  assert.equal(headers['x-team'], 'ai');
  const spans = body.resourceSpans[0].scopeSpans[0].spans;
  assert.equal(spans[0].name, 'chat.request');
  assert.match(spans[0].traceId, /^[0-9a-f]{32}$/);
  assert.ok(spans.slice(1).every(span => span.parentSpanId === spans[0].spanId && span.traceId === spans[0].traceId));
  const generate = spans.find(span => span.name === 'gen_ai.generate' && span.status.code === 1);
  assert.equal(generate.kind, 3);
  assert.deepEqual(generate.attributes.find(item => item.key === 'gen_ai.usage.input_tokens').value, { intValue: '5000' });
  assert.equal(spans[0].endTimeUnixNano, String(BigInt(newTrace.startTime + 5200) * 1000000n));
  assert.doesNotMatch(JSON.stringify(body), /SELECT secret/);
  // A collector that is down never fails the caller.
  assert.equal(await exporter.exportTrace(newTrace, { env: { ...env, OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:9' } }), null);
});
