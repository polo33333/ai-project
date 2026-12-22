'use strict';

const TIMEZONE = 'Asia/Ho_Chi_Minh';
const normalize = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').toLowerCase();
const error = code => Object.assign(new Error(code), { code });
function shift(date, days) {
  const parsed = new Date(date + 'T00:00:00.000Z');
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date || !Number.isInteger(days)) throw error('TEMPORAL_DATE_INVALID');
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
}
// Same day N calendar months later, clamped to the month's last day (31/01 + 1 = 28/02).
function addMonths(date, months) {
  const [year, month, day] = date.split('-').map(Number);
  const target = new Date(Date.UTC(year, month - 1 + months, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, last));
  return target.toISOString().slice(0, 10);
}
// Wall-clock reading of an instant in a timezone. The model is only ever shown this local time:
// given a UTC instant next to "Asia/Ho_Chi_Minh" it read 07:01Z as Vietnam time (7 hours behind).
function localClock(now = new Date(), timezone = TIMEZONE) {
  const parts = new Intl.DateTimeFormat('vi-VN', { timeZone: timezone, weekday: 'long', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZoneName: 'longOffset' }).formatToParts(now);
  const get = type => parts.find(part => part.type === type)?.value || '';
  const [year, month, day, time] = [get('year'), get('month'), get('day'), `${get('hour')}:${get('minute')}:${get('second')}`];
  const utcOffset = get('timeZoneName').replace(/^GMT/, '') || '+00:00';
  return { time, display: `${get('weekday')}, ngày ${day}/${month}/${year} ${time}`, date: `${year}-${month}-${day}`,
    timezone, utcOffset, weekday: get('weekday'), day, month, year };
}
const WEEKDAYS = ['Chủ Nhật', 'Thứ Hai', 'Thứ Ba', 'Thứ Tư', 'Thứ Năm', 'Thứ Sáu', 'Thứ Bảy'];
const weekdayOf = date => WEEKDAYS[new Date(date + 'T00:00:00.000Z').getUTCDay()];
// Yesterday, tomorrow and the three weeks around a date, each with its weekday, for the
// date/time tool: the model reads the weekday of another day instead of deriving it.
function calendarAround(date) {
  const day = offset => { const value = shift(date, offset); return { date: value, weekday: weekdayOf(value) }; };
  const days = {};
  for (let offset = -7; offset <= 14; offset++) { const item = day(offset); days[item.date] = item.weekday; }
  return { yesterday: day(-1), tomorrow: day(1), dayAfterTomorrow: day(2), days };
}
// Everyday wordings of the same periods, rewritten to the one the rules below know: "hqua" is
// "hôm qua", "tuần rồi" / "tuần vừa qua" is "tuần trước". A counted period ("3 tháng vừa qua") is
// another thing and stays. Works on normalize()d text; the result has another length.
const SPOKEN = [
  [/\b(?:hqua|h qua|hom wa|hwa)\b/g, 'hom qua'],
  [/\b(?:hnay|h nay|bua nay)\b/g, 'hom nay'],
  [/(?<!\d\s*)(?<!\b(?:may|cac|nhung|nhieu|vai|hai|ba|bon|viet|mien|phia|dong|tay)\s)\b(tuan|thang|quy|nam) (?:vua roi|vua qua|roi)\b/g, '$1 truoc']
];
const spoken = text => SPOKEN.reduce((value, [pattern, words]) => value.replace(pattern, words), text);

