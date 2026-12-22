'use strict';

// Types of the agent runtime (docs/harness-upgrade/04-proposed-architecture.md §C). Phase 2:
// shapes and constructors only; the executor (agent/runtime/executor.js) comes in Phase 3.
//
// RunContext is built once per request and frozen. RunState is the only mutable state of a run
// and changes only through apply(patch), which refuses keys the state does not have: a step can
// no longer write a field that belongs to another step by mistake (audit R2, the shared
// state bag of today's harness).

/**
 * @typedef {Object} RunContext
 * @property {string} requestId
 * @property {object} user
 * @property {object} session
 * @property {object} governance        frozen snapshot from governance/controller.createContext
 * @property {object} budget            agent/harness/request_execution_budget.js (kept)
 * @property {AbortSignal} signal       client cancellation and the deadline together
 * @property {number} deadline          epoch ms
 * @property {Date} requestTime         "today" for the whole turn (services/request_time.js)
 * @property {object|null} llm          llm client (Phase 3)
 * @property {object|null} tools        tool view filtered by permission and tier
 * @property {object|null} span
 * @property {Readonly<object>} config
 * @property {object|null} primaryProfile   ModelProfile (llm/types.js)
 *
 * @typedef {'prepare'|'plan'|'validate'|'execute'|'render'|'answer'|'done'} Phase
 *
 * @typedef {Object} RunState
 * @property {Phase} phase
 * @property {object[]} messages
 * @property {object|null} contract
 * @property {Array<{id:string, kind:string, data:any}>} evidence   SQL and tool results, by id
 * @property {object} outputs            charts, exported files
 * @property {{draft:string, status:string|null, finishReason:string|null}} answer
 * @property {{modelCalls:number, repairs:number, fallbacks:string[]}} counters
 * @property {string|null} stopReason
 *
 * @typedef {Object} Step
 * @property {string} name
 * @property {(ctx:RunContext, state:RunState) => boolean} [when]
 * @property {(ctx:RunContext, state:RunState) => Promise<StepResult>} run
 * @property {{maxAttempts:number, on:string[]}} [retry]     error classes retried at step level
 * @property {number} [timeoutMs]
 * @property {{modelCalls?:number, tokens?:number}} [budget]
 *
 * @typedef {{status:'continue'|'done'|'handoff'|'fail', patch?:object, next?:string, error?:Error}} StepResult
 */

const PHASES = Object.freeze(['prepare', 'plan', 'validate', 'execute', 'render', 'answer', 'done']);
const STEP_STATUSES = Object.freeze(['continue', 'done', 'handoff', 'fail']);
const STATE_KEYS = Object.freeze(['phase', 'messages', 'contract', 'evidence', 'outputs', 'answer', 'counters', 'stopReason']);
const NESTED = Object.freeze({ answer: ['draft', 'status', 'finishReason'], counters: ['modelCalls', 'repairs', 'fallbacks'] });

const fail = (code, detail) => Object.assign(new Error(`${code}${detail ? `: ${detail}` : ''}`), { code });

function createRunContext(fields = {}) {
  for (const key of ['requestId', 'signal', 'deadline', 'requestTime']) if (fields[key] === undefined) throw fail('RUN_CONTEXT_INCOMPLETE', key);
  if (!(fields.requestTime instanceof Date) || !Number.isFinite(fields.requestTime.getTime())) throw fail('RUN_CONTEXT_INCOMPLETE', 'requestTime');
  if (typeof fields.signal?.aborted !== 'boolean') throw fail('RUN_CONTEXT_INCOMPLETE', 'signal');
  return Object.freeze({ user: null, session: null, governance: null, budget: null, llm: null, tools: null, span: null,
    primaryProfile: null, ...fields, config: Object.freeze({ ...(fields.config || {}) }) });
}

function initialState(seed = {}) {
  const state = { phase: 'prepare', messages: [], contract: null, evidence: [], outputs: {},
    answer: { draft: '', status: null, finishReason: null }, counters: { modelCalls: 0, repairs: 0, fallbacks: [] }, stopReason: null };
  return seed && Object.keys(seed).length ? apply(state, seed) : state;
}

// A new state with the patch applied; the old one is left as it was. Unknown keys, unknown
// nested keys and a phase outside PHASES are refused.
function apply(state, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw fail('RUN_STATE_PATCH_INVALID', 'not an object');
  const unknown = Object.keys(patch).filter(key => !STATE_KEYS.includes(key));
  if (unknown.length) throw fail('RUN_STATE_KEY_UNKNOWN', unknown.join(', '));
  if (patch.phase !== undefined && !PHASES.includes(patch.phase)) throw fail('RUN_STATE_PHASE_UNKNOWN', patch.phase);
  const next = { ...state };
  for (const [key, value] of Object.entries(patch)) {
    if (NESTED[key]) {
      if (!value || typeof value !== 'object') throw fail('RUN_STATE_PATCH_INVALID', key);
      const strange = Object.keys(value).filter(name => !NESTED[key].includes(name));
      if (strange.length) throw fail('RUN_STATE_KEY_UNKNOWN', strange.map(name => `${key}.${name}`).join(', '));
      next[key] = { ...state[key], ...value };
    } else next[key] = value;
  }
  return next;
}

function step(definition) {
  if (!definition?.name || typeof definition.run !== 'function') throw fail('STEP_INVALID', definition?.name || 'unnamed');
  if (definition.when !== undefined && typeof definition.when !== 'function') throw fail('STEP_INVALID', `${definition.name}.when`);
  if (definition.timeoutMs !== undefined && !(Number(definition.timeoutMs) > 0)) throw fail('STEP_INVALID', `${definition.name}.timeoutMs`);
  if (definition.retry && !(Number(definition.retry.maxAttempts) >= 1 && Array.isArray(definition.retry.on))) throw fail('STEP_INVALID', `${definition.name}.retry`);
  return Object.freeze({ ...definition });
}

function stepResult(status, extra = {}) {
  if (!STEP_STATUSES.includes(status)) throw fail('STEP_RESULT_INVALID', status);
  if (status === 'handoff' && !extra.next) throw fail('STEP_RESULT_INVALID', 'handoff needs next');
  if (status === 'fail' && !extra.error) throw fail('STEP_RESULT_INVALID', 'fail needs error');
  return { status, ...extra };
}

module.exports = { PHASES, STEP_STATUSES, STATE_KEYS, createRunContext, initialState, apply, step, stepResult };
