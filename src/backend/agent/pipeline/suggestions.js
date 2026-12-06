'use strict';

// Next questions offered after a data answer. They are chosen by code from what the
// answer already contains (its grouping, measures and outputs), cost no model call, and
// each one is a follow-up the contract pipeline can carry out on the same result.
const MAX = 3;
const MAX_LISTS = 4;

// A count with records behind it ("Giấy phép tần số: 17") offers to list those records, in the
// question's own words for the scope: "Liệt kê giấy phép tần số ngày hôm qua". One offer per
// counted section, so each kind of a multi-table count gets its own.
function listOffers(sections) {
  const offers = [];
  for (const { compiled, rows, label } of sections) {
    if (!label || compiled.operation !== 'aggregate' || compiled.outputs.some(item => item.kind === 'dimension') || rows.length !== 1) continue;
    const count = compiled.outputs.find(item => item.kind === 'measure' && item.aggregation === 'COUNT' && !item.metric);
    if (!count || !(Number(rows[0][count.alias]) > 0)) continue;
    const subject = label.charAt(0).toLocaleLowerCase('vi') + label.slice(1);
    const scope = (compiled.evidence || []).filter(text => !subject.includes(text.toLocaleLowerCase('vi'))).join(', ');
    offers.push({ speaker: 'user', label: `Liệt kê ${subject}`.slice(0, 80), prompt: `Liệt kê ${subject}${scope ? ` ${scope}` : ''}`, icon: 'fa-list' });
  }
  return offers.slice(0, MAX_LISTS);
}

// A split by month needs a business date, and a scope longer than a month or two: a total of one
// day, of one record found by name, or of a table without a date has nothing to split.
const MONTHLY_MIN_DAYS = 62;
function monthly(compiled) {
  // A period filter names a date column even when the table has no default one.
  const ranges = (compiled.requestFilters || []).filter(item => item.from && item.to);
  if (!compiled.dateFiltered) return Boolean(compiled.dateColumn);
  return ranges.length > 0 && Math.min(...ranges.map(item => (Date.parse(item.to) - Date.parse(item.from)) / 86400000)) > MONTHLY_MIN_DAYS;
}

function build({ contract = {}, compiled, rows = [], hasMore = false, charted = false, exported = false, sections = [] } = {}) {
  if (!compiled || ['anomaly', 'forecast'].includes(compiled.analysis)) return [];
  const lists = listOffers(sections);
  if (!rows.length) return lists;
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
    if (!dimensions.length && monthly(compiled)) offer('Chia theo tháng', 'Chia kết quả trên theo từng tháng', 'fa-calendar');
    if (dimensions.length && rows.length >= 2 && !charted) offer('Vẽ biểu đồ', 'Vẽ biểu đồ cho kết quả trên', 'fa-chart-column');
  }
  if (!exported && rows.length >= 5) offer('Xuất Excel', 'Xuất kết quả trên ra file Excel', 'fa-file-excel');
  // Listing what was counted comes first; the other offers fill up to MAX.
  return [...lists, ...offers.slice(0, Math.max(0, MAX - lists.length))];
}

module.exports = { build };
