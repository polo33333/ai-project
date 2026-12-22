'use strict';

function ensureDownloadLink(text, downloadUrl) {
  let reply = String(text || '').trim();
  const url = String(downloadUrl || '').trim();
  if (!url) return reply;
  const escapedUrl = url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Collapse a malformed outer Markdown link around an already valid export link.
  const nestedLinkPattern = new RegExp(`\\[(\\[[^\\]]+\\]\\(\\s*${escapedUrl}\\s*\\))\\]\\([^\\n)]*\\)`, 'i');
  reply = reply.replace(nestedLinkPattern, '$1');
  if (new RegExp(`\\[[^\\]]+\\]\\(\\s*${escapedUrl}\\s*\\)`, 'i').test(reply)) return reply;
  const link = `[Tải file tại đây](${url})`;
  const codeUrlPattern = new RegExp('`' + escapedUrl + '`', 'i');
  if (codeUrlPattern.test(reply)) return reply.replace(codeUrlPattern, link);
  const plainUrlPattern = new RegExp(escapedUrl, 'i');
  if (plainUrlPattern.test(reply)) return reply.replace(plainUrlPattern, link);
  return `${reply}\n\n${link}.`.trim();
}

function formatDisplayDate(value) {
  const text = value instanceof Date ? value.toISOString() : String(value);
  const match = text.match(/^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/);
  if (!match) return text;
  const [, year, month, day, hour, minute, second] = match;
  const date = `${day}/${month}/${year}`;
  if (hour === undefined || (hour === '00' && minute === '00' && second === '00')) return date;
  return `${date} ${hour}:${minute}:${second}`;
}

// A cell as the reader sees it ("—" for empty, dates dd/mm/yyyy); markdownCell also escapes it for a table row.
function plainCell(value, unit) {
  if (value === undefined) return 'Chưa truy vấn';
  if (value === null || value === '') return '—';
  return unit && typeof value === 'number' && Number.isFinite(value)
    ? new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 20 }).format(value) : formatDisplayDate(value);
}
const escapeCell = text => String(text).replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');
function markdownCell(value, unit) {
  return escapeCell(plainCell(value, unit));
}

function ageRankingConclusion(sqlCall, rows) {
  const ranking=sqlCall.result?.ranking;
  // Only the validated semantic compiler can bind a conclusion to this execution.
  if(!ranking || ranking.sql!==(sqlCall.result.sql || sqlCall.args?.sql)
    || !['youngest','oldest'].includes(ranking.kind) || !ranking.identityColumns?.length) return '';
  const dates=rows.map(row=>row[ranking.column]);
  if(dates.some(value=>value===null||value===undefined||value==='')
    || new Set(dates.map(value=>new Date(value).getTime())).size!==1
    || !Number.isFinite(new Date(dates[0]).getTime())) return '';
  if(rows.some(row=>ranking.identityColumns.some(column=>row[column]===undefined)))return '';
  const identities=rows.slice(0,10).map(row=>ranking.identityColumns.map(column=>row[column])
    .filter(value=>value!==null&&value!=='').map(value=>markdownCell(value)).join(' · '));
  if(identities.some(value=>!value))return '';
  const date=markdownCell(dates[0]), adjective=ranking.kind==='youngest'?'trẻ nhất':'lớn tuổi nhất';
  let text=`**${identities.join('**, **')}** ${rows.length>1?'đồng hạng ':''}${adjective} trong các hồ sơ có ngày sinh được ghi nhận, cùng phạm vi tra cứu. ${rows.length>1?'Ngày sinh chung':'Ngày sinh'}: **${date}**.`;
  text+='\n\nHồ sơ thiếu ngày sinh không được xét; chưa thể kết luận cho toàn bộ danh sách nếu còn thiếu dữ liệu này.';
  const birth=new Date(dates[0]), now=new Date();
  let age=now.getUTCFullYear()-birth.getUTCFullYear();
  if(now.getUTCMonth()<birth.getUTCMonth() || (now.getUTCMonth()===birth.getUTCMonth()&&now.getUTCDate()<birth.getUTCDate()))age--;
  if(birth>now || (ranking.subject==='employee'&&age<16))text+='\n\n**Cần kiểm tra dữ liệu:** ngày sinh này có dấu hiệu bất thường'+(ranking.subject==='employee'?' đối với hồ sơ nhân viên':'')+'. Kết quả trên phản ánh dữ liệu hiện có, cần xác minh trước khi kết luận chính thức.';
  if(rows.length>=100)text+='\n\nKết quả đạt giới hạn 100 hồ sơ; có thể còn người đồng hạng chưa được trả về.';
  return text;
}