// The periods the question names relative to today, with their dates worked out here so that the
// model only copies them: { words (as written), from (inclusive), to (exclusive), exact }.
// exact: the words name the whole period; "từ tháng trước", "trước hôm nay", "quý 1 năm nay" or
// "cùng kỳ năm ngoái" use the same words for something else and are not listed at all.
function periodsOf(question, now) {
  const raw = String(question || '').normalize('NFC');
  const text = [...raw].map(char => normalize(char) || ' ').join('');
  if (text.length !== raw.length) return [];
  const { resolve } = require('../agent/tools/date_range');
  const range = (unit, offset = 0, count = 1) => { const { start, end } = resolve({ unit, offset, count, timezone: TIMEZONE }, now); return { from: start, to: end }; };
  const today = range('day').from, tomorrow = shift(today, 1);
  const units = { tuan: 'week', thang: 'month', quy: 'quarter', nam: 'year' };
  const found = [];
  const add = (match, bounds, exact = true) => {
    const start = match.index, end = start + match[0].length;
    if (found.some(item => start < item.end && end > item.start)) return;
    const before = text.slice(Math.max(0, start - 22), start), after = text.slice(end, end + 14);
    if (/\b(?:tu|truoc|sau|den|toi|qua|ke tu|cung ky|ky|dau|cuoi|giua|truoc ngay|tinh den|thu (?:\d|hai|ba|tu|nam|sau|bay)|chu nhat|(?:ngay|thang|quy|tuan)(?: thu)? \w+)\s*$/.test(before)) return found.push({ start, end });
    if (/^\s*(?:den nay|den gio|toi nay|tro di|tro ve|tro lai)\b/.test(after)) return found.push({ start, end });
    found.push({ start, end, period: { words: raw.slice(start, end), ...bounds, exact } });
  };
  const each = (pattern, handle) => { for (const match of text.matchAll(pattern)) handle(match); };
  each(/\b(?:tu )?dau (tuan|thang|quy|nam)(?: nay)?(?: (?:den|toi) (?:nay|gio|hien tai|hom nay))\b|\btu dau (tuan|thang|quy|nam)(?: nay)?\b(?! (?:truoc|ngoai|roi|sau|toi))/g,
    match => found.push({ start: match.index, end: match.index + match[0].length, period: { words: raw.slice(match.index, match.index + match[0].length), from: range(units[match[1] || match[2]]).from, to: tomorrow, exact: true } }));
  each(/\b(\d{1,4}) ngay (?:vua qua|vua roi|qua|gan day|gan nhat|tro lai day)\b/g, match => Number(match[1]) > 0 && add(match, { from: shift(today, 1 - Number(match[1])), to: tomorrow }));
  each(/\b(\d{1,4}) ngay (?:toi|sap toi|tiep theo)\b/g, match => Number(match[1]) > 0 && add(match, { from: today, to: shift(today, Number(match[1])) }));
  each(/\b(?:hom nay|hnay|h nay|bua nay|today)\b/g, match => add(match, { from: today, to: tomorrow }));
  each(/\b(?:hom qua|hqua|h qua|hom wa|hwa|yesterday)\b/g, match => add(match, { from: shift(today, -1), to: today }));
  each(/\bhom kia\b/g, match => { const back = /kìa/i.test(raw.slice(match.index, match.index + match[0].length)) ? -3 : -2; add(match, { from: shift(today, back), to: shift(today, back + 1) }); });
  each(/\b(?:ngay mai|tomorrow)\b/g, match => add(match, { from: tomorrow, to: shift(today, 2) }));
  each(/(?<!\d\s*)(?<!\b(?:may|cac|nhung|nhieu|vai|hai|ba|bon|viet|mien|phia|dong|tay)\s)\b(tuan|thang|quy|nam) (nay|truoc|ngoai|vua roi|vua qua|roi)\b/g,
    match => add(match, range(units[match[1]], match[2] === 'nay' ? 0 : -1)));
  return found.filter(item => item.period).sort((a, b) => a.start - b.start).map(item => item.period);
}

