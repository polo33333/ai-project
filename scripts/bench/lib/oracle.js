'use strict';

// Oracle model: answers the contract call (plan_query) with the contract a real model wrote
// in an earlier live evaluation whose answer was judged correct. With it the harness runs end
// to end with a perfect, instant model, which measures (a) whether the part after the model
// (compile, SQL, rendering, checks) still answers correctly and (b) the harness's own time.
// Contracts come from artifacts/live-eval/*.json, which record each turn's V2_CONTRACT steps.
// Calls other than plan_query get an empty answer: the oracle has no recording for them, and
// the report counts those turns as oracle gaps, not as harness failures.
// The SQL each turn ran is kept too: a case that fails with the same SQL as the recorded run
// failed because the live data changed since (a count grew), not because the harness did.

const fs = require('node:fs');

const fold = text => String(text || '').normalize('NFC').replace(/\s+/g, ' ').trim().toLocaleLowerCase('vi');

// "v2-after-cleanup-2026-10-26T04-13-31-269Z" -> "2026-10-26T04:13:31.269Z"
function runTime(runId) {
  const match = String(runId || '').match(/(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/);
  return match ? `${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z` : null;
}

// The contract that was compiled in a turn: the last V2_CONTRACT before V2_COMPILED; for a turn
// with no compile (chat, workflow, clarify), its last V2_CONTRACT.
function turnContract(steps = []) {
  const compiledAt = steps.map(step => step.type).lastIndexOf('V2_COMPILED');
  const contracts = steps.map((step, index) => ({ step, index })).filter(({ step }) => step.type === 'V2_CONTRACT' && step.contract);
  const chosen = compiledAt >= 0 ? contracts.filter(item => item.index < compiledAt).at(-1) : contracts.at(-1);
  return chosen ? { contract: chosen.step.contract, ...(chosen.step.repair ? { repair: chosen.step.repair } : {}), compiled: compiledAt >= 0, attempts: contracts.length } : null;
}

function harvest(file) {
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const cases = {};
  for (const result of data.results || []) {
    if (!result.passed) continue;
    cases[result.id] = { group: result.group, turns: (result.turns || []).map(turn => ({ question: turn.question, pipeline: turn.pipeline || null,
      sql: (turn.sql || []).filter(call => call.ok).map(call => call.sql),
      ...(turnContract(turn.steps) || { contract: null, compiled: false, attempts: 0 }) })) };
  }
  return { source: file, runId: data.summary?.runId || null, recordedAt: runTime(data.summary?.runId), providerId: data.summary?.providerId || null, cases };
}

const textOf = message => typeof message?.content === 'string' ? message.content
  : Array.isArray(message?.content) ? message.content.map(part => part?.text || '').join('\n') : '';

// A responder for mock_server. Matches the question of the current turn in the latest user
// message that holds a recorded question (longest question first, so a follow-up does not match
// an earlier turn). A repair round adds the rejection as a newer user message, so the question
// is found one message back and the repair gets the recorded contract.
function responder(oracle, { caseIds = null } = {}) {
  const entries = Object.entries(oracle.cases)
    .filter(([id]) => !caseIds || caseIds.includes(id))
    .flatMap(([id, item]) => item.turns.map((turn, index) => ({ id, index, question: fold(turn.question), contract: turn.contract, repair: turn.repair || null })))
    .filter(entry => entry.question && entry.contract)
    .sort((a, b) => b.question.length - a.question.length);
  const misses = [], hits = [], enumMisses = [];
  let stagedB = 0, current = null;
  const respond = body => {
    const tools = (body.tools || []).map(tool => tool.function?.name || tool.name);
    // A structured stage in native mode sends the contract schema as response_format instead
    // of the plan_query tool: the recorded contract then comes back as the JSON text.
    const schema = body.response_format?.json_schema?.schema;
    const native = !tools.length && Boolean(schema?.properties?.kind && schema?.properties?.root);
    // CONTRACT_SCHEMA=staged: stage A gets the kind, table and operation of the recorded contract.
    const stageA = tools.includes('plan_query_stage_a');
    if (!tools.includes('plan_query') && !native && !stageA) return { content: '' };
    const users = [...(body.messages || [])].reverse().filter(message => message.role === 'user').map(message => fold(textOf(message)));
    let entry = null;
    // The runner said which case and turn is being asked: several cases may hold the same question with other answers.
    const own = current && entries.find(item => item.id === current.id && item.index === current.index);
    if (own) entry = own;
    for (const text of entry ? [] : users) { entry = entries.find(item => text.includes(item.question)); if (entry) break; }
    // A first answer kept with its mistake (group B6H) is corrected in the repair round, as a real model does.
    if (entry?.repair && users[0]?.startsWith('the contract was rejected')) entry = { ...entry, contract: entry.repair };
    if (!entry) { misses.push((users[0] || '').slice(0, 160)); return { content: '' }; }
    if (stageA) {
      const { kind, root, operation } = entry.contract;
      return { toolCalls: [{ name: 'plan_query_stage_a', arguments: { kind, ...(root ? { root } : {}), ...(operation ? { operation } : {}) } }] };
    }
    hits.push(`${entry.id}#${entry.index}`);
    // CONTRACT_SCHEMA=dynamic: the recorded root must be one the offered schema allows.
    const offered = (body.tools || []).find(tool => (tool.function?.name || tool.name) === 'plan_query');
    const allowed = (offered?.function?.parameters || offered?.parameters)?.properties?.root?.enum;
    if (allowed?.length === 1) stagedB++;   // stage B of CONTRACT_SCHEMA=staged: root fixed to the stage A choice
    if (allowed && entry.contract?.root && !allowed.some(name => String(name).toLowerCase() === String(entry.contract.root).toLowerCase()))
      enumMisses.push(`${entry.id}: ${entry.contract.root}`);
    return native ? { content: JSON.stringify(entry.contract) } : { toolCalls: [{ name: 'plan_query', arguments: entry.contract }] };
  };
  respond.at = (id, index) => { current = { id, index }; };
  respond.misses = misses;
  respond.enumMisses = enumMisses;
  Object.defineProperty(respond, 'stagedB', { get: () => stagedB });
  respond.hits = hits;
  return respond;
}

// Same query as the recorded one: whitespace and the display names of output columns ("AS [..]",
// which the model words differently from run to run) do not change what is read.
const normalizeSql = text => String(text || '').replace(/\s+AS\s+\[[^\]]*\]/gi, '').replace(/\s+/g, ' ').trim();

// A failed case is put down to changed source data when every turn ran the recorded SQL.
function failureCause(result, recorded) {
  if (result.passed) return null;
  const same = recorded && result.turns.length === recorded.turns.length && result.turns.every((turn, index) => {
    const now = (turn.sql || []).filter(call => call.ok).map(call => normalizeSql(call.sql));
    const then = (recorded.turns[index].sql || []).map(normalizeSql);
    return now.length > 0 && now.length === then.length && now.every((sql, position) => sql === then[position]);
  });
  return same ? 'data_changed' : 'harness';
}

module.exports = { harvest, responder, turnContract, runTime, fold, normalizeSql, failureCause };
