'use strict';

// Next questions offered after a data answer. They are chosen by code from what the
// answer already contains (its grouping, measures and outputs), cost no model call, and
// each one is a follow-up the contract pipeline can carry out on the same result.
const MAX = 3;

function build({ contract = {}, compiled, rows = [], hasMore = false, charted = false, exported = false } = {}) {
  if (!compiled || !rows.length || ['anomaly', 'forecast'].includes(compiled.analysis)) return [];
  const dimensions = compiled.outputs.filter(item => item.kind === 'dimension');
  const measures = compiled.outputs.filter(item => item.kind === 'measure');
  const derived = new Set(contract.derive || []);
  const timed = dimensions.some(item => item.grain);
  const complete = !hasMore && rows.length >= 2;
  const offers = [];
  const offer = (label, prompt, icon) => offers.push({ speaker: 'user', label, prompt, icon });

  if (compiled.operation === 'aggregate' && measures.length) {
    if (timed && dimensions.length === 1 && complete && !derived.has('growth'))
      offer('So với kỳ trước', 'So với kỳ trước thì tăng giảm bao nhiêu phần trăm?', 'fa-arrow-trend-up');
    if (!timed && dimensions.length && complete && !derived.has('share') && measures.some(item => ['SUM', 'COUNT'].includes(item.aggregation)))
      offer('Tỷ trọng từng nhóm', 'Tỷ trọng của từng nhóm là bao nhiêu phần trăm?', 'fa-chart-pie');
    if (!dimensions.length) offer('Chia theo tháng', 'Chia kết quả trên theo từng tháng', 'fa-calendar');
    if (dimensions.length && rows.length >= 2 && !charted) offer('Vẽ biểu đồ', 'Vẽ biểu đồ cho kết quả trên', 'fa-chart-column');
  }
  if (!exported && rows.length >= 5) offer('Xuất Excel', 'Xuất kết quả trên ra file Excel', 'fa-file-excel');
  return offers.slice(0, MAX);
}

module.exports = { build };
