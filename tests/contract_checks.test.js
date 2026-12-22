'use strict';

// The contract check registry keeps the order, codes and messages the checks had inside
// contract_pipeline.js (the message is the repair hint the model reads).
const test = require('node:test');
const assert = require('node:assert/strict');
const checks = require('../src/backend/agent/validators/contract_checks');

const rejects = (stage, input, code, message) => assert.throws(() => checks.run(stage, input), error => {
  assert.equal(error.code, code);
  if (message instanceof RegExp) assert.match(error.message, message); else assert.equal(error.message, message);
  return true;
});

test('the registry lists the checks in their pipeline order', () => {
  assert.deepEqual(checks.CHECKS.map(entry => `${entry.stage}:${entry.name}`), ['routing:forecast_needs_data', 'kind:resume_available', 'kind:workflow_evidence',
    'criteria:criteria_used', 'criteria:code_place', 'coverage:found_names', 'coverage:lookup_coverage', 'coverage:name_whole', 'compiled:also_needs_aggregate', 'compiled:breakdowns_need_aggregate', 'compiled:ranking_needs_group', 'period:period_filtered']);
  assert.throws(() => checks.run('later', {}), /VALIDATOR_STAGE_UNKNOWN/);
});

test('each check rejects with its code and message, and passes a good contract', () => {
  const forecast = { asked: () => true };
  rejects('routing', { contract: { kind: 'chat' }, question: 'dự báo', previous: { contract: { root: 'T_BTS' } }, forecast }, 'V2_FORECAST_NEEDS_DATA',
    'V2_FORECAST_NEEDS_DATA: a forecast is computed by the backend from catalog rows; answer kind=data with followup=true and analysis=forecast, starting from PREVIOUS.contract');
  checks.run('routing', { contract: { kind: 'chat' }, question: 'x', previous: null, forecast });

  rejects('kind', { contract: { kind: 'resume' }, pendingInput: null, turns: [{}, { workflow: 'w' }] }, 'V2_RESUME_UNAVAILABLE',
    'V2_RESUME_UNAVAILABLE: no workflow is waiting for input; answer with another kind. PREVIOUS turn 2 holds the completed workflow result: to chart or export it use kind=previous with previous.turn=2, previous.rows=[] and output.chart or output.export');
  rejects('kind', { contract: { kind: 'workflow', workflow: { inputs: { month: '10' }, evidence: {} } }, pendingInput: null, turns: [] }, 'V2_WORKFLOW_EVIDENCE_MISSING',
    'V2_WORKFLOW_EVIDENCE_MISSING: set workflow.evidence.<input> to the exact words of the question for month');
  checks.run('kind', { contract: { kind: 'workflow', workflow: { inputs: { month: '10' }, evidence: { month: 'tháng 10' } } }, pendingInput: null, turns: [] });

  rejects('criteria', { contract: {}, question: 'q', targetWords: [], uncovered: () => ['Hà Nội'] }, 'V2_CRITERION_DROPPED',
    'V2_CRITERION_DROPPED: the question states "Hà Nội" but no filter uses it');
  checks.run('criteria', { contract: {}, question: 'q', targetWords: ['tháng 11 hà nội'], uncovered: () => ['Hà Nội'] });

  rejects('compiled', { contract: { also: [{}] }, main: { operation: 'list' } }, 'V2_ALSO_LIST', 'V2_ALSO_LIST: also[] is only for operation=aggregate');
  rejects('compiled', { contract: { breakdowns: [{}] }, main: { operation: 'list' } }, 'V2_BREAKDOWN_LIST', 'V2_BREAKDOWN_LIST: breakdowns[] is only for operation=aggregate');
  checks.run('compiled', { contract: { also: [{}], breakdowns: [{}] }, main: { operation: 'aggregate' } });

  rejects('period', { requestTime: { periodScoped: true, today: '2026-12-19' }, forecasting: false, main: {}, parts: [] }, 'V2_CRITERION_DROPPED',
    /^V2_CRITERION_DROPPED: the question states a period relative to TODAY \(2026-12-19\) but no filter on a date column uses it\. Add a filter on the business date column/);
  checks.run('period', { requestTime: { periodScoped: true }, forecasting: false, main: {}, parts: [{ dateFiltered: true }] });
});

test('a failed check names itself on the error', () => {
  assert.throws(() => checks.run('compiled', { contract: { also: [{}] }, main: { operation: 'list' } }), error => error.check === 'also_needs_aggregate');
});

test('ranking check: a ranking over one total row is rejected only when it asks which one or for several rows', () => {
  const ungrouped = { kind: 'data', root: 'T_Wifi', operation: 'aggregate', measures: [{ ref: '*', aggregation: 'COUNT', label: 'Số điểm' }],
    sort: { by: 'measure:0', direction: 'DESC' }, limit: 1 };
  const main = { operation: 'aggregate' };
  const which = 'Phường nào có nhiều điểm wifi công cộng nhất?';
  rejects('compiled', { contract: ungrouped, main, question: which }, 'V2_RANKING_UNGROUPED', /^V2_RANKING_UNGROUPED: sort and limit rank the rows of an aggregate/);
  rejects('compiled', { contract: { ...ungrouped, sort: { by: 'Số điểm' } }, main, question: 'Doanh nghiệp gì sở hữu nhiều cột nhất' }, 'V2_RANKING_UNGROUPED', /groupBy/);
  rejects('compiled', { contract: { ...ungrouped, limit: 5 }, main, question: 'top 5 phường nhiều wifi nhất' }, 'V2_RANKING_UNGROUPED', /groupBy/);
  // Passed: grouped; a total that asks no "which"; no sort or no limit; a list; a sort on a column; words containing "ai"/"nào" inside them.
  checks.run('compiled', { contract: { ...ungrouped, groupBy: [{ ref: 'T_Wifi.WardID->Name' }] }, main, question: which });
  checks.run('compiled', { contract: ungrouped, main, question: 'Số điểm wifi công cộng nhiều nhất là bao nhiêu?' });
  checks.run('compiled', { contract: { ...ungrouped, limit: undefined }, main, question: which });
  checks.run('compiled', { contract: { ...ungrouped, sort: undefined }, main, question: which });
  checks.run('compiled', { contract: ungrouped, main: { operation: 'list' }, question: which });
  checks.run('compiled', { contract: { ...ungrouped, sort: { by: 'T_Wifi.CreatedDate' } }, main, question: which });
  checks.run('compiled', { contract: ungrouped, main, question: 'Tổng số giấy phép phái sinh mới nhất' });
  checks.run('compiled', { contract: { ...ungrouped, kind: 'previous' }, main, question: which });
  assert.match(require('../src/backend/agent/pipeline/repair_hints').hint({ code: 'V2_RANKING_UNGROUPED' }, ungrouped, { tables: new Map() }), /Group by the column that names what the question ranks/);
});
