'use strict';

// The checks a v2 query contract passes before it runs (docs/harness-upgrade/04 §D.4), in one
// registry. Phase 3 moves the checks out of agent/pipeline/contract_pipeline.js unchanged: same
// order, same error codes, same messages (the message is the repair hint the model reads).
//
// Full order of a contract's checks, with where each lives:
//   decode      schema (Ajv)                    V2_CONTRACT_INVALID       contract_pipeline.decode
//   routing     forecast_needs_data             V2_FORECAST_NEEDS_DATA    here
//   kind        resume_available                V2_RESUME_UNAVAILABLE     here
//               workflow_evidence               V2_WORKFLOW_EVIDENCE_MISSING
//   criteria    criteria_used                   V2_CRITERION_DROPPED      here
//               code_place                      V2_CODE_ELSEWHERE         here (looked up in data_lookup.js)
//   coverage    lookup_coverage                 V2_CRITERION_DROPPED      here (lookups stay in the pipeline)
//               found_names                     V2_CRITERION_DROPPED      here (looked up in data_lookup.js)
//               name_whole                      V2_CRITERION_DROPPED      here
//   compile     references, joins, values       V2_*                      semantic/compiler.js
//   compiled    also_needs_aggregate            V2_ALSO_LIST              here
//               breakdowns_need_aggregate       V2_BREAKDOWN_LIST
//               ranking_needs_group             V2_RANKING_UNGROUPED      here
//   period      period_filtered                 V2_CRITERION_DROPPED      here
//
// breakdowns_need_aggregate used to run after the also[] parts were compiled. It fails only when
// the main query is not an aggregate; then also[] is empty (also_needs_aggregate fails first
// otherwise) and there are no parts to compile, so running it right after also_needs_aggregate
// gives the same result for every contract.

const STAGES = Object.freeze(['routing', 'kind', 'criteria', 'coverage', 'compiled', 'period']);

const rejected = (code, message) => Object.assign(new Error(message), { code });

// "Phường nào có nhiều … nhất?": the question asks which one. Words that ask which, as whole words.
const WHICH = /(?:^|[^\p{L}])(?:nào|ai|đâu|gì)(?=$|[^\p{L}])/iu;
// sort.by names a measure: "measure:<index>", or a measure's own label, ref or metric.
const sortsByMeasure = contract => {
  const by = String(contract.sort?.by || '').trim();
  return Boolean(by) && (/^measure:\d+$/.test(by) || (contract.measures || []).some(item => [item.label, item.ref, item.metric].includes(by)));
};

