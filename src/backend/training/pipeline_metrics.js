'use strict';

// Request-level metrics from the chat audit log: which path answered each
// question (v2 contract pipeline, its fallback to the agent loop, or older
// routes), how often it succeeded, asked back or failed, and what it cost in
// model calls, tokens and time. Pure functions over audit records.

// Audit timestamps are ISO strings or "HH:mm:ss dd/MM/yyyy" (server local time).
function parseTime(value) {
  if (!value) return null;
  const local = String(value).match(/^(\d{1,2}):(\d{2}):(\d{2})\s+(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  const time = local ? new Date(+local[6], +local[5] - 1, +local[4], +local[1], +local[2], +local[3]) : new Date(value);
  return Number.isFinite(time.getTime()) ? time : null;
}

function route(record) {
  const diagnostics = record.requestPayload?.diagnostics || {};
  if (record.status === 'ERROR') return 'error';
  if (diagnostics.pipeline === 'v2') return 'v2';
  if (diagnostics.v2Attempt) return 'v2_fallback';
  if (diagnostics.harness === 'provider_guarded') return 'agent_loop';
  if (diagnostics.harness) return diagnostics.harness;
  return 'legacy';
}

function quantile(values, q) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))] : null;
}

function summary(values) {
  const list = values.filter(Number.isFinite);
  return { count: list.length, mean: list.length ? Math.round(list.reduce((sum, value) => sum + value, 0) / list.length) : null,
    p50: quantile(list, 0.5), p90: quantile(list, 0.9), p95: quantile(list, 0.95) };
}

function countBy(items, key) {
  const counts = new Map();
  for (const item of items) for (const value of [].concat(key(item)).filter(Boolean)) counts.set(value, (counts.get(value) || 0) + 1);
  return [...counts].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || String(a.name).localeCompare(String(b.name)));
}

const share = (part, total) => total ? +(part / total).toFixed(3) : null;
const dayKey = time => `${time.getFullYear()}-${String(time.getMonth() + 1).padStart(2, '0')}-${String(time.getDate()).padStart(2, '0')}`;

// Document (RAG) turns: core.js knowledge mode or a v2 document contract.
function ragRow(payload, diagnostics, usage) {
  const steps = diagnostics.steps || [];
  const v2 = steps.filter(step => step.type === 'V2_DOCUMENTS').at(-1);
  const selection = payload.contextSelection || {};
  // A data question whose agent loop also searched documents is not a document turn.
  const document = selection.mode === 'knowledge' || diagnostics.v2Contract?.kind === 'document' || Boolean(v2);
  if (!document) return null;
  const retrieval = selection.rag || v2?.retrieval || {};
  const mode = retrieval.mode || selection.knowledgeMode || null;
  const claims = steps.filter(step => step.type === 'RAG_CLAIMS_CHECKED').at(-1);
  return { mode, method: retrieval.method || null,
    degraded: Boolean(retrieval.degraded || /degraded/.test(mode || '')),
    empty: (v2 ? v2.found : retrieval.found ?? selection.citationEvidence?.length) === 0,
    notFound: mode === 'not_found',
    citationRepair: usage.some(step => step.stage === 'v2_document_repair') || Number(diagnostics.executionBudget?.repairAttempts) > 0,
    unsupportedClaims: claims ? Number(claims.unsupported) || 0 : (payload.citationValidation?.unsupportedClaims || []).length,
    claimsChecked: Boolean(claims || payload.citationValidation?.unsupportedClaims) };
}

