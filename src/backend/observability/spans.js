'use strict';

// Spans of one request in the shape of 04 §H.6 (OpenTelemetry GenAI conventions), read from the
// request trace that already exists. The trace (trace.steps, trace.toolCalls, the audit's
// diagnostics) stays the one record: nothing is stored twice and every old field stays, so
// report:pipeline reads old and new traces alike. This view is what the OTLP exporter sends and
// what reports group by.
//   chat.request       the root: route, strategy, status, fallback reason, duration
//   harness.step       a pipeline step (V2_*, CONTEXT_*, ...): name, attempt, status
//   gen_ai.generate    one model call (MODEL_USAGE) or one that failed (PROVIDER_GAVE_UP)
//   route.decision     the fallback chain (ROUTE_CHAIN); route.shadow as recorded
//   tool.execute       a tool call; sql.execute for execute_sql_query
// Message text, SQL text and result rows are never copied into a span.

const FAILED = /FAILED|REJECTED|ERROR|TIMEOUT|DENIED|UNAVAILABLE|GAVE_UP/;
const SKIP = new Set(['MODEL_USAGE', 'PROVIDER_GAVE_UP', 'ROUTE_CHAIN', 'route.shadow', 'STRUCTURED_OUTPUT', 'TOOL_MODE']);
const number = value => (Number.isFinite(Number(value)) && value !== null && value !== '' ? Number(value) : null);
const clean = attributes => Object.fromEntries(Object.entries(attributes).filter(([, value]) => value !== null && value !== undefined && value !== ''));

function systemOf(providerId, providers) {
  const provider = providers?.get?.(providerId);
  return provider ? provider.apiFormat || provider.type || null : null;
}

// trace: an in-memory harness trace or an audit record's diagnostics (steps keep fewer fields
// there). toolCalls: trace.toolCalls or the audit's toolCalls summary.
function fromTrace(trace = {}, { requestId = null, toolCalls = trace.toolCalls || [], latencyMs = null, providers = null } = {}) {
  const steps = trace.steps || [];
  const spans = [];
  let next = 0;
  const add = (name, attributes, extra = {}) => { const span = { spanId: `s${++next}`, parentId: 'root', name, attributes: clean(attributes), ...extra }; spans.push(span); return span; };
  const branch = [...steps].reverse().find(step => step.type === 'V2_FALLBACK_BRANCH');
  const root = { spanId: 'root', parentId: null, name: 'chat.request', status: trace.completionStatus === 'SUCCESS' ? 'ok' : trace.completionStatus ? 'error' : 'unset',
    durationMs: number(trace.durationMs) ?? number(latencyMs),
    attributes: clean({ 'request.id': requestId, route: trace.pipeline === 'v2' ? 'v2' : trace.v2Attempt ? 'v2_fallback' : trace.harness || null,
      strategy: trace.pipeline === 'v2' ? 'contract' : trace.harness ? 'agent_loop' : null, status: trace.completionStatus || null,
      fallbackReason: branch?.fallbackReason || trace.v2Attempt?.fallbackReason || null, cancelLatencyMs: number(trace.cancelLatencyMs) }) };
  spans.push(root);
  const lastOf = (type, stage, index) => { for (let at = index - 1; at >= 0; at--) if (steps[at].type === type && steps[at].stage === stage) return steps[at]; return null; };
  steps.forEach((step, index) => {
    if (step.type === 'MODEL_USAGE') {
      const structured = lastOf('STRUCTURED_OUTPUT', step.stage, index);
      const toolMode = lastOf('TOOL_MODE', step.stage, index);
      add('gen_ai.generate', {
        'gen_ai.system': systemOf(step.providerId, providers), 'gen_ai.request.model': step.model || null, 'harness.provider_id': step.providerId || null,
        'gen_ai.usage.input_tokens': number(step.inputTokens), 'gen_ai.usage.output_tokens': number(step.outputTokens),
        'harness.reasoning_tokens': number(step.reasoningTokens), 'harness.cached_tokens': number(step.cachedInputTokens),
        'harness.purpose': step.stage || null, 'harness.output_mode': structured?.mode || (step.structuredOutput ? 'structured' : null),
        'harness.tool_mode': toolMode?.mode || null, 'harness.tier': step.tier || null, 'harness.profile_fingerprint': step.profileFingerprint || null,
        queueMs: number(step.queueMs), ttftMs: number(step.ttftMs), totalMs: number(step.durationMs), estimatedInput: number(step.inputTokensEstimated),
        calls: number(step.calls), repairAttempt: number(step.repairAttempt) }, { status: 'ok', durationMs: number(step.durationMs) });
    } else if (step.type === 'PROVIDER_GAVE_UP') {
      add('gen_ai.generate', { 'harness.provider_id': step.providerId || null, 'harness.purpose': step.stage || null, errorClass: step.errorClass || null,
        'harness.give_up_reason': step.reason || null, 'harness.switch_model': step.switchModel ?? null }, { status: 'error' });
    } else if (step.type === 'ROUTE_CHAIN') {
      add('route.decision', { mode: step.mode || null, chain: (step.chain || []).join(' > ') || null, group: step.group || null,
        excluded: (step.excluded || []).map(item => `${item.id}:${item.rule}`).join(', ') || null });
    } else if (step.type === 'route.shadow') {
      add('route.shadow', { purpose: step.purpose, actual: step.actual, chosen: step.chosen, agree: step.agree, reason: step.reason });
    } else if (!SKIP.has(step.type)) {
      add('harness.step', { 'step.name': step.type, attempt: number(step.attempt ?? step.repairAttempt), stage: step.stage || null,
        code: step.code || null, providerId: step.providerId || null, durationMs: number(step.durationMs) },
      { status: FAILED.test(step.type) || step.success === false ? 'error' : 'ok', durationMs: number(step.durationMs) });
    }
  });
  const retried = new Set(steps.filter(step => step.type === 'TOOL_RETRIED').map(step => step.toolName));
  for (const call of toolCalls) {
    const name = call.toolName || call.name;
    const status = call.success === false ? 'error' : 'ok';
    const durationMs = number(call.durationMs);
    if (name === 'execute_sql_query') {
      add('sql.execute', { durationMs, rows: number(call.rowCount ?? call.result?.rows?.length), policyDecision: call.success === false ? call.code || 'refused_or_failed' : 'allowed' }, { status, durationMs });
    } else {
      const bytes = call.result === undefined ? null : (() => { try { return JSON.stringify(call.result).length; } catch { return null; } })();
      add('tool.execute', { 'tool.name': name, effect: call.effect || null, status, durationMs, bytes, retried: retried.has(name) || Boolean(call.retried) }, { status, durationMs });
    }
  }
  return spans;
}

module.exports = { fromTrace };