const CHECKS = Object.freeze([
  { name: 'forecast_needs_data', stage: 'routing', code: 'V2_FORECAST_NEEDS_DATA',
    // A forecast of data already queried is computed from rows, never answered as conversation.
    check({ contract, question, previous, forecast }) {
      if (contract.kind === 'chat' && forecast.asked(question) && previous?.contract?.root)
        throw rejected('V2_FORECAST_NEEDS_DATA', 'V2_FORECAST_NEEDS_DATA: a forecast is computed by the backend from catalog rows; answer kind=data with followup=true and analysis=forecast, starting from PREVIOUS.contract');
    } },
  { name: 'resume_available', stage: 'kind', code: 'V2_RESUME_UNAVAILABLE',
    // Checked before the quotes: a repair round spent on quotes for a run that cannot be resumed is wasted.
    check({ contract, pendingInput, turns }) {
      if (contract.kind !== 'resume' || pendingInput) return;
      const finished = turns.findLastIndex(turn => turn.workflow);
      throw rejected('V2_RESUME_UNAVAILABLE', 'V2_RESUME_UNAVAILABLE: no workflow is waiting for input; answer with another kind'
        + (finished >= 0 ? `. PREVIOUS turn ${finished + 1} holds the completed workflow result: to chart or export it use kind=previous with previous.turn=${finished + 1}, previous.rows=[] and output.chart or output.export` : ''));
    } },
  { name: 'workflow_evidence', stage: 'kind', code: 'V2_WORKFLOW_EVIDENCE_MISSING',
    // Inputs without their quote would be dropped and asked again: ask the model for the quotes instead.
    check({ contract }) {
      const unquoted = ['workflow', 'resume'].includes(contract.kind) ? Object.keys(contract.workflow?.inputs || {})
        .filter(name => typeof contract.workflow?.evidence?.[name] !== 'string' || !contract.workflow.evidence[name].trim()) : [];
      if (unquoted.length) throw rejected('V2_WORKFLOW_EVIDENCE_MISSING', `V2_WORKFLOW_EVIDENCE_MISSING: set workflow.evidence.<input> to the exact words of the question for ${unquoted.join(', ')}`);
    } },
  { name: 'criteria_used', stage: 'criteria', code: 'V2_CRITERION_DROPPED',
    // Every criterion the question states is used by a filter; forecast target months are projected, not filtered.
    check({ contract, question, targetWords, uncovered }) {
      const dropped = uncovered(contract, question).filter(token => !targetWords.some(phrase => phrase.includes(token.toLowerCase())));
      if (dropped.length) throw rejected('V2_CRITERION_DROPPED', `V2_CRITERION_DROPPED: the question states ${dropped.map(item => `"${item}"`).join(', ')} but no filter uses it`);
    } },
  { name: 'code_place', stage: 'criteria', code: 'V2_CODE_ELSEWHERE',
    // The data holds the code in another column than the one filtered on: the plan would find nothing.
    check({ misplaced }) {
      if (misplaced) throw rejected('V2_CODE_ELSEWHERE', `V2_CODE_ELSEWHERE: "${misplaced.words}" is not in ${misplaced.used}; the data holds it in ${misplaced.refs.slice(0, 4).join(', ')}. Use that column, with the root that has it`);
    } },
  { name: 'found_names', stage: 'coverage', code: 'V2_CRITERION_DROPPED',
    // Names of the question that the data holds, anywhere the asker may read. Asked once; after that the answer
    // says which words were not used (contract_pipeline).
    check({ unused }) {
      if (unused?.length) throw rejected('V2_CRITERION_DROPPED', `V2_CRITERION_DROPPED: the question names ${unused.map(item => `"${item.words}" (stored as "${item.value}" in ${item.refs.slice(0, 3).join(' or ')})`).join(', ')} but the contract neither filters nor groups by it. Filter on that column, from a root that reaches it, or list the words in ignoredTerms if they do not limit what is asked`);
    } },
  { name: 'lookup_coverage', stage: 'coverage', code: 'V2_CRITERION_DROPPED',
    // Names of lookup values in the question (looked up through the governed SQL tool) are filtered on.
    check({ contract, question, terms }) {
      const problems = require('../pipeline/coverage').check(contract, question, terms);
      if (problems.length) throw rejected('V2_CRITERION_DROPPED', `V2_CRITERION_DROPPED: ${problems.join('; ')}`);
    } },
  { name: 'name_whole', stage: 'coverage', code: 'V2_CRITERION_DROPPED',
    // Asked once: when the model still ignores the words, the answer says they were not used (contract_pipeline).
    check({ contract, question, catalog, attempt }) {
      const cut = attempt ? null : require('../pipeline/coverage').cutName(contract, question, catalog);
      if (cut) throw rejected('V2_CRITERION_DROPPED', `V2_CRITERION_DROPPED: "${cut.term}" stands right beside "${cut.quote}" in the question but is only in ignoredTerms, so the answer would cover every "${cut.quote}". `
        + `If they are one name, filter on the whole quote "${cut.whole}" as the user typed it; keep the words in ignoredTerms only when they are not part of the name`);
    } },
  { name: 'also_needs_aggregate', stage: 'compiled', code: 'V2_ALSO_LIST',
    check({ contract, main }) {
      if (contract.also?.length && main.operation !== 'aggregate') throw rejected('V2_ALSO_LIST', 'V2_ALSO_LIST: also[] is only for operation=aggregate');
    } },
  { name: 'breakdowns_need_aggregate', stage: 'compiled', code: 'V2_BREAKDOWN_LIST',
    check({ contract, main }) {
      if (contract.breakdowns?.length && main.operation !== 'aggregate') throw rejected('V2_BREAKDOWN_LIST', 'V2_BREAKDOWN_LIST: breakdowns[] is only for operation=aggregate');
    } },
  { name: 'ranking_needs_group', stage: 'compiled', code: 'V2_RANKING_UNGROUPED',
    // An aggregate without groupBy is one total row, so a
    // sort on its measure plus a limit ranks nothing: live B6R 20/12, "Phường nào có nhiều điểm wifi
    // nhất?" was answered with the total count. Rejected when the limit asks for several rows, or for
    // one row and the question asks which one ("nào", "ai", "đâu", "gì"); the repair round is told
    // to group by what is ranked, or to list the record with the highest value.
    check({ contract, main, question }) {
      if (contract.kind !== 'data' || main?.operation !== 'aggregate' || contract.groupBy?.length || !sortsByMeasure(contract)) return;
      const limit = Number(contract.limit);
      if (!Number.isFinite(limit) || limit < 1 || (limit === 1 && !WHICH.test(String(question || '')))) return;
      throw rejected('V2_RANKING_UNGROUPED', 'V2_RANKING_UNGROUPED: sort and limit rank the rows of an aggregate, but without groupBy it returns one total row, so the answer would be a total instead of the item the question asks for');
    } },
  { name: 'period_filtered', stage: 'period', code: 'V2_CRITERION_DROPPED',
    // "tháng này", "tuần trước", "hôm nay"...: a period relative to today must limit a date column; a plain
    // list of every record ("tháng này có giấy phép nào mới") would answer a different question.
    check({ requestTime, forecasting, main, parts }) {
      if (requestTime?.periodScoped && !forecasting && !main.dateFiltered && !parts.some(part => part.dateFiltered)) {
        throw rejected('V2_CRITERION_DROPPED', `V2_CRITERION_DROPPED: the question states a period relative to TODAY (${requestTime.today}) but no filter on a date column uses it. `
          + 'Add a filter on the business date column (operator=period with "YYYY-MM" / "YYYY", or gte/lt with ISO dates computed from TODAY), with the relative words as evidence');
      }
    } }
]);

// Runs the checks of one stage in registry order; the first failure is thrown with the check's name.
function run(stage, input) {
  if (!STAGES.includes(stage)) throw Object.assign(new Error(`VALIDATOR_STAGE_UNKNOWN: ${stage}`), { code: 'VALIDATOR_STAGE_UNKNOWN' });
  for (const entry of CHECKS) {
    if (entry.stage !== stage) continue;
    try { entry.check(input); } catch (error) { throw Object.assign(error, { check: entry.name }); }
  }
}

module.exports = { STAGES, CHECKS, run };
