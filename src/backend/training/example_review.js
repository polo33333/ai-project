'use strict';

// Review of example plans in the admin page: real questions of the chat log become suggestions,
// real values are replaced before anything is stored, and an example is kept only after its SQL
// ran on the source. Nothing is approved without an admin (feedback_loop.js offers the approved
// examples to the planner).
const crypto = require('node:crypto');
const learning = require('./feedback_loop');
const { parseTime } = require('./pipeline_metrics');
const catalogApi = require('../agent/pipeline/query_catalog');
const { identity } = require('../agent/pipeline/contract_normalize');

const MAX_EXAMPLES = 200, MAX_REJECTED = 500, MAX_SUGGESTIONS = 100, WINDOW_DAYS = 60;
const fail = (message, statusCode = 400, code = 'EXAMPLE_INVALID', extra = {}) => Object.assign(new Error(message), { statusCode, code, ...extra });
const clean = value => String(value ?? '').normalize('NFC').replace(/\s+/g, ' ').trim();
const fold = value => clean(value).toLocaleLowerCase('vi');
const plain = value => fold(value).normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/g, 'd');
const DATE_TYPES = new Set(['date', 'datetime', 'datetime2', 'smalldatetime', 'datetimeoffset']);
const NUMERIC = /^(bigint|int|smallint|tinyint|decimal|numeric|float|real|money|smallmoney|bit)$/;
const COMPARE = new Set(['gte', 'gt', 'lt', 'lte']);
const partsOf = contract => [contract, ...(contract.also || [])];
const sql = () => require('../services/sql_connector');
const dictionary = () => require('../services/dictionary_service');

// ── the shape of a plan ───────────────────────────────────────────────────────
// Two plans of one shape read the same tables and columns the same way; only values, labels and
// spellings of a path ("OrganizationID->MNO" and "OrganizationID->T_Organization.MNO") differ.
function shapeRef(ref, root) {
  const [head, ...rest] = String(ref || '').toLowerCase().split('->').map(item => item.trim());
  const own = `${String(root || '').toLowerCase()}.`;
  return [head.startsWith(own) ? head.slice(own.length) : head, ...rest.map(item => item.slice(item.lastIndexOf('.') + 1))].join('->');
}
function shape(contract) {
  const part = item => {
    const root = item.root || contract.root;
    return { root: String(root || '').toLowerCase(),
      m: (item.measures || []).map(measure => measure.metric ? `metric:${measure.metric}` : `${measure.aggregation}${measure.distinct ? ' distinct' : ''} ${shapeRef(measure.ref, root)}`).sort(),
      g: (item.groupBy || []).map(group => `${shapeRef(group.ref, root)}${group.grain ? `:${group.grain}` : ''}`),
      f: [...new Set((item.filters || []).map(filter => `${shapeRef(filter.ref, root)} ${filter.operator === 'in' ? 'eq' : ['period', 'gte', 'gt', 'lt', 'lte'].includes(filter.operator) ? 'range' : filter.operator}`))].sort() };
  };
  return JSON.stringify([contract.operation || 'list', part(contract), (contract.also || []).map(part).sort((a, b) => a.root.localeCompare(b.root)),
    contract.sort?.direction || null, contract.limit || null, contract.output?.chart || 'none', contract.output?.splitBy ? shapeRef(contract.output.splitBy, contract.root) : null,
    (contract.derive || []).slice().sort(), (contract.breakdowns || []).map(item => item.groupBy.map(group => shapeRef(group.ref, contract.root)))]);
}
// Every word counts here, "X" and "4G" included.
const tokens = text => new Set(fold(text).split(/[^\p{L}\p{N}]+/u).filter(Boolean));
const sameWords = (a, b) => { const left = tokens(a), right = tokens(b); return left.size === right.size && [...left].every(word => right.has(word)); };

// ── real values out ───────────────────────────────────────────────────────────
function periodWords(value) {
  const [year, month, day] = String(value).split('-');
  return day ? `ngày ${day}/${month}/${year}` : month ? `tháng ${month}/${year}` : `năm ${year}`;
}
function rangeWords(filters) {
  const words = { gte: 'từ', gt: 'sau', lt: 'trước', lte: 'đến' };
  return [...filters].sort((a, b) => Number(/^l/.test(a.operator)) - Number(/^l/.test(b.operator)))
    .map((filter, index) => `${index && filter.operator === 'lt' ? 'đến ' : ''}${words[filter.operator]} ${periodWords(filter.value)}`).join(' ');
}
// Position of a phrase as whole words.
function locate(text, phrase) {
  const source = fold(text), target = fold(phrase);
  if (!target) return -1;
  for (let at = source.indexOf(target); at >= 0; at = source.indexOf(target, at + 1)) {
    if (!/[\p{L}\p{N}]/u.test(source[at - 1] || ' ') && !/[\p{L}\p{N}]/u.test(source[at + target.length] || ' ')) return at;
  }
  return -1;
}
function swap(text, phrase, replacement) {
  let rest = clean(text), result = '', done = false;
  // Left to right, never inside what was just written ("03/12/2026" -> "ngày 03/12/2026").
  for (let at = locate(rest, phrase); at >= 0; at = locate(rest, phrase)) {
    result += rest.slice(0, at) + replacement;
    rest = rest.slice(at + clean(phrase).length);
    done = true;
  }
  return { text: result + rest, done };
}

