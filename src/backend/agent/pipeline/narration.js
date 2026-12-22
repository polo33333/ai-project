'use strict';

// A short commentary on a summary result (rankings, months, statuses): the
// model writes it from the rows the user sees, and it is kept only when every
// number in it appears in those rows and stands with the name of its own row
// (narration_check.js). Otherwise the deterministic answer stands alone.
// V2_NARRATION=off disables it.
const { misplaced, numbersIn } = require('./narration_check');
const MAX_ROWS = 30;
// Values as the table shows them; a month bucket reads 02/2024, not 01/02/2024.
function format(value, grain) {
  if (typeof value === 'number') return new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 2 }).format(value);
  if (value instanceof Date || (grain && /^\d{4}-\d{2}-\d{2}/.test(String(value)))) {
    const iso = value instanceof Date ? value.toISOString() : String(value);
    if (grain === 'month') return `${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
    if (grain === 'year') return iso.slice(0, 4);
    return require('../harness/grounded_reply').formatDisplayDate(value);
  }
  return value ?? null;
}

function eligible(compiled, call) {
  const rows = call?.result?.rows || [];
  return process.env.V2_NARRATION !== 'off' && compiled.operation === 'aggregate' && !['anomaly', 'forecast'].includes(compiled.analysis)
    && rows.length >= 2 && rows.length <= MAX_ROWS && !call.result.hasMore
    && compiled.outputs.some(item => item.kind === 'measure');
}

// Numbers the commentary may cite: every numeric cell (as stored and rounded),
// numbers inside dates and labels, row positions and the row count.
function allowedNumbers(rows, extra = []) {
  const allowed = new Set([String(rows.length)]);
  rows.forEach((_, index) => allowed.add(String(index + 1)));
  const addText = text => { for (const match of String(text).match(/\d+/g) || []) allowed.add(String(Number(match))); };
  for (const row of rows) for (const value of Object.values(row)) {
    if (typeof value === 'number') {
      allowed.add(String(Math.round(value)));
      allowed.add(String(Number(value.toFixed(2))));
      allowed.add(String(Number(value.toFixed(1))));
    } else if (value instanceof Date) addText(value.toISOString().slice(0, 10));
    else if (value !== null && value !== undefined) addText(value);
  }
  for (const text of extra) addText(text);
  return allowed;
}

// outputs (the compiled columns) tell row names from measures; without them only the numbers are checked.
function verify(text, rows, extra = [], outputs = []) {
  const allowed = allowedNumbers(rows, extra);
  const unknown = numbersIn(text).filter(item => !allowed.has(item.value)).map(item => item.token);
  // The row count and the numbers of the question and the scope belong to no row.
  const wrongRow = unknown.length ? [] : misplaced(text, rows, outputs, new Set([String(rows.length), ...extra.flatMap(item => numbersIn(item).map(number => number.value))]));
  return { valid: !unknown.length && !wrongRow.length, unknown, wrongRow };
}

// The highest and lowest row of each measure, so the model copies them instead of comparing the
// numbers itself. Whole rows, in the shape of the table: names are masked for cloud models alike.
function extremes(rows, shown, outputs) {
  const found = {};
  for (const { alias } of outputs.filter(item => ['measure', 'derived'].includes(item.kind))) {
    const values = rows.map(row => row[alias]);
    if (!values.every(value => typeof value === 'number')) continue;
    const [low, high] = [Math.min(...values), Math.max(...values)];
    const at = value => shown.filter((_, index) => values[index] === value);
    // A tie of many rows says nothing about one of them.
    if (low !== high && at(high).length <= 3 && at(low).length <= 3) found[alias] = { highest: at(high), lowest: at(low) };
  }
  return found;
}

async function narrate({ compiled, call, question, dispatch, step = () => {} }) {
  if (!eligible(compiled, call)) return null;
  const rows = call.result.rows;
  const columns = compiled.outputs.map(item => item.alias).filter(alias => rows.some(row => Object.hasOwn(row, alias)));
  const outputs = Object.fromEntries(compiled.outputs.map(item => [item.alias, item]));
  // A number that names a row (a year, a code) is not an amount: 2024, not 2.024.
  const shown = rows.map(row => Object.fromEntries(columns.map(column => [column, outputs[column].kind === 'dimension' && typeof row[column] === 'number'
    ? String(row[column]) : format(row[column], outputs[column].grain)])));
  const hostGuidance = require('../harness/host_guidance').note();
  try {
    const response = await dispatch([], [
      { role: 'system', content: require('../../harness_profiles').prompt('narration_instruction')
        + (hostGuidance ? `\n\n${hostGuidance}` : '') },
      { role: 'user', content: JSON.stringify({ question, scope: compiled.scope, columns, rows: shown, extremes: extremes(rows, shown, compiled.outputs) }) }
    ], 'v2_narration');
    const text = require('../harness/visible_answer').visibleAnswer(response.content).replace(/\s+/g, ' ').trim();
    if (!text) return null;
    const check = verify(text, rows, [question, ...compiled.scope], compiled.outputs);
    step('V2_NARRATION', { accepted: check.valid, ...(check.unknown.length ? { unknownNumbers: check.unknown.slice(0, 5) } : {}), ...(check.wrongRow.length ? { wrongRow: check.wrongRow.slice(0, 5) } : {}) });
    return check.valid && text.length <= 600 ? text : null;
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    step('V2_NARRATION', { accepted: false, error: error.code || 'NARRATION_FAILED' });
    return null;
  }
}

module.exports = { narrate, verify, eligible };
