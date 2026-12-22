'use strict';

// Time limits of one model call (04 §C.5): whole call, first streamed text (TTFT) and silence
// inside a stream. Every limit is cut to what is left of the request, so the request deadline
// always wins. A timer that fires aborts the adapter's signal and also rejects the wait, so an
// adapter that ignores its signal still cannot hold the request.
//
// Defaults equal today's behaviour: the whole-call limit is the one dispatch.js already
// applies (30 s remote, 180 s local), and TTFT/silence are off until AI_TTFT_TIMEOUT_MS /
// AI_STREAM_IDLE_TIMEOUT_MS are set. A call made through the legacy dispatchToProvider keeps its
// caller's timing (timeouts: 'caller'): only TTFT/silence apply there, when set.

function plan({ local = false, config, remainingMs = Infinity, owner = 'gateway' }) {
  const cut = value => (value === null || value === undefined ? null : Math.max(1, Math.min(value, remainingMs)));
  const totalMs = owner === 'caller' ? null : cut(local ? config.localTimeoutMs : config.remoteTimeoutMs);
  return { totalMs, ttftMs: cut(config.ttftTimeoutMs), idleMs: cut(config.streamIdleTimeoutMs) };
}

const timeoutError = (code, ms) => Object.assign(new Error(`Model call timed out (${code === 'LLM_TTFT_TIMEOUT' ? 'no first text' : code === 'LLM_IDLE_TIMEOUT' ? 'stream went silent' : 'whole call'} after ${ms} ms)`), { code, class: 'timeout' });

// Runs call(signal, hooks) under the plan. hooks.activity() is called on every streamed piece:
// the first one ends the TTFT wait, each one restarts the silence wait.
async function guard(call, { signal, limits }) {
  if (signal?.aborted) throw Object.assign(new Error('Request aborted'), { name: 'AbortError' });
  const controller = new AbortController();
  const timers = {};
  let fail, firstSeen = false;
  const stopped = new Promise((_, reject) => { fail = reject; });
  stopped.catch(() => {});
  const expire = (code, ms) => () => { const error = timeoutError(code, ms); controller.abort(error); fail(error); };
  const onAbort = () => { controller.abort(signal.reason); fail(Object.assign(new Error('Request aborted'), { name: 'AbortError' })); };
  signal?.addEventListener('abort', onAbort, { once: true });
  if (limits.totalMs) timers.total = setTimeout(expire('LLM_CALL_TIMEOUT', limits.totalMs), limits.totalMs);
  const streaming = limits.streaming !== false;
  if (streaming && limits.ttftMs) timers.ttft = setTimeout(expire('LLM_TTFT_TIMEOUT', limits.ttftMs), limits.ttftMs);
  const hooks = {
    activity() {
      if (!firstSeen) { firstSeen = true; clearTimeout(timers.ttft); }
      if (streaming && limits.idleMs) { clearTimeout(timers.idle); timers.idle = setTimeout(expire('LLM_IDLE_TIMEOUT', limits.idleMs), limits.idleMs); }
    }
  };
  try {
    return await Promise.race([call(controller.signal, hooks), stopped]);
  } finally {
    for (const timer of Object.values(timers)) clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

// Middleware form: wraps the streaming callbacks so each piece counts as activity. TTFT and
// silence only apply to a call that streams (it was given onAnswer or onReasoning).
function middleware(req, next) {
  const limits = req.limits || {};
  if (!limits.totalMs && !limits.ttftMs && !limits.idleMs) return next(req);
  const streams = (typeof req.options?.onAnswer === 'function' || typeof req.options?.onReasoning === 'function') && req.provider?.supportsStreaming !== false;
  return guard((signal, hooks) => {
    const wrap = callback => (typeof callback === 'function' ? (...args) => { hooks.activity(); return callback(...args); } : callback);
    const options = { ...req.options };
    for (const name of ['onAnswer', 'onReasoning', 'onToolCall']) if (typeof options[name] === 'function') options[name] = wrap(options[name]);
    return next({ ...req, signal, options });
  }, { signal: req.signal, limits: { ...limits, streaming: streams } });
}

module.exports = { plan, guard, middleware, timeoutError };