// A question and its plan with names and codes as X, Y…, and relative dates ("hôm qua") written
// out: an example is shown on other days too. values: what was replaced, never stored.
function generalize(rawQuestion, rawContract, catalog) {
  let question = clean(rawQuestion);
  const contract = {}, letters = new Map(), values = [];
  for (const name of ['kind', 'root', 'operation', 'fields', 'measures', 'groupBy', 'filters', 'sort', 'limit', 'also', 'breakdowns', 'derive', 'output'])
    if (rawContract[name] !== undefined && !(Array.isArray(rawContract[name]) && !rawContract[name].length)) contract[name] = structuredClone(rawContract[name]);
  if (contract.output) {
    for (const name of ['chart', 'export']) if (!contract.output[name] || contract.output[name] === 'none') delete contract.output[name];
    if (!Object.keys(contract.output).length) delete contract.output;
  }
  if (rawContract.unavailable?.length) throw fail('Kế hoạch này bỏ qua một phần câu hỏi vì dữ liệu không có.');
  const letterFor = value => {
    const id = fold(value);
    if (!letters.has(id)) {
      const free = ['X', 'Y', 'Z', 'A', 'B', 'C', 'D', 'E'].find(letter => ![...letters.values()].includes(letter) && locate(question, letter) < 0);
      if (!free) throw fail('Câu hỏi có quá nhiều giá trị riêng.');
      letters.set(id, free);
    }
    return letters.get(id);
  };
  const dates = new Map();
  for (const part of partsOf(contract)) {
    for (const filter of part.filters || []) {
      if (filter.fromResult) throw fail('Câu hỏi dựa vào kết quả của lượt trước.');
      if (filter.inherited) throw fail('Câu hỏi dựa vào điều kiện của lượt trước.');
      const type = identity(filter.ref, catalog, part.root || contract.root)?.type || '';
      const asked = filter.resolvedFrom;
      delete filter.resolvedFrom; delete filter.inherited; delete filter.fromResult;
      if (['isNull', 'notNull'].includes(filter.operator) || type === 'bit') continue;
      if (DATE_TYPES.has(type)) {
        if (filter.operator === 'in' || filter.values?.length) throw fail('Câu hỏi có nhiều khoảng ngày rời nhau.');
        if (!dates.has(filter.evidence)) dates.set(filter.evidence, []);
        dates.get(filter.evidence).push(filter);
        continue;
      }
      if (NUMERIC.test(type)) {
        if (COMPARE.has(filter.operator)) continue; // "cao trên 40 mét" is a threshold, not somebody's data
        throw fail('Câu hỏi lọc theo một mã số cụ thể.');
      }
      const many = ['in', 'notIn'].includes(filter.operator);
      const list = many ? filter.values || [] : [filter.value];
      const swapped = list.map((value, index) => {
        const letter = letterFor(value);
        // The user's own words for the value, else the whole quoted phrase.
        for (const phrase of [Array.isArray(asked) ? asked[index] : index === 0 && asked, value, list.length === 1 && filter.evidence].filter(item => item !== undefined && item !== false)) {
          const result = swap(question, phrase, letter);
          if (result.done) { question = result.text; break; }
        }
        values.push(String(value));
        if (asked !== undefined && index === 0) values.push(String(asked));
        return letter;
      });
      if (many) filter.values = swapped; else filter.value = swapped[0];
      filter.evidence = many ? quoteOf(question, swapped) : swapped[0];
      for (const measure of [...(contract.measures || []), ...(contract.also || []).flatMap(item => item.measures || [])])
        if (measure.label) list.forEach((value, index) => { measure.label = swap(measure.label, value, swapped[index]).text; });
    }
  }
  for (const [evidence, filters] of dates) {
    const unique = [...new Map(filters.map(filter => [`${filter.operator} ${filter.value}`, filter])).values()];
    const single = unique.length === 1 && ['eq', 'period'].includes(unique[0].operator);
    if (!single && unique.some(filter => !COMPARE.has(filter.operator))) throw fail('Khoảng ngày của câu hỏi không rõ.');
    const words = single ? periodWords(unique[0].value) : rangeWords(unique);
    const result = swap(question, evidence, words);
    if (result.done) question = result.text.replace(/(^|\s)(ngày|tháng|năm|từ|trước) \2(?=\s)/giu, '$1$2'); // "ngày hôm qua" was more than its quote
    for (const filter of filters) filter.evidence = result.done ? words : filter.evidence;
  }
  if ([...tokens(question)].filter(word => word.length > 1 && !/\d/.test(word)).length < 2) throw fail('Câu quá ngắn, không nói rõ cần gì ngoài giá trị riêng.');
  return { question, contract, values: [...new Set(values.map(clean).filter(value => value.length > 1))] };
}
// The part of the question holding every letter of an "in" list.
function quoteOf(question, letters) {
  const spots = letters.map(letter => locate(question, letter));
  if (spots.some(at => at < 0)) return letters.join(', ');
  return question.slice(Math.min(...spots), Math.max(...spots) + 1);
}