// One normalized row per answered request.
function toRow(record) {
  const payload = record.requestPayload || {};
  const diagnostics = payload.diagnostics || {};
  const usage = (diagnostics.steps || []).filter(step => step.type === 'MODEL_USAGE');
  const failures = diagnostics.responseEvaluation?.failures || [];
  const compiled = (diagnostics.steps || []).filter(step => step.type === 'V2_COMPILED').at(-1);
  return {
    id: record.id, time: parseTime(record.timestamp), route: route(record), status: record.status || 'UNKNOWN',
    endpoint: payload.endpoint || 'unknown', provider: record.providerName || payload.providerName || null,
    sessionId: payload.sessionId || payload.memoryDecision?.sessionId || null,
    latencyMs: Number.isFinite(record.latencyMs) ? record.latencyMs : null,
    modelCalls: Number.isFinite(diagnostics.executionBudget?.modelCalls) ? diagnostics.executionBudget.modelCalls
      : usage.length ? usage.reduce((sum, step) => sum + (Number(step.calls) || 1), 0) : (Number(payload.tokenUsage?.calls) || null),
    inputTokens: Number(payload.tokenUsage?.inputTokens) || null,
    outputTokens: Number(payload.tokenUsage?.outputTokens) || null,
    cachedInputTokens: usage.reduce((sum, step) => sum + (Number(step.cachedInputTokens) || 0), 0),
    reasoningTokens: usage.reduce((sum, step) => sum + (Number(step.reasoningTokens) || 0), 0),
    clarify: failures.includes('V2_CLARIFY'),
    fallbackCode: diagnostics.v2Attempt ? diagnostics.v2Attempt.fallbackCode || 'UNKNOWN' : null,
    contractKind: diagnostics.v2Contract?.kind || null,
    operation: diagnostics.v2Contract?.operation || diagnostics.plan?.operation || diagnostics.plan?.intent || null,
    // A v2 aggregate answered through approved metrics (null: not a v2 aggregate).
    metrics: compiled?.operation === 'aggregate' ? compiled.metrics || [] : null,
    rag: ragRow(payload, diagnostics, usage),
    routing: (diagnostics.steps || []).filter(step => step.type === 'ROUTING_DECISION').at(-1) || null,
    calls: usage.map(step => ({ providerId: step.providerId || null, model: step.model || null, stage: step.stage || 'unknown',
      durationMs: number(step.durationMs), ttftMs: number(step.ttftMs), outputTokens: number(step.outputTokens),
      inputTokens: step.usageAvailable === false ? null : number(step.inputTokens), estimated: number(step.inputTokensEstimated), repair: /_repair$/.test(step.stage || '') || Number(step.repairAttempt) > 0 })),
    retries: (diagnostics.steps || []).filter(step => step.type === 'PROVIDER_RETRY').map(step => ({ providerId: step.providerId || null, errorClass: step.errorClass || classOfStatus(step.status) })),
    gaveUp: (diagnostics.steps || []).filter(step => step.type === 'PROVIDER_GAVE_UP').map(step => ({ providerId: step.providerId || null, errorClass: step.errorClass || 'unknown', reason: step.reason || null, code: step.code || null })),
    switches: (payload.providerFallbacks || []).map(item => item.fromProviderId || null),
    outputModes: (diagnostics.steps || []).filter(step => step.type === 'STRUCTURED_OUTPUT' || step.type === 'TOOL_MODE').map(step => ({ stage: step.stage || 'unknown', mode: `${step.type === 'TOOL_MODE' ? 'tool:' : ''}${step.mode || 'unknown'}` })),
    tools: (payload.toolCalls || []).map(call => ({ name: call.name || call.toolName || 'unknown', success: call.success !== false, durationMs: number(call.durationMs),
      timeout: /timeout|timed out|hết thời gian/i.test(String(call.error?.code || call.error?.message || call.error || '')) })),
    contractCache: { hit: (diagnostics.steps || []).some(step => step.type === 'V2_CONTRACT_CACHE'), asked: usage.some(step => step.stage === 'v2_contract') },
    failures, stages: usage.map(step => ({ stage: step.stage || 'unknown', inputTokens: Number(step.inputTokens) || 0, calls: Number(step.calls) || 1,
      cachedInputTokens: Number(step.cachedInputTokens) || 0, reasoningTokens: Number(step.reasoningTokens) || 0, outputTokens: Number(step.outputTokens) || 0 }))
  };
}

const number = value => (value === null || value === undefined || value === '' || !Number.isFinite(Number(value)) ? null : Number(value));
const classOfStatus = status => (Number(status) === 429 ? 'rate_limit' : Number(status) >= 500 ? 'overloaded' : status ? 'invalid_request' : 'unknown');

