'use strict';

// The "contract" strategy of the runtime: the harness steps (agent/harness/steps) run as runtime
// steps, in order; cancel is checked between steps, each step is timed and reported as an
// event, and the run's outcome is kept in a RunState. Since Phase 8 it is the only way a
// request runs.
//
// The request state the steps share (`s`, built by prepare) is held by the run context,
// outside RunState; splitting it is checklist 8.3.

const { createRunContext, step, stepResult } = require('../types');
const { execute } = require('../executor');

function legacySteps(s) {
  const { runContractStage } = require('../../harness/steps/contract_stage');
  const { runDirectList } = require('../../harness/steps/direct_list');
  const { resolveConversationMemory } = require('../../harness/steps/memory_resolution');
  const { runAgentLoop } = require('../../harness/steps/agent_loop');
  const { completeOutputs } = require('../../harness/steps/outputs');
  const { finalizeAnswer } = require('../../harness/steps/finalize');
  const finished = result => stepResult('done', { patch: { outputs: { result }, answer: { draft: String(result?.reply ?? result?.content ?? ''), status: result?.status ?? null } } });
  return [
    step({ name: 'contract', run: async () => {
      const contracted = await runContractStage(s);
      return contracted ? finished(contracted) : stepResult('continue', { patch: { phase: 'execute' } });
    } }),
    step({ name: 'direct_list', run: async () => { await runDirectList(s); return stepResult('continue'); } }),
    step({ name: 'memory_resolution', run: async () => { await resolveConversationMemory(s); return stepResult('continue'); } }),
    step({ name: 'agent_loop', run: async () => {
      const handedOff = await runAgentLoop(s);
      return handedOff ? finished(handedOff) : stepResult('continue', { patch: { phase: 'render', counters: { fallbacks: ['agent_loop'] } } });
    } }),
    step({ name: 'outputs', run: async () => { await completeOutputs(s); return stepResult('continue', { patch: { phase: 'answer' } }); } }),
    step({ name: 'finalize', run: async () => finished(await finalizeAnswer(s)) })
  ];
}

// The old steps check the request budget themselves and fail with its own error at the deadline;
// the executor's deadline is set a little later so it only stops a step that hangs past it.
const DEADLINE_GRACE_MS = 2000;

// The run context of a request prepared by the old harness: its cancel signal, deadline and "today".
function contextOf(s) {
  const remaining = s.budget?.remainingMs?.();
  return createRunContext({
    requestId: s.context?.requestId || s.trace?.requestId || `run-${Date.now().toString(36)}`,
    signal: s.context?.signal || new AbortController().signal,
    deadline: Number.isFinite(remaining) ? Date.now() + remaining + DEADLINE_GRACE_MS : Infinity,
    requestTime: Number.isFinite(Date.parse(s.requestTime?.resolvedAt)) ? new Date(s.requestTime.resolvedAt) : new Date(),
    config: { strategy: 'contract' }
  });
}

async function runContract(s) {
  const ctx = contextOf(s);
  const { state, events } = await execute(ctx, legacySteps(s), {
    onEvent: event => { if (event.type === 'step_completed' || event.type === 'step_failed') (s.trace.runtime ||= []).push({ step: event.step, status: event.status || 'failed', ms: event.ms }); }
  });
  s.trace.runtimeStopReason = state.stopReason;
  return { result: state.outputs.result, state, events };
}

module.exports = { runContract, legacySteps, contextOf };