// Text that must not be stored: a value the question was asked with, or anything that looks
// like a code, a long number or a contact.
function textsOf(question, contract) {
  const texts = [question];
  for (const part of partsOf(contract)) {
    for (const filter of part.filters || []) texts.push(filter.evidence, ...(filter.values || [filter.value]).filter(value => typeof value === 'string' && !/^\d{4}(-\d{2}){0,2}$/.test(value)));
    for (const measure of part.measures || []) texts.push(measure.label);
  }
  return texts.filter(Boolean).map(String);
}
function realValues(question, contract, known = []) {
  const found = new Set();
  for (const text of textsOf(question, contract)) {
    for (const value of known) if (locate(text, value) >= 0) found.add(clean(value));
    for (const match of text.match(/[^\s@]+@[^\s@]+\.[^\s@]+/g) || []) found.add(match);
    for (const match of text.match(/\d{5,}/g) || []) found.add(match);
    for (const match of text.match(/[\p{L}\p{N}][\p{L}\p{N}/._-]{3,}/gu) || []) if (/\d/.test(match) && /\p{L}/u.test(match) && match.length >= 5) found.add(match);
  }
  return [...found];
}

// Words the source's own metadata and ordinary questions do not use: possibly a name. Asked, not refused.
const COMMON = `ai anh bao bạn bảng ban báo biết biểu bình buổi các cả cái cần cao cấp chi chia chị chiều cho chỉ chọn chung chưa chức chứa có còn con cột cộng cũ của cụ cùng
 cuối dài danh dạng do doanh dữ dưới đã đang đánh đầu đâu đây để đến đều đi địa điểm đó đồ đối độ được em file gần gì giá giảm giới giúp giữa gồm hai hãy hàng hiện hiển hiệu hoạt hoặc hỏi hôm hơn hết hệ ít kê kèm
 kết khác khi khoảng không kiếm kỳ là lại làm lần lập lên liệt loại lớn lượng mà mã mẫu mấy mỗi một mới mua muốn nào này nay năm nên nếu ngày nghiệp ngoái ngoài người nhất nhiều nhiêu nhỏ như những nhóm nhà nhân nơi ở
 phần phải phân qua quan quý ra rồi rộng sách sản sang sau sắp sao số sử sự tạo tại tăng tất tên thấp thành tháng thay thấy thì theo thế thêm thể thị thiết thông thống thời thứ thực tỉ tỉnh tỷ tiền tính tìm tình
 to toàn tôi tới tổng trạm trạng trên trong trung trước trường trị tròn trọng trung truy từ từng tuần tự và vào vẽ vẫn về vị việc viên vừa với vùng xã phường xem xếp xuất huyện quận thành phố cho mình nhé ạ dùng đủ
 gửi tiết bên mở bản đang ghi khu nhập nghĩa in excel pdf mét km ht hệ thống bn bnh đc dc ko k ds dn nv hqua hnay bts wifi ntn vs`;
function vocabulary(tables, glossary = []) {
  const words = new Set();
  const add = text => plain(text).split(/[^a-z0-9]+/).forEach(word => word && words.add(word));
  add(COMMON);
  for (const table of tables) {
    const model = table.semanticModel || {};
    [table.displayName, table.tableDescription, table.description, model.entity, ...(model.aliases || [])].forEach(add);
    for (const column of table.columns || []) { add(column.displayName); (column.aliases || []).forEach(add); }
  }
  for (const item of glossary) { add(item.term); add(item.fullMeaning); }
  return words;
}
function unknownWords(question, words) {
  return [...new Set(clean(question).split(/[^\p{L}\p{N}]+/u).filter(word => word.length > 1 && !/\d/.test(word) && !words.has(plain(word))))];
}

// ── the plan in words ─────────────────────────────────────────────────────────
function describe(contract, catalog) {
  const label = (ref, root) => {
    if (!ref || ref === '*') return 'bản ghi';
    const known = identity(ref, catalog, root);
    const [table, column] = String(known?.column || '').split('.');
    return catalogApi.column(catalog, table, column)?.label || String(ref).split(/->|\./).pop();
  };
  const entity = name => catalogApi.table(catalog, name)?.label || name;
  const verbs = { SUM: 'Tính tổng', AVG: 'Tính trung bình', MIN: 'Lấy nhỏ nhất', MAX: 'Lấy lớn nhất' };
  const signs = { eq: '=', period: 'trong', ne: 'khác', in: 'là một trong', notIn: 'không thuộc', contains: 'chứa', gte: 'từ', gt: 'sau/trên', lt: 'trước/dưới', lte: 'đến', isNull: 'để trống', notNull: 'có giá trị' };
  const date = value => /^\d{4}(-\d{2}){0,2}$/.test(String(value)) ? String(value).split('-').reverse().join('/') : value;
  const conditions = part => (part.filters || []).map(filter => `${label(filter.ref, part.root || contract.root)} ${signs[filter.operator] || filter.operator} ${(filter.values || [filter.value]).filter(value => value !== undefined).map(date).join(', ')}`.trim());
  const roots = [...new Set(partsOf(contract).map(part => entity(part.root || contract.root)))];
  const lines = [];
  if (contract.operation === 'aggregate' || contract.measures?.length) {
    lines.push((contract.measures || []).map(measure => measure.metric ? `Chỉ tiêu ${catalogApi.metric(catalog, measure.metric)?.label || measure.metric}`
      : measure.aggregation === 'COUNT' ? `Đếm ${measure.distinct ? `${label(measure.ref, contract.root)} (không trùng)` : roots.join(', ')}` : `${verbs[measure.aggregation] || measure.aggregation} ${label(measure.ref, contract.root)}`).join('; ') || `Tổng hợp ${roots.join(', ')}`);
    if ((contract.measures || []).some(measure => measure.distinct || (measure.ref && measure.ref !== '*'))) lines.push(`Từ bảng: ${roots.join(', ')}`);
  } else lines.push(`Liệt kê ${roots.join(', ')}`);
  if (contract.groupBy?.length) lines.push(`Nhóm theo: ${contract.groupBy.map(item => `${label(item.ref, contract.root)}${item.grain ? ` (${{ day: 'ngày', month: 'tháng', year: 'năm' }[item.grain]})` : ''}`).join(', ')}`);
  const filters = [...new Set(partsOf(contract).flatMap(conditions))];
  if (filters.length) lines.push(`Lọc: ${filters.join('; ')}`);
  if (contract.sort) lines.push(`Sắp xếp ${contract.sort.direction === 'ASC' ? 'tăng dần' : 'giảm dần'}${contract.limit ? `, lấy ${contract.limit}` : ''}`);
  else if (contract.limit) lines.push(`Lấy tối đa ${contract.limit} dòng`);
  const outputs = { bar: 'biểu đồ cột', line: 'biểu đồ đường', pie: 'biểu đồ tròn' };
  if (contract.output) lines.push(`Kết quả: ${[outputs[contract.output.chart], contract.output.export && `file ${contract.output.export}`, contract.output.splitBy && `tách theo ${label(contract.output.splitBy, contract.root)}`].filter(Boolean).join(', ')}`);
  return lines;
}

