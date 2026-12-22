'use strict';

// Optional export of request spans to an OpenTelemetry collector (04 §H.6, Phase 6.8), over
// OTLP/HTTP with JSON bodies, written with fetch: no @opentelemetry package is needed or loaded.
// Off unless OTEL_EXPORTER=otlp and OTEL_EXPORTER_OTLP_ENDPOINT are set; the harness requires
// this file only then. Spans carry ids, models, purposes, token counts, timings and error
// classes (observability/spans.js), never message text, SQL or rows. A failed export is
// dropped after one log line: it never slows or fails a request.

const { randomBytes } = require('node:crypto');

const enabled = (env = process.env) => env.OTEL_EXPORTER === 'otlp' && Boolean(env.OTEL_EXPORTER_OTLP_ENDPOINT);
const TIMEOUT_MS = 2000;
let warned = false;

function value(raw) {
  if (typeof raw === 'boolean') return { boolValue: raw };
  if (typeof raw === 'number') return Number.isInteger(raw) ? { intValue: String(raw) } : { doubleValue: raw };
  return { stringValue: String(raw) };
}
const attributes = object => Object.entries(object || {}).map(([key, raw]) => ({ key, value: value(raw) }));
const nanos = ms => `${BigInt(Math.round(ms)) * 1000000n}`;

// spans: observability/spans.js fromTrace(); startMs: when the request started.
function toOtlp(spans, { startMs = Date.now(), serviceName = 'ai-project', traceId = randomBytes(16).toString('hex') } = {}) {
  const ids = new Map(spans.map(span => [span.spanId, randomBytes(8).toString('hex')]));
  const rootDuration = spans.find(span => span.parentId === null)?.durationMs ?? 0;
  return { resourceSpans: [{ resource: { attributes: attributes({ 'service.name': serviceName }) },
    scopeSpans: [{ scope: { name: 'ai-project.harness' }, spans: spans.map(span => ({
      traceId, spanId: ids.get(span.spanId), ...(span.parentId ? { parentSpanId: ids.get(span.parentId) } : {}),
      name: span.name, kind: span.name === 'gen_ai.generate' ? 3 : 1,                       // CLIENT for model calls, INTERNAL otherwise
      startTimeUnixNano: nanos(startMs), endTimeUnixNano: nanos(startMs + (span.durationMs ?? (span.parentId ? 0 : rootDuration))),
      attributes: attributes(span.attributes),
      status: { code: span.status === 'error' ? 2 : span.status === 'ok' ? 1 : 0 } })) }] }] };
}

async function send(body, { env = process.env, fetchImpl = fetch } = {}) {
  const endpoint = String(env.OTEL_EXPORTER_OTLP_ENDPOINT).replace(/\/+$/, '');
  const headers = { 'Content-Type': 'application/json' };
  // OTEL_EXPORTER_OTLP_HEADERS: "key=value,key2=value2", as the OpenTelemetry SDKs read it.
  for (const pair of String(env.OTEL_EXPORTER_OTLP_HEADERS || '').split(',').filter(Boolean)) {
    const at = pair.indexOf('=');
    if (at > 0) headers[pair.slice(0, at).trim()] = decodeURIComponent(pair.slice(at + 1).trim());
  }
  const response = await fetchImpl(`${endpoint}/v1/traces`, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw new Error(`OTLP export answered HTTP ${response.status}`);
  return response.status;
}

// Fire and forget: returns the send promise (tests await it); errors are logged once.
function exportTrace(trace, { requestId = null, env = process.env, fetchImpl } = {}) {
  if (!enabled(env) || !trace) return null;
  const spans = require('../spans').fromTrace(trace, { requestId });
  const body = toOtlp(spans, { startMs: Number(trace.startTime) || Date.now(), serviceName: env.OTEL_SERVICE_NAME || 'ai-project' });
  return send(body, { env, fetchImpl }).catch(error => {
    if (!warned) { warned = true; console.warn(`[otlp] span export failed, further failures are silent: ${error.message}`); }
    return null;
  });
}

module.exports = { enabled, toOtlp, exportTrace, send };
