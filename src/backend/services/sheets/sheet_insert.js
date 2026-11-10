'use strict';
// Inserts rows into a copy of a worksheet by editing its XML, so everything else in the file stays as the
// user made it. Moving a row means moving every reference to it: cells, formulas in any sheet, merged cells,
// filters and workbook names. Anything that also points at rows but cannot be moved here is refused rather
// than left pointing at the wrong place.
const XLSX = require('xlsx');

const MAX_EXCEL_ROW = 1048576;
const fail = (code, message) => Object.assign(new Error(message), { code });
const attribute = (tag, name) => tag.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1];
const decode = text => text.replace(/&(lt|gt|quot|apos|amp);/g, (_, name) => ({ lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' })[name]);
const encode = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Matches text literals first, so that a reference-like word inside quotes is passed over.
const REFERENCE = /"(?:[^"]|"")*"|(?<![\p{L}\p{N}_.$'\]])(?<sheet>(?:'(?:[^']|'')+'|\[\d+\][^!'"\s(),]*|[\p{L}_][\p{L}\p{N}_.]*)!)?(?:(?<c1>\$?[A-Z]{1,3})(?<r1>\$?\d+)(?::(?<c2>\$?[A-Z]{1,3})(?<r2>\$?\d+))?|(?<w1>\$?\d+):(?<w2>\$?\d+)|(?<k1>\$?[A-Z]{1,3}):(?<k2>\$?[A-Z]{1,3}))(?![\p{L}\p{N}_.(!])/gu;
const eachReference = (text, change) => text.replace(REFERENCE, (whole, ...rest) => (whole[0] === '"' ? whole : change(whole, rest.at(-1))));
const sheetOf = prefix => prefix.slice(0, -1).replace(/^'|'$/g, '').replace(/''/g, "'").toLowerCase();
const tooFar = text => Number(text.replace('$', '')) > MAX_EXCEL_ROW;

// Rows above an insert stay; rows below it move. A range keeps its two ends, so it grows around the insert.
function rowMapper(counts) {
  const anchors = [...counts.keys()].sort((a, b) => a - b);
  let total = 0;
  const cumulative = anchors.map(anchor => (total += counts.get(anchor)));
  return row => {
    let low = 0, high = anchors.length;
    while (low < high) { const middle = (low + high) >> 1; if (anchors[middle] < row) low = middle + 1; else high = middle; }
    return row + (low ? cumulative[low - 1] : 0);
  };
}
function shiftFormula(text, { own, target, mapRow }) {
  const name = String(target).toLowerCase();
  const row = part => { const fixed = part[0] === '$'; return `${fixed ? '$' : ''}${mapRow(Number(part.replace('$', '')))}`; };
  return eachReference(text, (whole, g) => {
    if (g.sheet ? sheetOf(g.sheet) !== name : !own) return whole;
    const prefix = g.sheet || '';
    if (g.r1) {
      if (tooFar(g.r1) || (g.r2 && tooFar(g.r2))) return whole;
      return `${prefix}${g.c1}${row(g.r1)}${g.r2 ? `:${g.c2}${row(g.r2)}` : ''}`;
    }
    return g.w1 ? `${prefix}${row(g.w1)}:${row(g.w2)}` : whole;
  });
}
// A shared formula holds its text once, written for its first cell. Other cells read it moved by their distance.
function translateFormula(text, rowsDown, columnsAcross) {
  const row = part => { if (part[0] === '$') return part; const moved = Number(part) + rowsDown; return moved < 1 ? null : String(moved); };
  const column = part => { if (part[0] === '$') return part; const moved = XLSX.utils.decode_col(part) + columnsAcross; return moved < 0 ? null : XLSX.utils.encode_col(moved); };
  return eachReference(text, (whole, g) => {
    const prefix = g.sheet || '';
    const parts = g.r1 ? [column(g.c1), row(g.r1), ...(g.r2 ? [column(g.c2), row(g.r2)] : [])] : g.w1 ? [row(g.w1), row(g.w2)] : [column(g.k1), column(g.k2)];
    if (parts.some(part => part === null)) return '#REF!';
    if (g.r1) return `${prefix}${parts[0]}${parts[1]}${g.r2 ? `:${parts[2]}${parts[3]}` : ''}`;
    return `${prefix}${parts[0]}:${parts[1]}`;
  });
}
// Lists such as "A1:B2 C5", as cell ranges, whole rows and whole columns all appear in attributes.
function shiftAreaList(list, mapRow) {
  const cell = part => part.replace(/^(\$?[A-Z]{1,3}\$?)(\d+)$/, (_, column, row) => `${column}${mapRow(Number(row))}`);
  return list.split(' ').map(area => area.split(':').map(cell).join(':')).join(' ');
}
function moveFormulas(body, { own, target, mapRow }) {
  const masters = new Map();
  for (const found of body.matchAll(/<c\b[^>]*?\sr="([A-Z]+)(\d+)"[^>]*?>\s*<f\b([^>]*\bt="shared"[^>]*)>([^<]*)<\/f>/g)) {
    const shared = attribute(` ${found[3]}`, 'si');
    if (attribute(` ${found[3]}`, 'ref') !== undefined) masters.set(shared, { column: XLSX.utils.decode_col(found[1]), row: Number(found[2]), text: decode(found[4]) });
  }
  return (cellXml, column, row) => cellXml.replace(/<f\b([^>]*?)(?:\/>|>([^<]*)<\/f>)/, (whole, attributes, content = '') => {
    const kind = attribute(` ${attributes}`, 't');
    if (kind === 'dataTable') throw fail('SHEET_FILL_UNSUPPORTED', 'Sheet có bảng dữ liệu (what-if) nên không thể chèn dòng an toàn.');
    const context = { own, target, mapRow };
    if (kind === 'shared') {
      const master = masters.get(attribute(` ${attributes}`, 'si'));
      if (!master) throw fail('SHEET_FILL_UNSUPPORTED', 'Tệp có công thức dùng chung không đọc được nên không thể chèn dòng an toàn.');
      // Shared text would be read from the wrong distance once rows move, so each cell gets its own.
      const placed = translateFormula(master.text, row - master.row, column - master.column);
      const kept = attributes.replace(/\s(?:t|ref|si)="[^"]*"/g, '');
      return `<f${kept}>${encode(shiftFormula(placed, context))}</f>`;
    }
    const moved = kind === 'array' ? attributes.replace(/\sref="([^"]*)"/, (_, area) => ` ref="${shiftAreaList(area, mapRow)}"`) : attributes;
    return content ? `<f${moved}>${encode(shiftFormula(decode(content), context))}</f>` : whole;
  });
}
function refuseWhatCannotMove(tail) {
  const blocking = { tableParts: 'bảng Excel', drawing: 'hình hoặc biểu đồ', legacyDrawing: 'ghi chú ô', customSheetViews: 'chế độ xem tùy chỉnh', oleObjects: 'đối tượng nhúng', controls: 'điều khiển' };
  for (const [tag, label] of Object.entries(blocking)) if (new RegExp(`<${tag}\\b`).test(tail)) throw fail('SHEET_FILL_UNSUPPORTED', `Sheet có ${label} nên không thể chèn dòng an toàn. Hãy điền các dòng có đúng một kết quả.`);
  const extra = tail.match(/<extLst\b[\s\S]*<\/extLst>/)?.[0] || '';
  if (/sqref|xm:f/.test(extra)) throw fail('SHEET_FILL_UNSUPPORTED', 'Sheet có định dạng hoặc kiểm tra dữ liệu mở rộng nên không thể chèn dòng an toàn. Hãy điền các dòng có đúng một kết quả.');
}
// lines: Map of row number to the extra rows below it, each a list of { column, value }.
function insertRows(xml, { lines, target, writeCell }) {
  const start = xml.indexOf('<sheetData'), end = xml.indexOf('</sheetData>');
  if (start < 0 || end < 0) throw fail('SHEET_FILL_UNSUPPORTED', 'Không đọc được dữ liệu sheet trong tệp.');
  const bodyStart = xml.indexOf('>', start) + 1;
  const head = xml.slice(0, start), opening = xml.slice(start, bodyStart), body = xml.slice(bodyStart, end), tail = xml.slice(end);
  refuseWhatCannotMove(tail);
  const counts = new Map([...lines].map(([row, list]) => [row, list.length]));
  const mapRow = rowMapper(counts);
  const moveFormula = moveFormulas(body, { own: true, target, mapRow });
  const output = [];
  let written = 0, position = 0, lastRow = 0;
  for (const match of body.matchAll(/<row\b[^>]*?(?:\/>|>[\s\S]*?<\/row>)/g)) {
    output.push(body.slice(position, match.index));
    position = match.index + match[0].length;
    const open = match[0].slice(0, match[0].indexOf('>') + 1);
    const number = Number(attribute(open, 'r'));
    const moved = mapRow(number);
    const closed = open.endsWith('/>');
    const inner = closed ? '' : match[0].slice(open.length, -'</row>'.length);
    const styleOf = new Map();
    const cells = inner.replace(/<c\b[^>]*?(?:\/>|>[\s\S]*?<\/c>)/g, cell => {
      const tagEnd = cell.indexOf('>') + 1;
      const tag = cell.slice(0, tagEnd);
      const [, letters] = attribute(tag, 'r').match(/^([A-Z]+)\d+$/);
      const column = XLSX.utils.decode_col(letters);
      styleOf.set(column, attribute(tag, 's'));
      return moveFormula(cell.replace(/(\sr=")[A-Z]+\d+"/, `$1${letters}${moved}"`), column, number);
    });
    const rowOpen = open.replace(/(\sr=")\d+"/, `$1${moved}"`);
    output.push(closed && !inner ? rowOpen : `${rowOpen}${cells}</row>`);
    lastRow = moved;
    (lines.get(number) || []).forEach((line, index) => {
      const row = moved + index + 1;
      lastRow = row;
      const values = new Map(line.map(item => [item.column, item.value]));
      const columns = [...new Set([...styleOf.keys(), ...values.keys()])].sort((a, b) => a - b);
      const rowCells = columns.map(column => {
        const reference = `${XLSX.utils.encode_col(column)}${row}`, style = styleOf.get(column);
        if (!values.has(column)) return style === undefined ? '' : `<c r="${reference}" s="${style}"/>`;
        written++;
        return writeCell(reference, style ?? 0, values.get(column));
      }).join('');
      const plain = open.replace(/\s\/?>$/, '>').replace(/\/>$/, '>').replace(/\sspans="[^"]*"/, '').replace(/(\sr=")\d+"/, `$1${row}"`);
      output.push(`${plain}${rowCells}</row>`);
    });
  }
  output.push(body.slice(position));
  const movedHead = head.replace(/\s(ref|sqref|activeCell|topLeftCell)="([^"]*)"/g, (_, name, value) => ` ${name}="${shiftAreaList(value, mapRow)}"`)
    .replace(/<dimension\s+ref="([^"]+)"\s*\/>/, (whole, area) => {
      const range = XLSX.utils.decode_range(area);
      range.e.r = Math.max(range.e.r, lastRow - 1);
      return `<dimension ref="${XLSX.utils.encode_range(range)}"/>`;
    });
  const context = { own: true, target, mapRow };
  const movedTail = tail.replace(/\s(ref|sqref)="([^"]*)"/g, (_, name, value) => ` ${name}="${shiftAreaList(value, mapRow)}"`)
    .replace(/(<brk\b[^>]*\sid=")(\d+)"/g, (_, before, row) => `${before}${mapRow(Number(row))}"`)
    .replace(/(<(formula|formula1|formula2)\b[^>]*>)([^<]*)(<\/\2>)/g, (_, before, __, text, after) => `${before}${encode(shiftFormula(decode(text), context))}${after}`)
    .replace(/(\slocation=")([^"]*)"/g, (_, before, text) => `${before}${shiftFormula(decode(text), context).replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"`);
  if (lastRow > MAX_EXCEL_ROW) throw fail('SHEET_FILL_UNSUPPORTED', 'Chèn thêm dòng sẽ vượt giới hạn số dòng của Excel.');
  return { xml: `${movedHead}${opening}${output.join('')}${movedTail}`, written, mapRow };
}
// Formulas elsewhere that name the changed sheet.
function moveReferencesInSheet(xml, { target, mapRow }) {
  const start = xml.indexOf('<sheetData'), end = xml.indexOf('</sheetData>');
  if (start < 0 || end < 0) return xml;
  const bodyStart = xml.indexOf('>', start) + 1;
  const body = xml.slice(bodyStart, end);
  const moveFormula = moveFormulas(body, { own: false, target, mapRow });
  const moved = body.replace(/<c\b[^>]*?(?:\/>|>[\s\S]*?<\/c>)/g, cell => {
    if (!cell.includes('<f')) return cell;
    const [, letters, row] = attribute(cell.slice(0, cell.indexOf('>') + 1), 'r').match(/^([A-Z]+)(\d+)$/);
    return moveFormula(cell, XLSX.utils.decode_col(letters), Number(row));
  });
  return `${xml.slice(0, bodyStart)}${moved}${xml.slice(end)}`;
}
// Applies the move to the rest of the package. Excel rebuilds the calculation chain when it is missing,
// and a chain that lists moved cells makes it report the file as damaged.
function moveWorkbookParts(archive, { target, mapRow, sheetPath }) {
  const entries = () => archive.FullPaths.map((full, index) => ({ path: full.replace(/^[^/]*\//, ''), entry: archive.FileIndex[index], index })).filter(item => item.entry.type === 2);
  const setText = (entry, text) => { const bytes = Buffer.from(text, 'utf8'); entry.content = bytes; entry.size = bytes.length; };
  const text = entry => Buffer.from(entry.content).toString('utf8');
  const needle = target.replace(/&/g, '&amp;');
  for (const { path, entry } of entries()) {
    if (/^xl\/(?:charts|pivotCache|tables)\//.test(path) && text(entry).includes(needle)) throw fail('SHEET_FILL_UNSUPPORTED', 'Tệp có biểu đồ hoặc PivotTable lấy dữ liệu từ sheet này nên không thể chèn dòng an toàn. Hãy điền các dòng có đúng một kết quả.');
  }
  for (const { path, entry } of entries()) {
    if (path === sheetPath || !/^xl\/worksheets\/[^/]+\.xml$/.test(path)) continue;
    if (Buffer.from(entry.content).includes(needle)) setText(entry, moveReferencesInSheet(text(entry), { target, mapRow }));
  }
  const context = { own: false, target, mapRow };
  const workbook = entries().find(item => item.path === 'xl/workbook.xml').entry;
  setText(workbook, text(workbook).replace(/(<definedName\b[^>]*>)([^<]*)(<\/definedName>)/g, (_, open, value, close) => `${open}${encode(shiftFormula(decode(value), context))}${close}`));
  const chain = entries().find(item => item.path === 'xl/calcChain.xml');
  if (chain) {
    archive.FullPaths.splice(chain.index, 1);
    archive.FileIndex.splice(chain.index, 1);
    const types = entries().find(item => item.path === '[Content_Types].xml')?.entry;
    if (types) setText(types, text(types).replace(/<Override\b[^>]*PartName="\/xl\/calcChain\.xml"[^>]*\/>/, ''));
    const links = entries().find(item => item.path === 'xl/_rels/workbook.xml.rels')?.entry;
    if (links) setText(links, text(links).replace(/<Relationship\b[^>]*Target="[^"]*calcChain\.xml"[^>]*\/>/, ''));
  }
}

module.exports = { insertRows, moveWorkbookParts, shiftFormula, translateFormula, shiftAreaList, rowMapper };