// ── the source ────────────────────────────────────────────────────────────────
function sourceOf(sourceId) {
  const list = sql().dbSources, source = sourceId ? list.find(item => item.id === sourceId) : list.find(item => item.isDefault) || list[0];
  if (!source) throw fail('Không tìm thấy nguồn dữ liệu.', 404, 'SOURCE_NOT_FOUND');
  return source;
}
function tablesOf(source) { return dictionary().getGroupedTables().filter(table => table.isActive !== false && table.dbSourceId === source.id); }
// The catalog a plan needs: its tables and what they look up. Kept per call, building one reads the dictionary.
function catalogs(source, tables = tablesOf(source)) {
  const directory = tables.map(table => ({ tableName: table.tableName })), built = new Map();
  return names => {
    const wanted = [...new Set(names.filter(Boolean))], id = wanted.join('|').toLowerCase();
    if (!built.has(id)) built.set(id, catalogApi.build({ dbSourceId: source.id, tableDirectory: directory, selectedTables: wanted }));
    return built.get(id);
  };
}
const FOREIGN = /([A-Za-z_][\w]*)\.[A-Za-z_]\w*/g;
const allTables = contract => [...new Set(partsOf(contract).flatMap(part => tablesIn(contract, part)).filter(Boolean))];
function tablesIn(contract, part = contract) {
  const refs = [...(part.measures || []), ...(part.groupBy || []), ...(part.filters || [])].map(item => item.ref).concat(part === contract ? [...(contract.fields || []), contract.output?.splitBy, ...(contract.breakdowns || []).flatMap(item => item.groupBy.map(group => group.ref))] : []);
  return [part.root || contract.root, ...refs.flatMap(ref => [...String(ref || '').matchAll(FOREIGN)].map(match => match[1]))];
}

// The SQL of every part, compiled exactly as for a chat answer.
function compileAll(question, contract, catalogFor) {
  const { compile } = require('../agent/pipeline/query_compiler');
  if (!require('../agent/pipeline/contract_pipeline').validateContract(contract)) throw fail('Kế hoạch không đúng cấu trúc.', 422, 'EXAMPLE_CONTRACT_INVALID');
  if (contract.kind !== 'data' || !contract.root || contract.followup) throw fail('Chỉ lưu được kế hoạch dữ liệu của một câu hỏi đứng riêng.', 422, 'EXAMPLE_NOT_DATA');
  const missing = [...new Set(partsOf(contract).flatMap(part => part.filters || []).map(filter => clean(filter.evidence)).filter(evidence => locate(question, evidence) < 0))];
  if (missing.length) throw fail(`Câu hỏi phải còn giữ các cụm: ${missing.map(item => `“${item}”`).join(', ')}.`, 422, 'EXAMPLE_WORDS_MISSING', { missing });
  const { also, ...main } = contract;
  return [main, ...(also || []).map(part => ({ kind: 'data', operation: 'aggregate', ...part, root: part.root || contract.root }))].map(part => {
    try { return compile(part, catalogFor(tablesIn(part)), { question, today: require('../services/request_time').create(question).today }); }
    catch (error) { throw fail(error.code === 'V2_ROOT_UNKNOWN' ? `Nguồn này không có bảng ${part.root}.` : `Kế hoạch không còn khớp với danh mục dữ liệu (${error.code || 'lỗi biên dịch'}).`, 422, 'EXAMPLE_NOT_COMPILED', { reason: error.code || null }); }
  });
}
// Conditions the backend adds from the question's words ("sắp hết hạn"); the plan itself does not show them.
function rulesOf(compiled, catalogFor) {
  const names = [...new Set(compiled.flatMap(item => (item.namedRules || []).map(id => catalogApi.table(catalogFor([item.root]), item.root)?.rules?.find(rule => rule.id === id)?.label || id)))];
  return names.length ? [`Hệ thống tự thêm điều kiện: ${names.join(', ')}`] : [];
}
async function testRun(sourceId, question, contract, { signal = null } = {}) {
  const source = sourceOf(sourceId);
  const compiled = compileAll(clean(question), contract, catalogs(source));
  const parts = [];
  for (const item of compiled) {
    let rows;
    try { rows = await sql().executeSqlQuery(item.sql, source.id, signal); }
    catch (error) { throw fail(`Nguồn SQL từ chối hoặc không phản hồi (${error.code || 'lỗi SQL'}).`, 502, 'EXAMPLE_SQL_FAILED'); }
    parts.push({ table: item.root, sql: item.sql, rowCount: rows.length, rows: rows.slice(0, 5) });
  }
  return { ok: true, parts };
}