// Phase 6.7 (04 §H.7): per model, per tool, per purpose, the harness's own time, the token
// estimate error and the contract cache. Fields a trace does not carry (older audit records,
// calls recorded before the gateway, without its timings) count as missing, never as zero.
function modelMetrics(rows) {
  const calls = rows.flatMap(row => row.calls || []);
  const keys = [...new Set([...calls.map(call => call.providerId), ...rows.flatMap(row => [...(row.retries || []), ...(row.gaveUp || [])].map(item => item.providerId))].filter(Boolean))];
  return keys.map(providerId => {
    const own = calls.filter(call => call.providerId === providerId);
    const failed = rows.flatMap(row => row.gaveUp || []).filter(item => item.providerId === providerId);
    const speeds = own.filter(call => call.outputTokens > 0 && call.durationMs > (call.ttftMs || 0) && call.ttftMs !== null)
      .map(call => call.outputTokens / ((call.durationMs - call.ttftMs) / 1000));
    const errors = Object.fromEntries(countBy(failed, item => item.errorClass).map(item => [item.name, item.count]));
    return { providerId, model: own.find(call => call.model)?.model || null, calls: own.length, failedCalls: failed.length,
      errorRate: share(failed.length, own.length + failed.length), errors,
      latencyMs: { p50: quantile(own.map(call => call.durationMs), 0.5), p95: quantile(own.map(call => call.durationMs), 0.95) },
      ttftMs: { p50: quantile(own.map(call => call.ttftMs), 0.5), measured: own.filter(call => call.ttftMs !== null).length },
      outputTokensPerSecond: speeds.length ? +quantile(speeds, 0.5).toFixed(1) : null,
      retries: rows.flatMap(row => row.retries || []).filter(item => item.providerId === providerId).length,
      switchesAway: rows.flatMap(row => row.switches || []).filter(id => id === providerId).length,
      circuitRejections: failed.filter(item => item.code === 'CIRCUIT_OPEN' || item.reason === 'circuit_open').length };
  }).sort((a, b) => b.calls - a.calls);
}

function toolMetrics(rows) {
  const calls = rows.flatMap(row => row.tools || []);
  return countBy(calls, call => call.name).map(({ name, count }) => {
    const own = calls.filter(call => call.name === name);
    return { name, calls: count, successRate: share(own.filter(call => call.success).length, count),
      p95Ms: quantile(own.map(call => call.durationMs), 0.95), timeouts: own.filter(call => call.timeout).length };
  });
}

function purposeMetrics(rows) {
  const calls = rows.flatMap(row => row.calls || []);
  const modes = rows.flatMap(row => row.outputModes || []);
  return countBy(calls, call => call.stage.replace(/_repair$/, '')).map(({ name, count }) => ({ purpose: name, calls: count,
    repairs: calls.filter(call => call.stage.replace(/_repair$/, '') === name && call.repair).length,
    // Success per purpose: the requests using it that ended SUCCESS.
    successRate: share(rows.filter(row => (row.calls || []).some(call => call.stage.replace(/_repair$/, '') === name) && row.status === 'SUCCESS').length,
      rows.filter(row => (row.calls || []).some(call => call.stage.replace(/_repair$/, '') === name)).length),
    outputModes: Object.fromEntries(countBy(modes.filter(item => item.stage.replace(/_repair$/, '') === name), item => item.mode).map(item => [item.name, item.count])) }));
}

// Harness cost = whole request − model time − SQL time − external tool time (04 §H.7). Only
// requests whose model calls all carry a duration count; parallel SQL can overlap, so a
// negative remainder is left out rather than shown as zero.
const EXTERNAL = /^(mcp_|web_|http_|fetch_)/;
function harnessCost(rows) {
  const values = rows.filter(row => Number.isFinite(row.latencyMs) && (row.calls || []).length && row.calls.every(call => call.durationMs !== null)).map(row => {
    const model = row.calls.reduce((sum, call) => sum + call.durationMs, 0);
    const sql = (row.tools || []).filter(call => call.name === 'execute_sql_query').reduce((sum, call) => sum + (call.durationMs || 0), 0);
    const external = (row.tools || []).filter(call => EXTERNAL.test(call.name)).reduce((sum, call) => sum + (call.durationMs || 0), 0);
    return row.latencyMs - model - sql - external;
  });
  const kept = values.filter(value => value >= 0);
  return { ...summary(kept), overlapping: values.length - kept.length };
}