function hasExplicitScope(question) {
  const text = spoken(normalize(question));
  return /\b\d+\s*(?:ngay|days?|thang|months?|nam|years?)\b|\b\d{4}[-/]\d{1,2}\b|\b\d{1,2}\/\d{1,2}\/\d{4}\b|\b(?:nam|year)\s+\d{4}\b|\b(hien tai|hom nay|hom qua|ngay mai|thang nay|thang truoc|nam nay|nam truoc|today|yesterday|tomorrow|this month|last month)\b/.test(text);
}
// Benchmarks compare two harnesses on the same questions on different days: "tháng này" must
// mean the same month in both runs. Only measurement scripts call pinNow (scripts/bench);
// nothing in the server does, and no environment variable can switch it on.
let pinned = null;
function pinNow(value) {
  if (value === null || value === undefined) { pinned = null; return null; }
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw error('TEMPORAL_DATE_INVALID');
  pinned = date.getTime();
  return new Date(pinned);
}
const currentNow = () => (pinned === null ? new Date() : new Date(pinned));
function create(question, now = currentNow(), upcomingDays = process.env.AI_UPCOMING_WINDOW_DAYS) {
  const today = require('../agent/tools/date_range').resolve({ unit: 'day', timezone: TIMEZONE }, now).start;
  const text = spoken(normalize(question));
  const current = /\b(hien tai|hom nay|bay gio|hnay|h nay|today|currently|now)\b/.test(text);
  const due = /\b(het han|qua han|sap den han|sap het han|den han|expired|overdue|expiring|due soon)\b/.test(text);
  const soon = /\b(sap|soon|upcoming|expiring)\b/.test(text);
  const duration = [...new Set([...text.matchAll(/\b(\d+)\s*(?:ngay|days?)\b/g)].map(match => Number(match[1])))];
  const configured = Number(upcomingDays);
  const horizon = duration.length ? duration.length === 1 && duration[0] > 0 && duration[0] <= 36600 ? duration[0] : null
    : Number.isInteger(configured) && configured > 0 && configured <= 36600 ? configured : null;
  const sinceStart = text.match(/\bdau (tuan|thang|quy|nam)(?: nay)?(?: (?:den|toi) (?:nay|gio|hien tai|hom nay))\b|\btu dau (tuan|thang|quy|nam)(?: nay)?\b(?! (?:truoc|ngoai|sau|toi))/);
  const relativePeriod = Boolean(sinceStart) || /\b(hom qua|hom kia|ngay mai|yesterday|tomorrow|(?:tuan|thang|quy|nam) (?:nay|truoc)|nam ngoai|this (?:week|month|quarter|year)|last (?:week|month|quarter|year)|next \d+ days?)\b/.test(text);
  const relativeDays = duration.length > 0 && /\b(toi|tiep|qua|gan|truoc|next|last|ago)\b/.test(text);
  const explicitOnly = !current && !relativePeriod && !relativeDays && /\b\d{4}[-/]\d{1,2}|\b\d{1,2}\/\d{1,2}\/\d{4}\b|\b(?:nam|year|truoc|sau|before|after)\s+\d{4}\b/.test(text);
  const monthCount = Number(text.match(/\b(\d+)\s*(?:thang|months?)\b/)?.[1]) || null;
  const latestAvailable = /\b(gan nhat|co du lieu|du lieu san co|latest available)\b/.test(text);
  // "3 tháng tới" looks ahead from today; it is not the past window "3 tháng".
  const ahead = monthCount && /\b\d+\s*thang\s*(?:toi|tiep theo|ke tiep|sap toi|sau)\b|\bnext \d+ months?\b/.test(text);
  const monthWindow = monthCount && monthCount <= 120 && !explicitOnly && !latestAvailable && !ahead
    ? require('../agent/tools/date_range').resolve({ unit: 'month', count: monthCount }, now) : null;
  const upcomingMonths = ahead && monthCount <= 120 ? { start: today, end: addMonths(today, monthCount), count: monthCount } : null;
  const relative = current || relativePeriod || relativeDays || due && !explicitOnly || Boolean(monthWindow) || Boolean(upcomingMonths);
  const dates = new Set([today]);
  if (monthWindow) { dates.add(monthWindow.start); dates.add(monthWindow.end); }
  if (upcomingMonths) dates.add(upcomingMonths.end);
  const add = days => dates.add(shift(today, days));
  if (/\b(ngay mai|tomorrow)\b/.test(text)) { add(1); add(2); }
  if (/\b(hom qua|yesterday)\b/.test(text)) add(-1);
  if (/\bhom kia\b/.test(text)) { add(-3); add(-2); add(-1); }
  if (/\b(hom nay|today)\b/.test(text) || sinceStart) add(1);
  for (const days of duration.filter(days => days <= 36600)) {
    if (/\b(truoc|ago)\b/.test(text)) { add(-days); add(1-days); }
    else if (/\b(qua|gan|last)\b/.test(text)) { add(1-days); add(1); }
    else add(days);
  }
  if (soon && horizon) add(horizon);
  const units = { tuan: 'week', thang: 'month', quy: 'quarter', nam: 'year', week: 'week', month: 'month', quarter: 'quarter', year: 'year' };
  for (const [word, unit] of Object.entries(units)) {
    if (!new RegExp(`\\b${word}\\b`).test(text) || !relativePeriod) continue;
    const offset = new RegExp(`\\b${word} (?:truoc|ngoai)\\b|\\blast ${word}\\b`).test(text) ? -1 : 0;
    const range = require('../agent/tools/date_range').resolve({ unit, offset }, now);
    dates.add(range.start); dates.add(range.end);
  }
  // The range offered for each named period is always an accepted one.
  const periods = periodsOf(question, now);
  for (const period of periods) { dates.add(period.from); dates.add(period.to); }
  // Explicit dates remain valid alongside relative predicates. Never replace
  // an explicitly requested historical date with today's date.
  for (const match of String(question).matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) {
    const date = match[0]; try { shift(date, 0); dates.add(date); } catch {}
  }
  for (const match of String(question).matchAll(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/g)) {
    const date = `${match[3]}-${match[2].padStart(2, '0')}-${match[1].padStart(2, '0')}`;
    try { shift(date, 0); dates.add(date); } catch {}
  }
  for (const match of text.matchAll(/\b(?:nam|year|truoc|sau|before|after)\s+(\d{4})\b/g)) {
    dates.add(`${match[1]}-01-01`); dates.add(`${Number(match[1])+1}-01-01`);
  }
  for (const match of text.matchAll(/\b(\d{4})-(\d{2})(?!-\d{2})\b/g)) {
    const start = `${match[1]}-${match[2]}-01`;
    try { shift(start, 0); dates.add(start); const end = new Date(start+'T00:00:00Z'); end.setUTCMonth(end.getUTCMonth()+1); dates.add(end.toISOString().slice(0,10)); } catch {}
  }
  // Weekdays come from the backend calendar: a model working one out from a date gets it
  // wrong often enough ("ngày mai" answered with today's weekday). A question about
  // weekdays also gets the surrounding three weeks ("thứ Hai tuần sau là ngày mấy").
  const weekdayDates = new Set(dates);
  if (/\bthu (?:may|hai|ba|tu|nam|sau|bay)\b|\bchu nhat\b|\bcuoi tuan\b|\bweekday\b|\bweekend\b|\b(?:mon|tues|wednes|thurs|fri|satur|sun)day\b/.test(text)) {
    for (let offset = -7; offset <= 14; offset++) weekdayDates.add(shift(today, offset));
  }
  const weekdays = Object.fromEntries([...weekdayDates].sort().map(date => [date, weekdayOf(date)]));
  const clock = localClock(now);
  return { today, weekday: weekdayOf(today), localTime: clock.time, utcOffset: clock.utcOffset, weekdays, timezone: TIMEZONE, resolvedAt: now.toISOString(), relative,
    dateScoped: relative && (Boolean(monthWindow) || due || relativePeriod || relativeDays || /\b(hom nay|today|hom qua|yesterday|ngay mai|tomorrow)\b/.test(text)),
    // A period named relative to today ("tháng này", "tuần trước", "3 tháng", "hôm nay"); "sắp hết hạn" is not one
    // (a named business rule or the expiry date answers it).
    periodScoped: Boolean(relativePeriod || relativeDays || monthWindow || upcomingMonths || /\b(hom nay|today|hom qua|yesterday|ngay mai|tomorrow)\b/.test(text)),
    ...(monthWindow ? { monthWindow: { start: monthWindow.start, end: monthWindow.end, count: monthCount, includesCurrentMonth: true } } : {}),
    ...(upcomingMonths ? { upcomingMonths } : {}),
    ...(periods.length ? { periods } : {}),
    horizonDays: soon ? horizon : null, horizonSource: soon && horizon ? duration.length === 1 ? 'user' : 'configuration' : null,
    needsHorizon: relative && soon && !horizon, allowedDates: [...dates] };
}
// `resolvedAt` (UTC) stays in the request for code; the model sees only the local date and time.
function instruction(time) {
  const { resolvedAt, periods, ...shown } = time || {};
  const now = shown.localTime ? `Current local time: ${shown.today} ${shown.localTime} (${shown.timezone}, UTC${shown.utcOffset}). State times to the user in this local time; never present a UTC time as local time. ` : '';
  return `Authoritative backend request clock: ${JSON.stringify(shown)}. ${now}This clock is fixed for this entire request. Never infer today's date from training data, conversation history, database MAX dates, examples or metadata. For a current/relative date question use only these grounded dates. The weekday of a date is the one listed in "weekdays" for that exact date: never work a weekday out yourself, and never reuse today's weekday for another date. In dataQuery calendar offsets use {anchorDate:"today",offsetDays:N}; backend resolves today. Use the business date actually requested (expiry versus invoice/document versus service period), not a convenient unrelated date. Filtering stored future dates is a record lookup, not a forecast: use analysis=none unless the user actually requests inference/prediction or analysis. Expired means date < today; ending today belongs to the not-yet-expired group. Upcoming N calendar days means date >= today AND date < today+N. Past N calendar days includes today: date >= today-(N-1) AND date < tomorrow. NULL date is unknown, not expired. If needsHorizon=true, do not invent a window: query the expired group if requested, omit the unsupported upcoming query and backend asks for the number of days. Do not guess status IDs or exclude renewed/terminated records without verified metadata. If monthWindow is supplied, use its start inclusive/end exclusive as direct date literals on the requested business date. It represents N calendar months including the current month; disclose this range and the current partial month. Do not query all history or replace this with latest available data. For an explicit historical question retain its explicit dates.`;
}

