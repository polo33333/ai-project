'use strict';

// The runtime executor (docs/harness-upgrade/04-proposed-architecture.md §C.3). It runs named
// steps in order over a RunState that only changes through apply(patch) (./types.js), and adds
// what today's harness does by hand in each step:
//   - cancel and deadline: checked before every step, and a step that ignores its signal is
//     left behind at once (the wait is raced against the abort);
//   - a time limit per step, always cut to what is left of the request;
//   - step retries for the error classes the step names (llm/errors.js);
//   - a model-call budget per step, enforced on the client the step is given;
//   - progress events (./events.js).
// A step returns continue (next step), done (stop), handoff (jump to a named step) or fail.

const { apply, initialState } = require('./types');
const { createEvents } = require('./events');
const { classOf } = require('../../llm/errors');

const MAX_STEP_RUNS = 50;   // handoffs may loop back; this stops a run that never ends

const abortError = () => Object.assign(new Error('Request aborted'), { name: 'AbortError', class: 'cancelled' });
const fail = (code, detail, extra = {}) => Object.assign(new Error(`${code}${detail ? `: ${detail}` : ''}`), { code, ...extra });
// The run state and step name ride on a thrown error without being enumerable: an error that is
// logged or serialized does not carry the whole state with it. The error's own fields are not
// touched (callers above the runtime read its message, code and status as before).
const tagged = (error, state, stepName) => {
  const target = error instanceof Error ? error : new Error(String(error));
  Object.defineProperty(target, 'state', { value: state, configurable: true, writable: true, enumerable: false });
  if (target.stepName === undefined) Object.defineProperty(target, 'stepName', { value: stepName, configurable: true, writable: true, enumerable: false });
  return target;
};

// Waits for work() but gives up when the request is cancelled or the step's time is over.
function bounded(work, { signal, timeoutMs, stepName }) {
  if (signal?.aborted) return Promise.reject(abortError());
  let timer, onAbort;
  const stop = new Promise((_, reject) => {
    onAbort = () => reject(abortError());
    signal?.addEventListener('abort', onAbort, { once: true });
    if (Number.isFinite(timeoutMs)) timer = setTimeout(() => reject(fail('STEP_TIMEOUT', stepName, { class: 'timeout', stepName })), Math.max(1, timeoutMs));
  });
  return Promise.race([Promise.resolve().then(work), stop]).finally(() => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); });
}

// The run context a step sees: the same, with an llm client that counts its calls and refuses
// those past the step's budget.
function scopedContext(ctx, step, counter) {
  const limit = step.budget?.modelCalls;
  if (!ctx.llm || !Number.isFinite(limit)) return ctx;
  const take = () => {
    if (counter.calls >= limit) throw fail('STEP_BUDGET_EXCEEDED', `${step.name}: ${limit} model calls`, { stepName: step.name });
    counter.calls++;
  };
  const llm = Object.freeze({ ...ctx.llm,
    generate: request => { take(); return ctx.llm.generate(request); },
    stream: request => { take(); return ctx.llm.stream(request); },
    call: ctx.llm.call ? request => { take(); return ctx.llm.call(request); } : undefined });
  return Object.freeze({ ...ctx, llm });
}

async function execute(ctx, steps, { state = initialState(), onEvent } = {}) {
  const events = createEvents(onEvent);
  const byName = new Map(steps.map((step, index) => [step.name, index]));
  if (byName.size !== steps.length) throw fail('STEP_NAME_DUPLICATE');
  events.emit('run_started', { requestId: ctx.requestId, steps: steps.map(step => step.name) });
  let index = 0, runs = 0, current = state, modelCalls = 0;
  const finish = (stopReason, extra = {}) => {
    current = apply(current, { stopReason, ...(stopReason === 'done' || stopReason === 'completed' ? { phase: 'done' } : {}) });
    events.emit('run_completed', { stopReason, ...extra });
    return { state: current, events: events.log };
  };
  while (index < steps.length) {
    const step = steps[index];
    if (++runs > MAX_STEP_RUNS) throw tagged(fail('RUN_STEP_LIMIT', `${MAX_STEP_RUNS} steps`), current, step.name);
    if (ctx.signal?.aborted) { current = apply(current, { stopReason: 'cancelled' }); throw tagged(abortError(), current, step.name); }
    if (step.when && !step.when(ctx, current)) { events.emit('step_skipped', { step: step.name }); index++; continue; }
    const attempts = Math.max(1, step.retry?.maxAttempts || 1);
    const retryOn = new Set(step.retry?.on || []);
    const counter = { calls: 0 };
    const startedAt = Date.now();
    events.emit('step_started', { step: step.name });
    let result;
    for (let attempt = 1; ; attempt++) {
      const remaining = Number.isFinite(ctx.deadline) ? ctx.deadline - Date.now() : Infinity;
      const timeoutMs = Math.min(step.timeoutMs ?? Infinity, remaining);
      try {
        result = await bounded(() => step.run(scopedContext(ctx, step, counter), current), { signal: ctx.signal, timeoutMs, stepName: step.name });
        break;
      } catch (error) {
        const errorClass = classOf(error, { signal: ctx.signal });
        const retry = attempt < attempts && retryOn.has(errorClass) && !ctx.signal?.aborted && !error?.responseStarted;
        if (retry) { events.emit('step_retry', { step: step.name, attempt, errorClass }); continue; }
        current = apply(current, { stopReason: errorClass === 'cancelled' ? 'cancelled' : 'error' });
        events.emit('step_failed', { step: step.name, ms: Date.now() - startedAt, errorClass, code: error?.code ?? null });
        throw tagged(error, current, step.name);
      }
    }
    modelCalls += counter.calls;
    if (!result || typeof result.status !== 'string') throw tagged(fail('STEP_RESULT_INVALID', step.name), current, step.name);
    if (result.patch) current = apply(current, result.patch);
    events.emit('step_completed', { step: step.name, status: result.status, ms: Date.now() - startedAt, modelCalls: counter.calls });
    if (result.status === 'fail') {
      current = apply(current, { stopReason: 'error' });
      throw tagged(result.error || fail('STEP_FAILED', step.name), current, step.name);
    }
    if (result.status === 'done') return finish('done', { at: step.name, modelCalls });
    if (result.status === 'handoff') {
      if (!byName.has(result.next)) throw tagged(fail('STEP_UNKNOWN', result.next), current, step.name);
      index = byName.get(result.next);
      continue;
    }
    index++;
  }
  return finish('completed', { modelCalls });
}

module.exports = { execute, bounded, MAX_STEP_RUNS };
