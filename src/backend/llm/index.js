'use strict';

// The one door for model calls (ADR 0001). createLlmClient(runCtx) refuses to build a client
// without a run context: the cancel signal, the deadline and the request id travel with every
// call. Each call goes through the fixed middleware chain (./middleware) to the protocol
// adapter (./adapters).
//
// assistant/adapters dispatchToProvider (the door the harness and its tests use) goes through
// legacyDispatch() below, and the former direct callers through dispatch() with their purpose.

const { compose } = require('./middleware');
const { load } = require('./config');
const conversion = require('./messages');
const { PURPOSES, purposeOfStage } = require('./purposes');
const timeouts = require('./reliability/timeouts');
const { createCalibrator } = require('./tokens');

const calibrators = new Map();     // one per calibration mode, shared by the process (bounded)

const fail = (code, detail) => Object.assign(new Error(`${code}${detail ? `: ${detail}` : ''}`), { code });

function checkContext(runCtx) {
  if (!runCtx || typeof runCtx !== 'object') throw fail('LLM_CONTEXT_REQUIRED', 'run context missing');
  if (!runCtx.requestId) throw fail('LLM_CONTEXT_REQUIRED', 'requestId');
  if (typeof runCtx.signal?.aborted !== 'boolean') throw fail('LLM_CONTEXT_REQUIRED', 'signal');
  if (typeof runCtx.deadline !== 'number' || Number.isNaN(runCtx.deadline)) throw fail('LLM_CONTEXT_REQUIRED', 'deadline');
}

// Local in the sense dispatch.js uses for its time limit (agent/harness/provider_classifier.js).
const isLocal = provider => require('../agent/harness/provider_classifier').isLocalProvider(provider);

function usageOf(raw) {
  const usage = raw?.usage;
  if (!usage) return { input: 0, output: 0, reasoning: 0, cachedInput: 0, reported: false };
  return { input: Number(usage.inputTokens) || 0, output: Number(usage.outputTokens) || 0, reasoning: Number(usage.reasoningTokens) || 0,
    cachedInput: Number(usage.cachedInputTokens) || 0, reported: true };
}

// The adapter's answer as a gateway response; raw is the adapter's own object, unchanged.
function toResponse(raw, { provider, startedAt, firstTextAt, queueMs = null }) {
  const { usage, ...rest } = raw || {};
  const message = conversion.fromLegacy({ role: 'assistant', ...rest });
  const toolCalls = message.parts.filter(part => part.type === 'tool_call').map(part => ({ id: part.id, name: part.name, args: part.args }));
  const finish = String(raw?.finishReason || raw?.finish_reason || '').toLowerCase();
  const finishReason = toolCalls.length ? 'tool_calls' : /length|max_tokens/.test(finish) ? 'length' : /safety|filter/.test(finish) ? 'content_filter' : 'stop';
  return {
    parts: message.parts,
    text: message.parts.filter(part => part.type === 'text').map(part => part.text).join(''),
    toolCalls,
    finishReason,
    usage: usageOf(raw),
    timings: { ttftMs: firstTextAt ? firstTextAt - startedAt : null, totalMs: Date.now() - startedAt, queueMs },
    model: { providerId: provider.id || null, model: provider.model || null },
    raw
  };
}

// The input estimate a budget decision should use (TOKEN_CALIBRATION=on: corrected by what
// this provider and model reported on earlier calls; otherwise the raw estimate).
function calibratedEstimate(provider, estimated) {
  const calibrator = calibrators.get(load().tokenCalibration);
  return calibrator ? calibrator.adjusted(require('./tokens').keyOf(provider), estimated) : estimated;
}