// "Số trạm BTS" → "số trạm BTS" inside a sentence; an acronym ("BTS …") keeps its case.
function lowerFirst(text) {
  const value = String(text || '');
  return /^\p{Lu}[\p{Ll}\s]/u.test(value) ? value.charAt(0).toLocaleLowerCase('vi') + value.slice(1) : value;
}

// A column holding an internal record id, by its label ("ID trạm BTS", "id") or raw name ("BTSStationID").
// Business codes ("Mã trạm", "Số giấy phép") are not ids.
function isTechnicalId(column, label) {
  const name = String(label || column || '').trim();
  return /^id(\s|$)/i.test(name) || /^[A-Za-z0-9_]*[a-z0-9_]ID$/.test(String(column || '').trim()) || /^[A-Za-z0-9_]*[a-z0-9_]ID$/.test(name);
}
// The question names an id itself ("cho tôi ID", "mã id"): ids stay visible.
function asksForIdentifiers(question) {
  return /(^|[^\p{L}\p{N}])id($|[^\p{L}\p{N}])/iu.test(String(question || ''));
}

// The columns a result table shows: internal record ids ("ID điểm wifi", "WifiID") mean nothing to the reader
// and are left out, unless the question asks for them (showIdentifiers) or they are the only columns.
// The rows keep them: follow-ups and record buttons still use them. At most 10 columns (100 when wide).
function tableColumns(rows, displayNames = {}, { showIdentifiers = false, wide = false } = {}) {
  const resultColumns = [...new Set(rows.flatMap(row => Object.keys(row || {})))];
  const technical = resultColumns.filter(column => !showIdentifiers && isTechnicalId(column, displayNames[column]));
  const all = technical.length < resultColumns.length ? resultColumns.filter(column => !technical.includes(column)) : resultColumns;
  return { all, shown: all.slice(0, wide ? 100 : 10), resultColumns, technical };
}
// One cell's text: money/units through money_display, measures without a unit with thousands separators.
function cellText(result, column, value, displayNames = {}, numberColumns = []) {
  const unit = result?.units?.[column];
  return !unit && numberColumns.includes(column) && typeof value === 'number' && Number.isFinite(value)
    ? new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 2 }).format(value)
    : plainCell(require('./money_display').format(value, `${column} ${displayNames[column] || ''}`, unit), unit);
}
// Rows a reply table shows; the rest are counted ("Hiển thị 10/47 kết quả.") and can be paged by the client.
const PAGE_ROWS = 10;