// (estimate − reported) / reported for calls whose provider reported input tokens.
function tokenEstimateError(rows) {
  const calls = rows.flatMap(row => row.calls || []).filter(call => call.inputTokens > 0 && call.estimated !== null);
  const error = call => (call.estimated - call.inputTokens) / call.inputTokens;
  const byModel = countBy(calls, call => call.model || call.providerId).map(({ name, count }) => {
    const own = calls.filter(call => (call.model || call.providerId) === name).map(error);
    return { model: name, calls: count, medianError: +quantile(own, 0.5).toFixed(3), p90AbsError: +quantile(own.map(Math.abs), 0.9).toFixed(3) };
  });
  const all = calls.map(error);
  return { calls: calls.length, medianError: all.length ? +quantile(all, 0.5).toFixed(3) : null, p90AbsError: all.length ? +quantile(all.map(Math.abs), 0.9).toFixed(3) : null, byModel };
}

function contractCacheMetrics(rows) {
  const asked = rows.filter(row => row.contractCache && (row.contractCache.hit || row.contractCache.asked));
  const hits = asked.filter(row => row.contractCache.hit).length;
  return { requests: asked.length, hits, hitRate: share(hits, asked.length) };
}

function aggregate(rows) {
  const total = rows.length;
  const byStatus = Object.fromEntries(['SUCCESS', 'PARTIAL', 'ERROR'].map(status => [status, rows.filter(row => row.status === status).length]));
  const input = rows.reduce((sum, row) => sum + (row.inputTokens || 0), 0);
  const cached = rows.reduce((sum, row) => sum + row.cachedInputTokens, 0);
  return { total, byStatus, successRate: share(byStatus.SUCCESS, total), clarifyRate: share(rows.filter(row => row.clarify).length, total),
    modelCalls: summary(rows.map(row => row.modelCalls)), latencyMs: summary(rows.map(row => row.latencyMs)),
    inputTokens: summary(rows.map(row => row.inputTokens)), outputTokens: summary(rows.map(row => row.outputTokens)),
    reasoningTokens: summary(rows.map(row => row.reasoningTokens || 0)),
    cache: { inputTokens: input, cachedInputTokens: cached, cachedShare: share(cached, input) } };
}

function ragMetrics(rows) {
  const turns = rows.filter(row => row.rag);
  const checked = turns.filter(row => row.rag.claimsChecked);
  return { ...aggregate(turns),
    partialRate: share(turns.filter(row => row.status === 'PARTIAL').length, turns.length),
    citationRepairRate: share(turns.filter(row => row.rag.citationRepair).length, turns.length),
    emptyRetrievalRate: share(turns.filter(row => row.rag.empty).length, turns.length),
    // Answered "not in the documents" by the evidence check (knowledge/rag/evidence.js), no model call in v2.
    notFoundRate: share(turns.filter(row => row.rag.notFound).length, turns.length),
    degradedRate: share(turns.filter(row => row.rag.degraded).length, turns.length),
    // Share of checked answers with a cited number, date, code or link missing from its passage.
    unsupportedClaimRate: share(checked.filter(row => row.rag.unsupportedClaims > 0).length, checked.length), claimsChecked: checked.length,
    modes: countBy(turns, row => row.rag.mode || '(chưa ghi)'), methods: countBy(turns.filter(row => row.rag.method), row => row.rag.method) };
}

// Routing of v2 questions between documents, data and conversation (ROUTING_DECISION steps).
function routingMetrics(rows) {
  const decided = rows.filter(row => row.routing);
  const label = routing => routing.override === 'gate_to_document' ? 'tín hiệu tài liệu (không qua mô hình)'
    : routing.override === 'chat_to_document' ? 'mô hình chọn trò chuyện, tín hiệu chuyển sang tài liệu'
      : /blocked_notice$/.test(routing.override || '') ? 'tài liệu khớp nhưng chưa được phép gửi cho mô hình'
      : routing.modelKind ? `mô hình chọn ${routing.modelKind}` : 'bộ lọc từ khóa: trò chuyện';
  return { total: decided.length,
    finals: countBy(decided, row => row.routing.final || '(chưa ghi)'),
    paths: countBy(decided, row => label(row.routing)),
    overrides: decided.filter(row => row.routing.override).length,
    overrideRate: share(decided.filter(row => row.routing.override).length, decided.length),
    // The model chose data while the document signal was strong: kept as data, watched for threshold tuning.
    conflicts: decided.filter(row => row.routing.conflict).length,
    // Questions whose best documents may not be sent to the model in use (answered with a notice).
    blocked: decided.filter(row => row.routing.final === 'document_blocked' || row.routing.signal?.blocked).length,
    strongSignalRate: share(decided.filter(row => row.routing.signal?.strength === 'strong').length, decided.length) };
}