// The clock for the steps that only plan a query: today and the rules for relative dates. The full
// text above also carries the time of day, a weekday table and rules for writing SQL, none of
// which a query contract can use (about 480 tokens on every call).
function planningInstruction(time = {}) {
  const lines = [`Backend clock, fixed for this request: today is ${time.today}${time.weekday ? ` (${time.weekday})` : ''}. Never take today's date from anywhere else.`,
    'Relative dates: N ngày tới = from today, before today+N; N ngày qua includes today = from today-(N-1), before tomorrow; N tháng = N calendar months including the current one. Expired = date before today; ending today is not expired. A NULL date is unknown, not expired. Stored future dates are looked up, not forecast.'];
  if (time.monthWindow) lines.push(`The ${time.monthWindow.count} months asked for: from ${time.monthWindow.start}, before ${time.monthWindow.end} (the current month is partial).`);
  if (time.upcomingMonths) lines.push(`The ${time.upcomingMonths.count} months ahead: from ${time.upcomingMonths.start}, before ${time.upcomingMonths.end}.`);
  if (time.horizonDays) lines.push(`"sắp" means within ${time.horizonDays} days.`);
  if (time.needsHorizon) lines.push('No length is given for "sắp": do not invent one.');
  if (time.periods?.length) lines.push(`Periods in the question, already worked out: ${time.periods.map(item => `"${item.words}" = from ${item.from}, before ${item.to}`).join('; ')}. Filter them with gte and lt on the business date using exactly these dates, evidence = the quoted words.`);
  return lines.join(' ');
}
// The clock text one model call gets.
const stageInstruction = (time, stage) => (/^v2_contract/.test(String(stage || '')) ? planningInstruction(time) : instruction(time));