function buildSqlRowsFallbackReply(sqlCall, displayNames = {}, options = {}) {
  displayNames = { ...displayNames, ...sqlCall?.result?.displayNames };
  const rows = Array.isArray(sqlCall?.result?.rows) ? sqlCall.result.rows : [];
  if (!rows.length) return 'Không tìm thấy dữ liệu phù hợp.';

  let groups = null;
  if (options.resultGroupBy?.length) {
    groups = require('./result_grouping').partition(sqlCall, options.resultGroupBy, displayNames);
    if (!groups) return 'Đã lấy được dữ liệu nhưng chưa xác định được cột để tách nhóm theo yêu cầu; chưa thể trình bày các nhóm riêng biệt.';
  }

  const { all: allColumns, shown: columns, resultColumns, technical } = tableColumns(rows, displayNames, { showIdentifiers: options.showIdentifiers, wide: Boolean(options.forceTable || groups) });
  const columnNotice = allColumns.length > columns.length
    ? `\n\nHiển thị ${columns.length}/${allColumns.length} trường kết quả.` : '';
  const scopeNotice = sqlCall?.result?.hasMore || sqlCall?.result?.truncated
    ? '\n\nNguồn trả về một phần dữ liệu; bảng này chưa bao phủ toàn bộ phạm vi yêu cầu.' : '';
  const usableLabel = value => typeof value === 'string' && value.trim() && !/^[-—–]+$/.test(value.trim());
  const labels = columns.map((column, index) => {
    const name = usableLabel(displayNames[column]) ? displayNames[column].trim()
      : usableLabel(column) ? column : `Giá trị kết quả ${index + 1}`;
    return `${name}${sqlCall?.result?.units?.[column] ? ` (${sqlCall.result.units[column]})` : ''}`;
  });
  const uniqueLabels = labels.map((label, index) => labels.indexOf(label) === index ? label : `${label} (${columns[index]})`);
  // options.numberColumns: measures without a unit, still shown with thousands separators.
  const valueCell = (column, value) => escapeCell(cellText(sqlCall.result, column, value, displayNames, options.numberColumns || []));
  const fieldLabels=uniqueLabels.filter(label=>!/(?:^id$|ID$)/.test(label)).slice(0,4);
  let introduction=`Đã tra cứu được **${rows.length}** bản ghi phù hợp với yêu cầu.`;
  if(fieldLabels.length)introduction+=' Thông tin gồm '+fieldLabels.map(label=>`**${markdownCell(label)}**`).join(', ')+'.';
  let orderingNotice='', orderBy=[];
  try {
    const sql=sqlCall.result?.sql || sqlCall.args?.sql;
    if(sql) {
      const ast=new(require('node-sql-parser/build/transactsql').Parser)().astify(sql);
      if(!Array.isArray(ast)) {
        orderBy=(ast.orderby || []).filter(item=>item.expr?.type==='column_ref')
          .map(item=>({ column:item.expr.column, label:displayNames[item.expr.column] || item.expr.column, desc:item.type==='DESC' }));
        const ordered=orderBy.map(item=>`**${markdownCell(item.label)} ${item.desc?'giảm dần':'tăng dần'}**`);
        if(ordered.length)orderingNotice='\n\nThứ tự truy vấn: '+ordered.join(', ')+'.';
      }
    }
  } catch { /* Never infer ordering from prose when SQL cannot be inspected. */ }
  const rankingConclusion=ageRankingConclusion(sqlCall, rows);
  const spoken = options.scope || { subject: '', rest: '', after: () => '' };
  if(rankingConclusion) { introduction=rankingConclusion; orderingNotice=''; }
  // options.natural: the answer opens with what was found, in a sentence, and the
  // table's own header names the fields. options.scope: the conditions in words (pipeline/scope_words.js); options.title: what a breakdown shows.
  else if(options.natural) {
    // Only an order on a shown number column is worth saying ("xếp theo số trạm từ cao xuống thấp"); an
    // alphabetical order, or one on a column the table does not show, is not.
    const numeric=column=>columns.includes(column) && rows.every(row=>row[column]===null || typeof row[column]==='number');
    const order=orderBy.filter(item=>numeric(item.column)).map(item=>`${lowerFirst(item.label)} ${item.desc?'từ cao xuống thấp':'từ thấp lên cao'}`).join(', ');
    introduction=options.title ? `${options.title}${order ? `, xếp theo ${order}` : ''}:`
      : `${spoken.subject ? `**${spoken.subject}** có` : 'Có'} **${rows.length}** kết quả${spoken.rest}${order ? `, xếp theo ${order}` : ''}:`;
    orderingNotice='';
  }
  const missing=columns.map((column,index)=>({label:uniqueLabels[index],count:rows.filter(row=>row[column]===null || row[column]==='').length}))
    .filter(item=>item.count>0).slice(0,2);
  const missingNotice=missing.length ? '\n\nTrong các dòng trả về, dữ liệu còn thiếu ở '+missing.map(item=>`**${markdownCell(item.label)}** (${item.count}/${rows.length} dòng)`).join(', ')+'.' : '';
  // total: how many rows there are of this kind, when that is known to be more than the rows returned.
  const table = (tableRows, total = tableRows.length) => {
    const shown = tableRows.slice(0, PAGE_ROWS);
    const header = `| ${uniqueLabels.map(markdownCell).join(' | ')} |`;
    const separator = `| ${columns.map(() => '---').join(' | ')} |`;
    const body = shown.map(row => `| ${columns.map(column => valueCell(column, row?.[column])).join(' | ')} |`).join('\n');
    const remainder = total > shown.length ? `\n\nHiển thị ${shown.length}/${total} kết quả.` : '';
    return `${header}\n${separator}\n${body}${remainder}`;
  };
  // One introduction for all rows, then a heading and a table per group.
  if (groups) {
    const groupLabel = options.resultGroupBy.map(field => `**${markdownCell(displayNames[field] || field)}**`).join(', ');
    const heading = values => values.map(value => markdownCell(value == null || value === '' ? 'Chưa xác định' : value)).join(' · ');
    if (options.natural) {
      // options.groupTotals: [{ values, count }] counted over every matching record. Without them, a list that was
      // cut says nothing of how large its groups are: the rows returned are only the first ones.
      const totals = options.groupTotals, number = value => new Intl.NumberFormat('vi-VN').format(value);
      const cut = Boolean(sqlCall.result.hasMore || sqlCall.result.truncated), same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
      const parts = groups.map(group => {
        const count = totals ? totals.find(item => same(item.values, group.values))?.count : cut ? undefined : group.rows.length;
        return `**${heading(group.values)}${count === undefined ? '' : ` (${number(count)})`}**\n\n${table(group.rows, Math.max(count || 0, group.rows.length))}`;
      });
      const others = (totals || []).filter(item => !groups.some(group => same(group.values, item.values)));
      const found = totals ? totals.reduce((sum, item) => sum + item.count, 0) : cut ? null : rows.length;
      return `${found === null ? `Đây là **${rows.length}** kết quả đầu tiên${spoken.after('với')}` : `${spoken.subject ? `**${spoken.subject}** có` : 'Có'} **${number(found)}** kết quả${spoken.rest}`}, chia theo ${groupLabel}${found === null ? '' : ` thành **${totals?.length || groups.length}** nhóm`}:\n\n${parts.join('\n\n')}`
        + `${others.length ? `\n\nCác nhóm khác: ${others.slice(0, 20).map(item => `**${heading(item.values)}** (${number(item.count)})`).join(', ')}${others.length > 20 ? ', …' : ''}.` : ''}${missingNotice}${columnNotice}`;
    }
    const sections = groups.map(group => `**${heading(group.values)} (${group.rows.length})**\n\n${table(group.rows)}`);
    return `${introduction} Chia theo ${groupLabel} thành **${groups.length}** nhóm.${orderingNotice}\n\n${sections.join('\n\n')}${missingNotice}${columnNotice}${scopeNotice}`;
  }
  if (rows.length === 1 && !options.forceTable) {
    if (options.natural && !rankingConclusion) {
      // The one row of a ranking ("phường có nhiều trạm nhất"): say who is first and by how much.
      const top = orderBy[0], others = columns.filter(column => column !== top?.column);
      if (options.ranked && top && columns.includes(top.column) && others.length === 1 && columns.length === 2) {
        const label = uniqueLabels[columns.indexOf(top.column)];
        return `**${valueCell(others[0], rows[0][others[0]])}** có ${lowerFirst(label)}${spoken.after('với', label)} ${top.desc ? 'cao nhất' : 'thấp nhất'}: **${valueCell(top.column, rows[0][top.column])}**.${missingNotice}${scopeNotice}`;
      }
      introduction = `Kết quả${spoken.after('với')}:`; orderingNotice = '';
    }
    const details = columns.map((column, index) => `- **${markdownCell(uniqueLabels[index])}:** ${valueCell(column, rows[0]?.[column])}`).join('\n');
    return `${introduction}${orderingNotice}\n\n${details}${missingNotice}${columnNotice}${scopeNotice}`;
  }

  const visibleRows = rows.slice(0, 10);
  if (options.forceTable && options.comparison) {
    // Use verified values for column identities, without business-specific field names.
    const uniqueIdentity = column => visibleRows.every(row => row[column] !== null && row[column] !== undefined && row[column] !== '')
      && new Set(visibleRows.map(row => String(row[column]))).size === visibleRows.length;
    const textualIdentity = column => uniqueIdentity(column)
      && visibleRows.every(row => typeof row[column] === 'string' && row[column].trim() && !Number.isFinite(Number(row[column])));
    const configuredColumns = (options.displayIdentityColumns || []).flatMap(column => {
      const aliases = [column, displayNames[column]].filter(Boolean).map(value => String(value).toLocaleLowerCase('vi'));
      return resultColumns.filter(name => aliases.includes(name.toLocaleLowerCase('vi')));
    });
    // A hidden record id still names the compared objects when nothing readable is unique.
    const identityColumn = configuredColumns.find(textualIdentity) || columns.find(textualIdentity) || columns.find(uniqueIdentity) || technical.find(uniqueIdentity);
    const identities = visibleRows.map((row, index) => identityColumn
      ? markdownCell(row[identityColumn]) : `Đối tượng ${index + 1}`);
    const header = `| Tiêu chí | ${identities.join(' | ')} |`;
    const separator = `| --- | ${visibleRows.map(() => '---').join(' | ')} |`;
    const body = columns.map((column, index) => `| ${markdownCell(uniqueLabels[index])} | ${visibleRows.map(row => valueCell(column, row[column])).join(' | ')} |`).join('\n');
    const remainder = rows.length > visibleRows.length ? `\n\nHiển thị ${visibleRows.length}/${rows.length} đối tượng.` : '';
    return `${header}\n${separator}\n${body}${remainder}${columnNotice}${scopeNotice}`;
  }
  return `${introduction}${orderingNotice}\n\n${table(rows)}${missingNotice}${columnNotice}${scopeNotice}`;
}