// ── turns of the chat log ─────────────────────────────────────────────────────
async function loadTurns({ days = WINDOW_DAYS, now = Date.now() } = {}) {
  const storage = require('../storage');
  let rows;
  if (!storage.enabled()) rows = require('../services/logger_service').chatHistory.map(record => ({ id: record.id, question: record.question, reply: record.replyText, timestamp: record.timestamp,
    status: record.status, model: record.modelName, session: record.requestPayload?.sessionId, source: record.requestPayload?.contextSelection?.dbSourceId || null, diagnostics: record.requestPayload?.diagnostics || {} }));
  else rows = (await storage.getPool().query(`SELECT id, payload->>'question' AS question, left(payload->>'replyText',600) AS reply, payload->>'timestamp' AS timestamp, payload->>'status' AS status,
      payload->>'modelName' AS model, payload#>>'{requestPayload,sessionId}' AS session, payload#>>'{requestPayload,contextSelection,dbSourceId}' AS source,
      jsonb_build_object('v2Contract',payload#>'{requestPayload,diagnostics,v2Contract}','completionStatus',payload#>'{requestPayload,diagnostics,completionStatus}',
        'steps',(SELECT jsonb_agg(jsonb_build_object('type',step->'type','ids',step->'ids')) FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof(payload#>'{requestPayload,diagnostics,steps}')='array' THEN payload#>'{requestPayload,diagnostics,steps}' ELSE '[]'::jsonb END) step
          WHERE step->>'type' IN ('V2_EXAMPLES','V2_CONTRACT_REJECTED','V2_FALLBACK'))) AS diagnostics
    FROM app.chat_runs WHERE payload#>>'{requestPayload,diagnostics,v2Contract,kind}'='data' OR payload#>'{requestPayload,diagnostics,steps}' @> '[{"type":"V2_EXAMPLES"}]'
    ORDER BY ordinal LIMIT 5000`)).rows;
  return rows.map(row => {
    const steps = row.diagnostics.steps || [];
    return { id: row.id, question: clean(row.question), reply: String(row.reply || '').slice(0, 600), at: parseTime(row.timestamp)?.getTime() || 0, model: row.model || '', session: String(row.session || ''), source: row.source,
      contract: row.diagnostics.v2Contract || null, ok: row.status === 'SUCCESS' && (row.diagnostics.completionStatus || 'SUCCESS') === 'SUCCESS',
      repaired: steps.some(step => step.type === 'V2_CONTRACT_REJECTED'), examples: steps.filter(step => step.type === 'V2_EXAMPLES').flatMap(step => step.ids || []) };
  }).filter(row => row.at >= now - days * 86400000 && !row.session.startsWith('eval-'));
}

function usage(turns, ratings) {
  const stats = new Map();
  for (const turn of turns) for (const id of new Set(turn.examples)) {
    const item = stats.get(id) || stats.set(id, { used: 0, repaired: 0, failed: 0, disliked: 0, lastAt: null }).get(id);
    item.used++;
    if (turn.repaired) item.repaired++;
    if (!turn.ok) item.failed++;
    if (ratings.get(turn.id) === 'bad') item.disliked++;
    item.lastAt = new Date(Math.max(turn.at, item.lastAt ? Date.parse(item.lastAt) : 0)).toISOString();
  }
  return stats;
}
function ratingsOf(feedback) {
  return new Map(feedback.map(item => [item.auditId, item.reviewStatus === 'approved' ? 'good' : item.reviewStatus === 'needs_review' || item.rating === 'dislike' ? 'bad' : item.rating === 'like' ? 'good' : null]));
}

