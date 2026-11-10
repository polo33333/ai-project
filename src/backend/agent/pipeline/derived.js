'use strict';

// Figures derived from the verified rows by code, never by the model: the change
// against the previous period of a time series, and each group's share of the total.
// They become ordinary result columns, so the table, the chart data, the export and
// the checked commentary all show the same numbers.
const round = value => Math.round(value * 100) / 100;
const numeric = value => value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value));
const moment = value => value instanceof Date ? value.getTime() : Date.parse(String(value));

function apply(compiled, call, contract = {}) {
  const wanted = [...new Set(contract.derive || [])];
  const rows = call?.result?.rows || [];
  const added = [], skipped = [];
  if (!wanted.length || compiled.operation !== 'aggregate') return { added, skipped };
  const dimensions = compiled.outputs.filter(item => item.kind === 'dimension');
  const measures = compiled.outputs.filter(item => item.kind === 'measure');
  const register = (alias, source) => {
    compiled.outputs.push({ alias, kind: 'derived', unit: '%', source });
    if (Array.isArray(call.result.columns) && !call.result.columns.includes(alias)) call.result.columns.push(alias);
    added.push(alias);
  };
  // Both need every row of the result: a cut-off list has no true total and may miss periods.
  const complete = rows.length >= 2 && !call.result.hasMore && !call.result.truncated;

  if (wanted.includes('growth')) {
    const time = dimensions.length === 1 && dimensions[0].grain ? dimensions[0].alias : null;
    const ordered = time && rows.every((row, index) => !index || moment(row[time]) > moment(rows[index - 1][time]));
    if (!complete || !ordered) skipped.push({ derive: 'growth', reason: !complete ? 'incomplete_rows' : 'needs_one_ascending_time_dimension' });
    else for (const measure of measures) {
      const alias = `${measure.alias} – thay đổi so với kỳ trước (%)`;
      rows.forEach((row, index) => {
        const previous = index ? rows[index - 1][measure.alias] : null;
        row[alias] = index && numeric(previous) && numeric(row[measure.alias]) && Number(previous) !== 0
          ? round((Number(row[measure.alias]) - Number(previous)) / Math.abs(Number(previous)) * 100) : null;
      });
      register(alias, measure.alias);
    }
  }

  if (wanted.includes('share')) {
    const additive = measures.filter(item => ['SUM', 'COUNT'].includes(item.aggregation));
    if (!complete || !dimensions.length || !additive.length) skipped.push({ derive: 'share', reason: !complete ? 'incomplete_rows' : 'needs_groups_and_additive_measure' });
    else for (const measure of additive) {
      const total = rows.reduce((sum, row) => sum + (numeric(row[measure.alias]) ? Number(row[measure.alias]) : 0), 0);
      if (!(total > 0) || rows.some(row => numeric(row[measure.alias]) && Number(row[measure.alias]) < 0)) { skipped.push({ derive: 'share', reason: 'total_not_positive' }); continue; }
      const alias = `${measure.alias} – tỷ trọng (%)`;
      rows.forEach(row => { row[alias] = numeric(row[measure.alias]) ? round(Number(row[measure.alias]) / total * 100) : null; });
      register(alias, measure.alias);
    }
  }
  return { added, skipped };
}

// How the derived columns were computed, stated with the answer.
function method(compiled) {
  const derived = compiled.outputs.filter(item => item.kind === 'derived');
  if (!derived.length) return '';
  const lines = derived.map(item => / – tỷ trọng \(%\)$/.test(item.alias)
    ? `${item.alias} = giá trị của nhóm ÷ tổng các nhóm đang hiển thị`
    : `${item.alias} = (kỳ này − kỳ trước) ÷ |kỳ trước|; kỳ trước bằng 0 hoặc không có số liệu thì để trống`);
  return `Số liệu suy ra do hệ thống tính từ bảng: ${lines.join('; ')}.`;
}

module.exports = { apply, method };
