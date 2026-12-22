'use strict';

// Running a model's tool calls by their spec (04 §E.5):
//   - a read + idempotent tool that failed for a passing reason (timeout, connection, busy
//     database) runs once more; write and external tools never run again by themselves
//   - a round made only of independent lookups (search_schema, get_glossary_term, …) starts
//     them together; any other round keeps one call after another, because a later call is
//     checked against the evidence of the earlier ones

const { specOf } = require('./tool_spec');

const TRANSIENT = new Set(['OPERATION_TIMEOUT', 'TOOL_TIMEOUT', 'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'ESOCKET', 'EPIPE',
  'SQL_TIMEOUT', 'SQL_CONNECTION_FAILED', 'SQL_POOL_BUSY', 'SQL_QUEUE_FULL']);

function transient(execution) {
  if (!execution || execution.success) return false;
  if (execution.outcome === 'cancelled' || execution.outcome === 'denied' || execution.outcome === 'invalid_input') return false;
  if (execution.effectState && execution.effectState !== 'none' && execution.effectState !== 'unknown') return false;
  return TRANSIENT.has(execution.code) || execution.outcome === 'timeout' || execution.envelope?.retryable === true && execution.outcome !== 'failed';
}

// run(name, args) → execution; retried once when the spec and the error allow it.
async function runOne(run, name, args, { tool, signal, onRetry } = {}) {
  const spec = specOf(name, tool);
  let execution = await run(name, args);
  if (spec.retry.maxAttempts < 2 || signal?.aborted || !transient(execution)) return execution;
  onRetry?.({ name, code: execution.code || execution.outcome });
  const again = await run(name, args);
  return { ...again, retriedAfter: execution.code || execution.outcome || 'error' };
}

// calls: [{ name, args }]. Returns executions in the calls' order.
const together = calls => calls.length > 1 && calls.every(call => specOf(call.name).independent);

async function runRound(run, calls, options = {}) {
  if (together(calls)) return Promise.all(calls.map(call => runOne(run, call.name, call.args, options)));
  const results = [];
  for (const call of calls) results.push(await runOne(run, call.name, call.args, options));
  return results;
}

module.exports = { transient, together, runOne, runRound, TRANSIENT };