// Turns of this source grouped by plan shape and similar wording, most useful first.
function suggest(source, turns, ratings, { tables = tablesOf(source), glossary = [] } = {}) {
  const names = new Set(tables.map(table => table.tableName.toLowerCase()));
  const catalogFor = catalogs(source, tables), words = vocabulary(tables, glossary);
  const groups = [];
  for (const turn of turns) {
    const contract = turn.contract;
    if (contract?.kind !== 'data' || contract.followup || !contract.root || !turn.question) continue;
    // Older turns do not name their source: the plan's tables tell it.
    if (turn.source ? turn.source !== source.id : !partsOf(contract).every(part => names.has(String(part.root || contract.root).toLowerCase()))) continue;
    const form = shape(contract);
    const group = groups.find(item => item.form === form && learning.similarity(item.turns[0].question, turn.question) >= 0.5);
    if (group) group.turns.push(turn); else groups.push({ form, turns: [turn] });
  }
  const examples = source.learnedExamples || [], rejected = source.learnedReview?.rejected || [];
  const result = [];
  for (const group of groups) {
    const rated = kind => group.turns.filter(turn => ratings.get(turn.id) === kind).length;
    const best = group.turns.find(turn => turn.ok && ratings.get(turn.id) === 'good') || group.turns.find(turn => turn.ok && ratings.get(turn.id) !== 'bad') || null;
    const shown = best || group.turns[0];
    const item = { id: null, question: shown.question, asked: group.turns.length, liked: rated('good'), disliked: rated('bad'), repaired: group.turns.filter(turn => turn.repaired).length,
      lastAt: new Date(Math.max(...group.turns.map(turn => turn.at))).toISOString(), variants: [...new Set(group.turns.map(turn => turn.question))].slice(0, 4), reply: shown.reply, auditId: shown.id, eligible: false, reason: '', plan: [], unknownWords: [] };
    let contract = null, values = [];
    try {
      const catalog = catalogFor(allTables(shown.contract));
      item.plan = describe(shown.contract, catalog);
      const general = generalize(shown.question, shown.contract, catalog);
      ({ contract, values } = general);
      item.question = general.question; item.plan = describe(contract, catalog);
      // Every value the group asked with, so an edited question cannot bring one back.
      for (const turn of group.turns) for (const part of partsOf(turn.contract)) for (const filter of part.filters || [])
        for (const value of filter.values || [filter.value]) if (typeof value === 'string' && value.length > 1 && !/^\d{4}(-\d{2}){0,2}$/.test(value)) values.push(clean(value));
      values = [...new Set(values)];
      if (!best) throw fail(rated('bad') ? 'Câu trả lời bị chê, kế hoạch này chưa đúng.' : 'Chưa có lượt nào trả lời thành công.');
      const left = realValues(item.question, contract, values);
      if (left.length) throw fail(`Còn giá trị thật: ${left.join(', ')}.`);
      item.plan.push(...rulesOf(compileAll(item.question, contract, catalogFor), catalogFor));
      item.eligible = true;
    } catch (error) { item.reason = error.statusCode ? error.message : 'Kế hoạch không đọc được với danh mục hiện tại.'; }
    if (examples.some(example => shape(example.contract) === group.form && learning.similarity(example.question, item.question) >= 0.75)) continue; // already covered
    const safe = safeWords(item.question, words);
    if (rejected.some(entry => entry.shape === hash(group.form) && (entry.question === safe || learning.similarity(entry.question, safe) >= 0.6))) continue;
    item.unknownWords = unknownWords(item.question, words);
    item.id = hash(`${source.id}\n${group.form}\n${item.question}`).slice(0, 16);
    result.push({ item, contract, values, safe, form: group.form, score: item.asked + 2 * item.repaired + 3 * item.disliked + 2 * item.liked });
  }
  // "chi tiết X" was planned over several tables: a person has to know which one is meant.
  for (const { item } of result) item.otherPlans = result.filter(other => other.item !== item && sameWords(other.item.question, item.question)).length;
  return result.sort((a, b) => Number(b.item.eligible) - Number(a.item.eligible) || b.score - a.score || b.item.lastAt.localeCompare(a.item.lastAt));
}
// What a dismissed question leaves behind: ordinary words only, no name.
const safeWords = (question, words) => [...tokens(question)].filter(word => !/\d/.test(word) && (word.length === 1 || words.has(plain(word)))).join(' ');
const hash = text => crypto.createHash('sha256').update(text).digest('hex');

// ── what the page calls ───────────────────────────────────────────────────────
const revisionOf = source => source.learnedReview?.revision || 0;
function glossary() { try { return dictionary().getGlossary() || []; } catch { return []; } }
async function context(sourceId) {
  const source = sourceOf(sourceId), turns = await loadTurns();
  const ratings = ratingsOf(require('../services/logger_service').chatFeedback || []);
  return { source, turns, ratings };
}
async function overview(sourceId) {
  const { source, turns, ratings } = await context(sourceId);
  const tables = tablesOf(source), catalogFor = catalogs(source, tables), stats = usage(turns, ratings);
  const suggestions = suggest(source, turns, ratings, { tables, glossary: glossary() });
  const active = (source.learnedExamples || []).map(example => {
    let plan = [], works = true;
    try { plan = describe(example.contract, catalogFor(allTables(example.contract))); plan.push(...rulesOf(compileAll(example.question, example.contract, catalogFor), catalogFor)); } catch { works = false; }
    return { id: example.id, question: example.question, plan, works, disabled: example.disabled === true, approvedAt: example.approvedAt || null, approvedBy: example.approvedBy || null,
      usage: stats.get(example.id) || { used: 0, repaired: 0, failed: 0, disliked: 0, lastAt: null } };
  });
  return { sources: sql().dbSources.map(item => ({ id: item.id, name: item.dbName || item.name || item.id, isDefault: item.isDefault === true, count: (item.learnedExamples || []).length })),
    sourceId: source.id, revision: revisionOf(source), days: WINDOW_DAYS, limit: MAX_EXAMPLES, total: suggestions.length, suggestions: suggestions.slice(0, MAX_SUGGESTIONS).map(({ item }) => item), examples: active };
}