function createLlmClient(runCtx, { replace } = {}) {
  checkContext(runCtx);
  const config = load();
  if (!calibrators.has(config.tokenCalibration)) calibrators.set(config.tokenCalibration, createCalibrator({ mode: config.tokenCalibration }));
  const calibrator = calibrators.get(config.tokenCalibration);
  const terminal = req => require('./adapters').call(req.provider, req.messages, req.tools, req.signal, req.options);
  const chain = compose(terminal, replace);

  async function call(request, listeners = {}) {
    const { provider, tools = [], options = {}, timing = 'gateway' } = request || {};
    if (!provider) throw fail('LLM_REQUEST_INVALID', 'provider');
    const purpose = request.purpose || purposeOfStage(options.stage) || (request.legacy ? 'legacy' : null);
    if (purpose !== 'legacy' && !PURPOSES[purpose]) throw fail('LLM_PURPOSE_UNKNOWN', String(purpose));
    if (runCtx.signal.aborted) throw Object.assign(new Error('Request aborted'), { name: 'AbortError', class: 'cancelled' });
    // Messages in the gateway format are turned back into today's format for the adapters.
    const messages = (request.messages || []).map(message => (Array.isArray(message?.parts) ? conversion.toLegacy(message) : message));
    const state = { responseStarted: false, firstTextAt: null };
    const startedAt = Date.now();
    const watched = { ...options };
    for (const [name, event] of [['onAnswer', 'text_delta'], ['onReasoning', 'reasoning_delta']]) {
      const original = options[name], listener = listeners[event];
      if (typeof original !== 'function' && typeof listener !== 'function') continue;
      watched[name] = (delta, ...rest) => {
        if (name === 'onAnswer' && String(delta || '')) { state.responseStarted = true; state.firstTextAt ||= Date.now(); }
        listener?.(delta);
        return original?.(delta, ...rest);
      };
    }
    // ROUTER_MODE=shadow: record the model the router would pick; the call is not rerouted.
    if (config.routerMode === 'shadow' && runCtx.span?.record) {
      try { runCtx.span.record(require('./router/router').shadow({ purpose, locked: Boolean(request.route?.locked), needs: request.route?.needs }, provider)); }
      catch (error) { runCtx.span.record({ type: 'route.shadow', purpose, error: String(error.message).slice(0, 200) }); }
    }
    const limits = timeouts.plan({ local: isLocal(provider), config, remainingMs: runCtx.deadline - Date.now(), owner: timing });
    const raw = await chain({ ctx: runCtx, provider, messages, tools, signal: request.signal || runCtx.signal, options: watched,
      purpose, config, calibrator, limits, state });
    return { raw, response: toResponse(raw, { provider, startedAt, firstTextAt: state.firstTextAt, queueMs: Number.isFinite(state.queueMs) ? state.queueMs : null }) };
  }

  return {
    runCtx,
    // The adapter's own answer object and the gateway response (legacyDispatch returns the first).
    call: request => call(request),
    async generate(request) { return (await call(request)).response; },
    // Events (llm/types.js LlmEvent) as the call produces them; an adapter that does not stream
    // gives its whole text as one delta at the end.
    async *stream(request) {
      const queue = [];
      let wake = null, finished = false, failure = null, result = null, sawText = false;
      const push = event => { queue.push(event); wake?.(); };
      call(request, { text_delta: text => { sawText = true; push({ type: 'text_delta', text }); }, reasoning_delta: text => push({ type: 'reasoning_delta', text }) })
        .then(value => { result = value; }, error => { failure = error; })
        .finally(() => { finished = true; wake?.(); });
      yield { type: 'start', model: request?.provider?.model || null };
      while (true) {
        while (queue.length) yield queue.shift();
        if (finished) break;
        await new Promise(resolve => { wake = resolve; });
        wake = null;
      }
      if (failure) { yield { type: 'error', error: failure }; throw failure; }
      const { response } = result;
      if (!sawText && response.text) yield { type: 'text_delta', text: response.text };
      for (const toolCall of response.toolCalls) yield { type: 'tool_call_end', id: toolCall.id, args: toolCall.args, name: toolCall.name };
      yield { type: 'usage', usage: response.usage };
      yield { type: 'finish', finishReason: response.finishReason };
      return response;
    }
  };
}

let legacyCount = 0;
// dispatchToProvider: same arguments, same answer object as before the gateway. The run context
// is built from the request's governance scope; the caller keeps its own timing.
async function legacyDispatch(provider, messages, tools, signal, options = {}) {
  // dispatch() below names the purpose in options.llmPurpose; it is not passed on to the adapter.
  const { llmPurpose, ...rest } = options || {};
  return gatewayDispatch(PURPOSES[llmPurpose] ? llmPurpose : null, provider, messages, tools, signal, rest);
}

function gatewayDispatch(purpose, provider, messages, tools, signal, options = {}) {
  const scope = require('../governance/context').current();
  const executionBudget = options.executionBudget || scope?.executionBudget;
  const remaining = executionBudget?.remainingMs?.();
  const runCtx = {
    requestId: scope?.requestId || `legacy-${++legacyCount}`,
    signal: signal || new AbortController().signal,
    deadline: Number.isFinite(remaining) ? Date.now() + remaining : Infinity,
    span: { record: entry => require('./spans').record(entry) }
  };
  // The gateway's timings ride on the answer object without being one of its fields (not
  // enumerable): JSON, spreads and equality checks of the answer see what they saw before.
  return createLlmClient(runCtx).call({ provider, messages, tools, options, legacy: true, timing: 'caller', ...(purpose ? { purpose } : {}) })
    .then(({ raw, response }) => {
      if (raw && typeof raw === 'object' && !Object.prototype.hasOwnProperty.call(raw, 'gatewayTimings')) Object.defineProperty(raw, 'gatewayTimings', { value: response.timings, enumerable: false });
      return raw;
    });
}

// The door for the callers that used to call dispatchToProvider themselves (checklist 4.10,
// 4.11): same arguments and answer object, plus the purpose of the call (llm/purposes.js). It
// goes through dispatchToProvider (so tests that replace it see these calls too), which sends it
// to legacyDispatch, which runs the gateway under this purpose. options.purpose stays what it
// was (the budget's accounting label); the gateway purpose is the first argument.
async function dispatch(purpose, provider, messages, tools = [], signal, options = {}) {
  if (!PURPOSES[purpose]) throw fail('LLM_PURPOSE_UNKNOWN', String(purpose));
  return require('../assistant/adapters').dispatchToProvider(provider, messages, tools, signal, { ...options, llmPurpose: purpose });
}

module.exports = { createLlmClient, legacyDispatch, dispatch, toResponse, checkContext, calibratedEstimate };