// excludeSessions: prefixes of sessions that are not real use (evaluation runs).
function computeMetrics(records = [], { since = null, until = null, excludeSessionPrefixes = ['eval-'] } = {}) {
  const rows = records.map(toRow).filter(row => row.time
    && (!since || row.time >= since) && (!until || row.time < until)
    && !excludeSessionPrefixes.some(prefix => String(row.sessionId || '').startsWith(prefix)))
    .sort((a, b) => a.time - b.time);
  const firstV2 = rows.find(row => row.route === 'v2' || row.route === 'v2_fallback')?.time || null;
  const v2Era = firstV2 ? rows.filter(row => row.time >= firstV2) : [];
  // Data questions handled by v2: answered in v2 versus handed to the agent loop.
  const v2Handled = v2Era.filter(row => ['v2', 'v2_fallback'].includes(row.route));
  const stageRows = rows.flatMap(row => row.stages);
  return {
    window: { from: rows[0]?.time.toISOString() || null, to: rows.at(-1)?.time.toISOString() || null, firstV2: firstV2?.toISOString() || null },
    overall: aggregate(rows),
    v2Era: { ...aggregate(v2Era),
      deterministicShare: share(v2Handled.filter(row => row.route === 'v2').length, v2Handled.length),
      fallbackShare: share(v2Handled.filter(row => row.route === 'v2_fallback').length, v2Handled.length),
      // Share of v2 aggregates computed through approved business metrics.
      metricShare: share(rows.filter(row => row.metrics?.length).length, rows.filter(row => row.metrics).length) },
    rag: ragMetrics(rows),
    routing: routingMetrics(rows),
    // Phase 6.7.
    models: modelMetrics(rows), tools: toolMetrics(rows), purposes: purposeMetrics(rows),
    harnessCostMs: harnessCost(rows), tokenEstimate: tokenEstimateError(rows), contractCache: contractCacheMetrics(rows),
    metrics: countBy(rows.filter(row => row.metrics), row => row.metrics.length ? row.metrics : '(không qua chỉ tiêu)'),
    routes: countBy(rows, row => row.route).map(item => ({ ...item, ...aggregate(rows.filter(row => row.route === item.name)) })),
    fallbackCodes: countBy(rows.filter(row => row.fallbackCode), row => row.fallbackCode),
    contractKinds: countBy(rows.filter(row => row.contractKind), row => row.contractKind),
    operations: countBy(rows.filter(row => row.operation), row => row.operation),
    failures: countBy(rows, row => row.failures).slice(0, 15),
    endpoints: countBy(rows, row => row.endpoint),
    providers: countBy(rows.filter(row => row.provider), row => row.provider),
    stages: countBy(stageRows, stage => stage.stage).map(item => {
      const list = stageRows.filter(stage => stage.stage === item.name);
      const input = list.reduce((sum, stage) => sum + stage.inputTokens, 0);
      return { ...item, inputTokens: summary(list.map(stage => stage.inputTokens)), outputTokens: summary(list.map(stage => stage.outputTokens || 0)),
        reasoningTokens: summary(list.map(stage => stage.reasoningTokens || 0)),
        cachedShare: share(list.reduce((sum, stage) => sum + (stage.cachedInputTokens || 0), 0), input) };
    }),
    daily: [...new Set(rows.map(row => dayKey(row.time)))].map(day => {
      const list = rows.filter(row => dayKey(row.time) === day);
      const handled = list.filter(row => ['v2', 'v2_fallback'].includes(row.route));
      return { day, total: list.length, successRate: share(list.filter(row => row.status === 'SUCCESS').length, list.length),
        v2Share: share(list.filter(row => row.route === 'v2').length, handled.length),
        latencyP50: quantile(list.map(row => row.latencyMs), 0.5), modelCallsP50: quantile(list.map(row => row.modelCalls), 0.5),
        inputTokensMean: summary(list.map(row => row.inputTokens)).mean };
    })
  };
}

module.exports = { computeMetrics, parseTime, route, toRow, quantile, ragMetrics, routingMetrics, modelMetrics, toolMetrics, purposeMetrics, harnessCost, tokenEstimateError, contractCacheMetrics };