function validateSql(sql, time, tables = []) {
  if (!time?.relative) return { valid: true, violations: [] };
  const violations = new Set();
  let statement;
  try { const ast = new (require('node-sql-parser').Parser)().astify(sql, { database: 'TransactSQL' }); statement = Array.isArray(ast) ? ast[0] : ast; }
  catch { return { valid: false, violations: ['TEMPORAL_SQL_UNVERIFIED'] }; }
  const key = value => String(value || '').toLowerCase();
  const walk = (node, visit) => { if (!node || typeof node !== 'object') return; visit(node); Object.values(node).forEach(value => Array.isArray(value) ? value.forEach(item => walk(item, visit)) : walk(value, visit)); };
  const sources = statement.from || [];
  const dateColumn = node => {
    let found = false;
    walk(node, ref => {
      if (ref.type !== 'column_ref') return;
      const matches = sources.filter(source => !ref.table || key(source.as || source.table) === key(ref.table));
      if (matches.length !== 1) return;
      const source = matches[0];
      const table = tables.find(table => key(table.tableName) === key(source.table) && key(table.schemaName || 'dbo') === key(source.db || 'dbo'));
      const column = table?.columns?.find(column => column.isVisible !== false && key(column.columnName || column.name) === key(ref.column));
      if (/^(date|datetime|datetime2|smalldatetime|datetimeoffset)(?:\(|$)/i.test(column?.dataType || column?.type || '')) found = true;
    }); return found;
  };
  let grounded = false;
  const monthBounds = { start: false, end: false };
  const conjuncts = node => node?.type === 'binary_expr' && node.operator === 'AND'
    ? [...conjuncts(node.left), ...conjuncts(node.right)] : node ? [node] : [];
  for (const node of conjuncts(statement.where)) {
    if (node.type === 'binary_expr' && ['OR', 'BETWEEN', 'NOT BETWEEN', 'IN', 'NOT IN'].includes(String(node.operator).toUpperCase()) && dateColumn(node)) violations.add('TEMPORAL_PREDICATE_UNVERIFIED');
    if (node.type !== 'binary_expr' || !['=', '<', '<=', '>', '>='].includes(node.operator) || !dateColumn(node)) continue;
    const leftDate = node.left?.type === 'column_ref' && dateColumn(node.left);
    const rightDate = node.right?.type === 'column_ref' && dateColumn(node.right);
    const value = leftDate ? node.right : rightDate ? node.left : null;
    let literalFound = false;
    if (value && ['single_quote_string', 'var_string', 'string'].includes(value.type) && typeof value.value === 'string') {
      const date = value.value.match(/^\d{4}-\d{2}-\d{2}$/)?.[0];
      if (date) {
        literalFound = true;
        if (time.needsHorizon && date >= time.today && (leftDate && ['>', '>='].includes(node.operator) || rightDate && ['<', '<='].includes(node.operator))) violations.add('TEMPORAL_HORIZON_REQUIRED');
        if (!time.allowedDates.includes(date)) violations.add(time.needsHorizon && date > time.today ? 'TEMPORAL_HORIZON_REQUIRED' : 'TEMPORAL_REFERENCE_MISMATCH');
        else grounded = true;
        if (time.monthWindow) {
          if (date === time.monthWindow.start && (leftDate && node.operator === '>=' || rightDate && node.operator === '<=')) monthBounds.start = true;
          if (date === time.monthWindow.end && (leftDate && node.operator === '<' || rightDate && node.operator === '>')) monthBounds.end = true;
        }
      }
    }
    if (!literalFound) violations.add('TEMPORAL_PREDICATE_UNVERIFIED');
  }
  if (time.dateScoped && !grounded) violations.add('TEMPORAL_DATE_FILTER_REQUIRED');
  if (time.monthWindow && (!monthBounds.start || !monthBounds.end)) violations.add('TEMPORAL_MONTH_WINDOW_REQUIRED');
  return { valid: violations.size === 0, violations: [...violations] };
}
module.exports = { create, instruction, planningInstruction, stageInstruction, periodsOf, validateSql, shift, TIMEZONE, hasExplicitScope, weekdayOf, calendarAround, localClock, pinNow, currentNow };