function isUngroundedKnowledgeAnswer(text = '') {
  const normalized = String(text).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').toLowerCase();
  return /khong co thong tin(?: cu the)?|khong phai ung dung|neu co ung dung|app nao cu the|ung dung nao cu the|hay cho (?:toi|minh) biet them/.test(normalized);
}

// All rows of a reply table cut to its first PAGE_ROWS ("Hiển thị 10/47 kết quả."), so a chat client can page
// through them under the same header: same columns (ids left out), same cell text. Only for a single table
// whose rows match one SQL result; anything else returns null and the reply stays as it is.
function pagedTable(reply, sqlCalls = [], { question = '', maxRows = 1000 } = {}) {
  const notices = [...String(reply || '').matchAll(/Hiển thị (\d+)\/(\d+) kết quả\./g)];
  if (notices.length !== 1 || Number(notices[0][1]) !== PAGE_ROWS) return null;
  const total = Number(notices[0][2]);
  const call = [...sqlCalls].reverse().find(item => Array.isArray(item?.rows) && item.rows.length === total
    && item.rows.every(row => row && typeof row === 'object' && !Array.isArray(row)));
  if (!call) return null;
  const displayNames = call.displayNames || {};
  const { shown } = tableColumns(call.rows, displayNames, { showIdentifiers: asksForIdentifiers(question) });
  if (!shown.length) return null;
  return { columns: shown.map(column => displayNames[column] || column), total, pageSize: PAGE_ROWS,
    rows: call.rows.slice(0, Math.max(PAGE_ROWS, maxRows)).map(row => shown.map(column => cellText(call, column, row?.[column], displayNames))) };
}

module.exports = { ensureDownloadLink, buildSqlRowsFallbackReply, formatDisplayDate, isUngroundedKnowledgeAnswer, isTechnicalId, asksForIdentifiers, pagedTable, PAGE_ROWS, lowerFirst };