function requireAdmin(account) { if (account?.role !== 'admin') throw fail('Cần quyền quản trị.', 403, 'EXAMPLE_ADMIN_REQUIRED'); }
// Two admins on one list: the second save is refused, not written over the first.
function change(source, expectedRevision, account, apply) {
  if (expectedRevision !== revisionOf(source)) throw fail('Danh sách mẫu đã thay đổi. Hãy tải lại rồi làm lại.', 409, 'EXAMPLE_REVISION_CONFLICT');
  const next = apply({ examples: structuredClone(source.learnedExamples || []), rejected: structuredClone(source.learnedReview?.rejected || []) });
  source.learnedExamples = next.examples;
  source.learnedReview = { revision: revisionOf(source) + 1, rejected: next.rejected.slice(-MAX_REJECTED), updatedAt: new Date().toISOString(), updatedBy: account.id || null };
  sql().persist();
  return revisionOf(source);
}
function assertNew(source, question, contract) {
  const twin = (source.learnedExamples || []).find(example => sameWords(example.question, question));
  if (twin) throw fail(shape(twin.contract) === shape(contract) ? `Đã có mẫu này${twin.disabled ? ' (đang tắt)' : ''}: “${twin.question}”.` : `Mâu thuẫn với mẫu “${twin.question}”: cùng câu hỏi nhưng khác kế hoạch. Hãy xóa mẫu đó trước.`, 409, 'EXAMPLE_DUPLICATE', { exampleId: twin.id });
  if ((source.learnedExamples || []).length >= MAX_EXAMPLES) throw fail(`Đã đủ ${MAX_EXAMPLES} mẫu. Hãy xóa bớt mẫu ít dùng.`, 409, 'EXAMPLE_LIMIT');
}
function assertClean(question, contract, values, words, confirmWords) {
  if (!question || question.length > 300) throw fail('Câu hỏi phải có từ 1 đến 300 ký tự.');
  const left = realValues(question, contract, values);
  if (left.length) throw fail(`Còn giá trị thật: ${left.join(', ')}. Hãy thay bằng X.`, 422, 'EXAMPLE_REAL_VALUES', { values: left });
  const unknown = unknownWords(question, words);
  if (unknown.length && confirmWords !== true) throw fail(`Hãy kiểm tra các từ này có phải tên riêng không: ${unknown.join(', ')}.`, 422, 'EXAMPLE_UNKNOWN_WORDS', { words: unknown });
}
async function pick(body) {
  const { source, turns, ratings } = await context(body.sourceId);
  const found = suggest(source, turns, ratings, { glossary: glossary() }).find(({ item }) => item.id === body.id);
  if (!found) throw fail('Gợi ý này không còn. Hãy tải lại.', 404, 'EXAMPLE_SUGGESTION_GONE');
  return { source, found, question: clean(body.question ?? found.item.question) };
}
async function preview(body, account, options) {
  requireAdmin(account);
  if (body.exampleId) {
    const source = sourceOf(body.sourceId), example = (source.learnedExamples || []).find(item => item.id === body.exampleId);
    if (!example) throw fail('Không tìm thấy mẫu.', 404, 'EXAMPLE_NOT_FOUND');
    return testRun(source.id, example.question, example.contract, options);
  }
  const { source, found, question } = await pick(body);
  if (!found.item.eligible) throw fail(found.item.reason, 422, 'EXAMPLE_NOT_ELIGIBLE');
  return testRun(source.id, question, found.contract, options);
}
async function approve(body, account, options) {
  requireAdmin(account);
  const { source, found, question } = await pick(body);
  if (!found.item.eligible) throw fail(found.item.reason, 422, 'EXAMPLE_NOT_ELIGIBLE');
  assertClean(question, found.contract, found.values, vocabulary(tablesOf(source), glossary()), body.confirmWords);
  assertNew(source, question, found.contract);
  if (body.expectedRevision !== revisionOf(source)) throw fail('Danh sách mẫu đã thay đổi. Hãy tải lại rồi làm lại.', 409, 'EXAMPLE_REVISION_CONFLICT');
  await testRun(source.id, question, found.contract, options); // approval never relies on an earlier test
  const id = `learn-${hash(`${fold(question)}\n${shape(found.contract)}`).slice(0, 10)}`;
  const revision = change(source, body.expectedRevision, account, state => ({ ...state, examples: [...state.examples,
    { id, question, contract: structuredClone(found.contract), sourceAuditId: found.item.auditId, approvedAt: new Date().toISOString(), approvedBy: account.id || null }] }));
  return { id, revision };
}
async function reject(body, account) {
  requireAdmin(account);
  const { source, found } = await pick(body);
  return { revision: change(source, body.expectedRevision, account, state => ({ ...state, rejected: [...state.rejected, { shape: hash(found.form), question: found.safe, at: new Date().toISOString(), by: account.id || null }] })) };
}
function update(body, account) {
  requireAdmin(account);
  const source = sourceOf(body.sourceId);
  if (!['enable', 'disable', 'delete'].includes(body.action)) throw fail('Thao tác không hợp lệ.');
  if (!(source.learnedExamples || []).some(item => item.id === body.exampleId)) throw fail('Không tìm thấy mẫu.', 404, 'EXAMPLE_NOT_FOUND');
  return { revision: change(source, body.expectedRevision, account, state => ({ ...state, examples: body.action === 'delete' ? state.examples.filter(item => item.id !== body.exampleId)
    : state.examples.map(item => item.id !== body.exampleId ? item : body.action === 'disable' ? { ...item, disabled: true } : (({ disabled, ...rest }) => rest)(item)) })) };
}

