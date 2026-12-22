'use strict';

// Phase 3 runtime executor: order, skips, patches, handoff, step time limits, retries by error
// class, the per-step model-call budget, cancellation and progress events.
const test = require('node:test');
const assert = require('node:assert/strict');
const { execute } = require('../src/backend/agent/runtime/executor');
const { step, stepResult } = require('../src/backend/agent/runtime/types');

const ctx = (extra = {}) => ({ requestId: 'r1', signal: new AbortController().signal, deadline: Date.now() + 10000, ...extra });
const ok = (patch) => async () => stepResult('continue', patch ? { patch } : {});

test('steps run in order, skip when told to, and their patches build the state', async () => {
  const order = [];
  const steps = [
    step({ name: 'prepare', run: async () => { order.push('prepare'); return stepResult('continue', { patch: { phase: 'plan' } }); } }),
    step({ name: 'skipped', when: () => false, run: async () => { order.push('skipped'); return stepResult('continue'); } }),
    step({ name: 'plan', run: async (c, state) => { order.push(`plan:${state.phase}`); return stepResult('continue', { patch: { contract: { kind: 'data' }, counters: { modelCalls: 1 } } }); } }),
    step({ name: 'answer', run: async () => { order.push('answer'); return stepResult('continue', { patch: { answer: { draft: 'Có 12 trạm.' } } }); } })
  ];
  const { state, events } = await execute(ctx(), steps);
  assert.deepEqual(order, ['prepare', 'plan:plan', 'answer']);
  assert.deepEqual(state.contract, { kind: 'data' });
  assert.equal(state.answer.draft, 'Có 12 trạm.');
  assert.equal(state.answer.status, null, 'nested fields not in the patch are kept');
  assert.equal(state.phase, 'done');
  assert.equal(state.stopReason, 'completed');
  assert.deepEqual(events.map(event => event.type), ['run_started', 'step_started', 'step_completed', 'step_skipped', 'step_started', 'step_completed', 'step_started', 'step_completed', 'run_completed']);
});

test('a patch with a key the state does not have stops the run', async () => {
  await assert.rejects(execute(ctx(), [step({ name: 'bad', run: ok({ sqlRows: [] }) })]), error => error.code === 'RUN_STATE_KEY_UNKNOWN');
});

test('done stops early, handoff jumps to a named step, fail throws with the state', async () => {
  const seen = [];
  const mark = (name, result) => step({ name, run: async () => { seen.push(name); return result(); } });
  const { state } = await execute(ctx(), [
    mark('contract', () => stepResult('handoff', { next: 'clarify' })),
    mark('render', () => stepResult('continue')),
    mark('clarify', () => stepResult('done', { patch: { answer: { draft: 'Bạn muốn xem kỳ nào?', status: 'clarify' } } })),
    mark('never', () => stepResult('continue'))
  ]);
  assert.deepEqual(seen, ['contract', 'clarify']);
  assert.equal(state.stopReason, 'done');
  await assert.rejects(execute(ctx(), [step({ name: 'x', run: async () => stepResult('handoff', { next: 'missing' }) })]), /STEP_UNKNOWN/);
  await assert.rejects(execute(ctx(), [step({ name: 'x', run: async () => stepResult('fail', { error: Object.assign(new Error('nope'), { code: 'V2_COMPILE' }) }) })]),
    error => error.code === 'V2_COMPILE' && error.stepName === 'x' && error.state.stopReason === 'error');
  await assert.rejects(execute(ctx(), [step({ name: 'loop', run: async () => stepResult('handoff', { next: 'loop' }) })]), /RUN_STEP_LIMIT/);
});

test('a step that takes too long is stopped, and the request deadline cuts the step limit', async () => {
  const hang = () => new Promise(() => {});
  let started = Date.now();
  await assert.rejects(execute(ctx(), [step({ name: 'slow', timeoutMs: 30, run: hang })]), error => error.code === 'STEP_TIMEOUT' && error.class === 'timeout');
  assert.ok(Date.now() - started < 500);
  started = Date.now();
  await assert.rejects(execute(ctx({ deadline: Date.now() + 40 }), [step({ name: 'slow', timeoutMs: 60000, run: hang })]), /STEP_TIMEOUT/);
  assert.ok(Date.now() - started < 500);
});

test('a step is retried only for the error classes it names', async () => {
  let calls = 0;
  const flaky = step({ name: 'call', retry: { maxAttempts: 3, on: ['overloaded'] }, run: async () => {
    if (++calls < 3) throw Object.assign(new Error('HTTP 503'), { status: 503 });
    return stepResult('continue');
  } });
  const { events } = await execute(ctx(), [flaky]);
  assert.equal(calls, 3);
  assert.equal(events.filter(event => event.type === 'step_retry').length, 2);
  calls = 0;
  const auth = step({ name: 'call', retry: { maxAttempts: 3, on: ['overloaded'] }, run: async () => { calls++; throw Object.assign(new Error('HTTP 401'), { status: 401 }); } });
  const failed = [];
  await assert.rejects(execute(ctx(), [auth], { onEvent: event => event.type === 'step_failed' && failed.push(event) }),
    error => error.message === 'HTTP 401' && error.class === undefined && !Object.keys(error).includes('state'), 'the error object is passed on untouched');
  assert.equal(failed[0].errorClass, 'auth');
  assert.equal(calls, 1);
  calls = 0;
  const started = step({ name: 'call', retry: { maxAttempts: 3, on: ['network'] }, run: async () => { calls++; throw Object.assign(new Error('stream ended before completion'), { responseStarted: true }); } });
  await assert.rejects(execute(ctx(), [started]));
  assert.equal(calls, 1, 'text already shown to the user is never asked for again');
});

test('the per-step model-call budget is enforced on the client the step gets', async () => {
  const llm = { generate: async () => ({ text: 'ok' }), stream: async function* () {} };
  const spend = n => async c => { for (let i = 0; i < n; i++) await c.llm.generate({}); return stepResult('continue'); };
  const { events } = await execute(ctx({ llm }), [step({ name: 'plan', budget: { modelCalls: 2 }, run: spend(2) })]);
  assert.equal(events.find(event => event.type === 'step_completed').modelCalls, 2);
  await assert.rejects(execute(ctx({ llm }), [step({ name: 'plan', budget: { modelCalls: 2 }, run: spend(3) })]), /STEP_BUDGET_EXCEEDED/);
});

test('cancel stops the run within milliseconds even when the step ignores its signal', async () => {
  const controller = new AbortController();
  const latencies = [];
  for (let round = 0; round < 5; round++) {
    const local = new AbortController();
    let abortedAt;
    setTimeout(() => { abortedAt = performance.now(); local.abort(); }, 10);
    await assert.rejects(execute(ctx({ signal: local.signal }), [step({ name: 'deaf', run: () => new Promise(() => {}) })]),
      error => error.class === 'cancelled' && error.state.stopReason === 'cancelled');
    latencies.push(performance.now() - abortedAt);
  }
  assert.ok(Math.max(...latencies) < 50, `cancel latency ${latencies.map(ms => ms.toFixed(2)).join(', ')} ms`);
  controller.abort();
  let ran = false;
  await assert.rejects(execute(ctx({ signal: controller.signal }), [step({ name: 'x', run: async () => { ran = true; return stepResult('continue'); } })]), error => error.class === 'cancelled');
  assert.equal(ran, false, 'nothing runs after cancel');
});

test('a progress listener that throws does not break the run', async () => {
  const { state } = await execute(ctx(), [step({ name: 'a', run: ok() })], { onEvent: () => { throw new Error('display broke'); } });
  assert.equal(state.stopReason, 'completed');
});