// Moving examples to another server: questions and plans only, no account, no audit id.
const FORMAT = 'knowledgehub-examples/1';
function exportExamples(sourceId, account) {
  requireAdmin(account);
  const source = sourceOf(sourceId);
  return { format: FORMAT, source: source.dbName || source.name || '', exportedAt: new Date().toISOString(),
    examples: (source.learnedExamples || []).filter(item => !item.disabled).map(({ id, question, contract }) => ({ id, question, contract })) };
}
async function importExamples(body, account, options) {
  requireAdmin(account);
  const file = body.file, source = sourceOf(body.sourceId);
  // Also the file of scripts/learn_from_feedback.js (accepted drafts).
  const items = file?.format === FORMAT && Array.isArray(file.examples) ? file.examples
    : Array.isArray(file?.drafts) ? file.drafts.filter(item => item.accept === true && item.example).map(item => ({ id: item.id, ...item.example })) : null;
  if (!items) throw fail('File không phải là file mẫu kế hoạch.', 422, 'EXAMPLE_FILE_INVALID');
  if (items.length > MAX_EXAMPLES) throw fail(`File có quá ${MAX_EXAMPLES} mẫu.`, 422, 'EXAMPLE_FILE_TOO_LARGE');
  if (body.expectedRevision !== revisionOf(source)) throw fail('Danh sách mẫu đã thay đổi. Hãy tải lại rồi làm lại.', 409, 'EXAMPLE_REVISION_CONFLICT');
  const words = vocabulary(tablesOf(source), glossary()), accepted = [], skipped = [], unsure = new Set();
  const checked = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (next < items.length) {
      const index = next++, item = items[index], question = clean(item?.question);
      try {
        if (!item?.contract || typeof item.contract !== 'object') throw fail('Thiếu kế hoạch.');
        if (!require('../agent/pipeline/contract_pipeline').validateContract(item.contract)) throw fail('Kế hoạch không đúng cấu trúc.');
        assertClean(question, item.contract, [], words, true);
        unknownWords(question, words).forEach(word => unsure.add(word));
        assertNew(source, question, item.contract);
        await testRun(source.id, question, item.contract, options);
        checked[index] = { question, contract: structuredClone(item.contract) };
      } catch (error) {
        if (error.code === 'EXAMPLE_SQL_FAILED') throw error; // the source is down: nothing is decided about the file
        checked[index] = { question: question.slice(0, 120), reason: error.statusCode ? error.message : 'Mẫu không đọc được.' };
      }
    }
  }));
  for (const item of checked) {
    if (item.reason) { skipped.push(item); continue; }
    if (accepted.some(other => sameWords(other.question, item.question))) { skipped.push({ question: item.question, reason: 'Trùng câu hỏi trong file.' }); continue; }
    if ((source.learnedExamples || []).length + accepted.length >= MAX_EXAMPLES) { skipped.push({ question: item.question, reason: `Đã đủ ${MAX_EXAMPLES} mẫu.` }); continue; }
    accepted.push(item);
  }
  if (unsure.size && accepted.length && body.confirmWords !== true) throw fail(`Hãy kiểm tra các từ này có phải tên riêng không: ${[...unsure].join(', ')}.`, 422, 'EXAMPLE_UNKNOWN_WORDS', { words: [...unsure] });
  const at = new Date().toISOString();
  const revision = accepted.length ? change(source, body.expectedRevision, account, state => ({ ...state, examples: [...state.examples, ...accepted.map(({ question, contract }) => ({
    id: `learn-${hash(`${fold(question)}\n${shape(contract)}`).slice(0, 10)}`, question, contract, sourceAuditId: null, approvedAt: at, approvedBy: account.id || null, imported: true }))] })) : revisionOf(source);
  return { added: accepted.length, skipped, revision };
}

async function handle(req, res, pathname, account, readBody, send) {
  if (pathname !== '/api/governance/examples' && !pathname.startsWith('/api/governance/examples/')) return false;
  const action = pathname.slice('/api/governance/examples'.length + 1), url = new URL(req.url, 'http://localhost');
  try {
    requireAdmin(account);
    if (req.method === 'GET' && !action) { send(200, await overview(url.searchParams.get('sourceId'))); return true; }
    if (req.method === 'GET' && action === 'export') { send(200, exportExamples(url.searchParams.get('sourceId'), account)); return true; }
    const run = { test: preview, approve, reject, update, import: importExamples }[action];
    if (!run || req.method !== 'POST') throw fail('Method not allowed', 405);
    send(200, await run(await readBody(req), account));
  } catch (error) {
    if (!error.statusCode) { console.error('[Examples]', error.code || error.message); send(500, { code: 'EXAMPLE_FAILED', message: 'Không xử lý được yêu cầu. Hãy thử lại.' }); }
    else send(error.statusCode, { code: error.code, message: error.message, ...(error.values ? { values: error.values } : {}), ...(error.words ? { words: error.words } : {}) });
  }
  return true;
}

module.exports = { shape, generalize, realValues, unknownWords, vocabulary, describe, suggest, usage, ratingsOf, loadTurns, overview, preview, approve, reject, update, exportExamples, importExamples, testRun, handle };
