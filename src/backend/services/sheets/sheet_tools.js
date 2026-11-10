'use strict';
// The tools the model works with. Every tool is generic; the model supplies the sheets, columns,
// patterns and keys from the request and the file it is looking at.
const BaseTool = require('../../agent/tools/base_tool');
const ToolManager = require('../../agent/tools/tool_manager');

const TOOL_TIMEOUT_MS = 5 * 60 * 1000;
const FUNCTIONS_HELP = 'Hàm thêm: regexp_like(x, mẫu[, "i"]), regexp_extract(x, mẫu[, nhóm, "i"]) chỉ lấy mã đầu tiên, regexp_extract_all(x, mẫu) trả mảng JSON để dùng với json_each, regexp_replace(x, mẫu, thay), norm_text(x) bỏ dấu và chữ hoa, gộp khoảng trắng; digits_only(x); strip_zeros(x) bỏ số 0 đầu; to_number(x); to_date(x[, "dd/mm/yyyy"]); text_shape(x). Dùng cú pháp SQLite.';
const SPECS = [
  { name: 'inspect_range', description: 'Xem các dòng gốc của một sheet, kèm số dòng Excel, chữ cái cột và ô gộp. Dùng khi cấu trúc khó hiểu hoặc nghi tiêu đề bị nhận sai.',
    parameters: { type: 'object', properties: { table: { type: 'string' }, startRow: { type: 'integer', minimum: 1 }, rowCount: { type: 'integer', minimum: 1, maximum: 50 } }, required: ['table'] },
    run: (session, args) => session.inspectRange(args) },
  { name: 'define_table', description: 'Sửa cách đọc một sheet khi tự nhận sai: dòng tiêu đề, số dòng nhóm phía trên, vùng dữ liệu. Truyền "name" để tạo thêm bảng khi sheet có nhiều bảng. headerRow null nghĩa là không có tiêu đề.',
    parameters: { type: 'object', properties: { table: { type: 'string' }, headerRow: { type: ['integer', 'null'], minimum: 1 }, groupRows: { type: 'integer', minimum: 0, maximum: 5 }, firstRow: { type: 'integer', minimum: 1 }, lastRow: { type: 'integer', minimum: 1 }, name: { type: 'string' } }, required: ['table'] },
    run: (session, args) => session.defineTable(args) },
  { name: 'profile_column', description: 'Tìm hiểu một cột trên toàn bộ dòng: số ô trống, số giá trị khác nhau, giá trị phổ biến, độ dài, kiểu dữ liệu và dạng ký tự (A là chữ, 9 là số). Dùng trước khi trích mã hoặc nối bảng.',
    parameters: { type: 'object', properties: { table: { type: 'string' }, column: { type: 'string' } }, required: ['table', 'column'] },
    run: (session, args) => session.profileColumn(args) },
  { name: 'run_query', description: `Chạy một câu SELECT hoặc WITH trên toàn bộ dữ liệu. Luôn trả về tổng số dòng chính xác và tối đa vài dòng đầu; truncated=true nghĩa là chỉ thấy một phần. Truyền saveAs để lưu kết quả thành bảng làm việc dùng cho bước sau hoặc để xuất tệp. Mỗi bảng theo sheet có cột _row là số dòng trong Excel. Không dùng công cụ này để nối theo số và tên hoặc theo mã trong văn bản: hãy dùng match_key_name và match_codes. Với các phép nối khác, lưu phần chuẩn hóa thành bảng làm việc trước rồi nối trên cột đó, thay vì gọi hàm trong điều kiện nối hoặc viết lại cùng một WITH. ${FUNCTIONS_HELP}`,
    parameters: { type: 'object', properties: { sql: { type: 'string' }, saveAs: { type: 'string' }, previewRows: { type: 'integer', minimum: 0, maximum: 100 } }, required: ['sql'] },
    run: (session, args) => session.runQuery(args) },
  { name: 'check_join', description: 'Đánh giá khóa nối trước khi dùng: số dòng khớp, không khớp, khóa trống, khóa trùng, dòng khớp nhiều dòng, kèm ví dụ. key là biểu thức SQL hoặc mảng biểu thức, ví dụ strip_zeros(so_hd).',
    parameters: { type: 'object', properties: {
      left: { type: 'object', properties: { table: { type: 'string' }, key: { type: ['string', 'array'], items: { type: 'string' } } }, required: ['table', 'key'] },
      right: { type: 'object', properties: { table: { type: 'string' }, key: { type: ['string', 'array'], items: { type: 'string' } } }, required: ['table', 'key'] } }, required: ['left', 'right'] },
    run: (session, args) => session.checkJoin(args) },
  { name: 'match_key_name', description: 'Cách chính để nối hai bảng theo cặp số và tên, ví dụ số hóa đơn và tên đơn vị, vì cùng một đơn vị có thể ghi tên khác nhau giữa các sheet. Máy chủ bỏ số 0 đầu của khóa, bỏ dấu của tên, và chỉ coi hai tên khác nhau là một khi tên này nằm trọn trong tên kia hoặc khi hai tên trùng nhau trên phần lớn khóa. Tạo 3 bảng: saveAs (mọi cặp đã nối, dùng làm bảng trái cho match_codes), saveAs_status (trạng thái từng dòng bên trái), saveAs_names (bằng chứng từng cặp tên). columns là các cột bên phải cần giữ lại, ví dụ cột chứa mã.',
    parameters: { type: 'object', properties: {
      left: { type: 'object', properties: { table: { type: 'string' }, key: { type: 'string' }, name: { type: 'string' } }, required: ['table', 'key', 'name'] },
      right: { type: 'object', properties: { table: { type: 'string' }, key: { type: 'string' }, name: { type: 'string' } }, required: ['table', 'key', 'name'] },
      saveAs: { type: 'string' }, columns: { type: 'array', items: { type: 'string' } } }, required: ['left', 'right', 'saveAs'] },
    run: (session, args) => session.matchKeyName(args) },
  { name: 'match_codes', description: 'Cách chính để nối hai bảng qua mã nằm trong văn bản. Máy chủ trích MỌI mã khớp mẫu ở cả hai cột, bỏ qua mã nằm trong chuỗi dài hơn, rồi trả số dòng chính xác: không có mã, không có kết quả, khớp một dòng, khớp nhiều dòng. Tạo 4 bảng làm việc: saveAs (mọi cặp khớp), saveAs_status (trạng thái từng dòng bên trái), saveAs_unique (các dòng khớp đúng một dòng, dùng thẳng cho fill_workbook), saveAs_lines (mỗi cặp dòng trái và dòng phải một dòng, dùng cho fill_workbook với insertRows=true). pattern là biểu thức chính quy của một mã, không cần ký tự ranh giới. Bảng bên trái có thể là bảng làm việc có nhiều dòng cùng _row, ví dụ đã nối từ trước. distinctBy là cột bên phải dùng để đếm số giá trị khác nhau, ví dụ số hóa đơn. expandShorthand=true đọc "AB20000001/4/5" thành 3 mã.',
    parameters: { type: 'object', properties: {
      left: { type: 'object', properties: { table: { type: 'string' }, column: { type: 'string' } }, required: ['table', 'column'] },
      right: { type: 'object', properties: { table: { type: 'string' }, column: { type: 'string' } }, required: ['table', 'column'] },
      pattern: { type: 'string' }, saveAs: { type: 'string' }, columns: { type: 'array', items: { type: 'string' }, description: 'Các cột bên phải cần giữ lại; bỏ trống để giữ tất cả.' },
      distinctBy: { type: 'string' }, expandShorthand: { type: 'boolean' }, ignoreCase: { type: 'boolean' } }, required: ['left', 'right', 'pattern', 'saveAs'] },
    run: (session, args) => session.matchCodes(args) },
  { name: 'create_output_file', description: 'Tạo tệp mới cho người dùng tải về từ một hoặc nhiều bảng. Toàn bộ dòng của bảng được ghi trực tiếp vào tệp, không cần đọc hết. Dùng cho mọi kết quả nhiều dòng. Không dùng sau fill_workbook trừ khi người dùng cần thêm một tệp khác, vì fill_workbook đã tạo tệp. Không dùng để điền vào tệp gốc: bảng là bản sao của sheet XLSX mà đã đổi giá trị sẽ bị từ chối.',
    parameters: { type: 'object', properties: { sheets: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'object', properties: { table: { type: 'string' }, sheetName: { type: 'string' } }, required: ['table'] } }, format: { type: 'string', enum: ['xlsx', 'csv'] }, fileName: { type: 'string' } }, required: ['sheets'] },
    run: (session, args) => session.createOutputFile(args), effect: true },
  { name: 'fill_workbook', description: 'Điền giá trị vào một bản sao của tệp XLSX gốc và tạo tệp tải về, giữ nguyên định dạng và công thức. table là sheet đích; sourceTable là bảng làm việc có cột _row chứa số dòng đích, mỗi dòng đích chỉ xuất hiện một lần, trừ khi đặt insertRows=true: khi đó kết quả đầu vào dòng đích, các kết quả còn lại được chèn thành dòng phụ ngay bên dưới, và dòng đã có dữ liệu được giữ nguyên. Sheet có continuationRows tự dùng cách này với bảng _unique của match_codes, trừ khi đặt insertRows=false; columns ghép cột đích với cột nguồn. Mặc định không ghi đè ô đã có dữ liệu và không bao giờ ghi đè ô công thức. Dòng có ô đích đang chứa giá trị khác được giữ nguyên cả dòng để không thành nửa cũ nửa mới, và được trả về trong rowsSkippedConflict. Chỉ đặt overwrite=true khi người dùng yêu cầu rõ.',
    parameters: { type: 'object', properties: { table: { type: 'string' }, sourceTable: { type: 'string' }, columns: { type: 'array', minItems: 1, items: { type: 'object', properties: { target: { type: 'string' }, source: { type: 'string' } }, required: ['target', 'source'] } }, overwrite: { type: 'boolean' }, insertRows: { type: 'boolean' }, fileName: { type: 'string' } }, required: ['table', 'sourceTable', 'columns'] },
    run: (session, args, context) => {
      // A model may read "fill everything" as permission, so overwriting needs the user's own words.
      if (args.overwrite && !context.allowOverwrite) throw Object.assign(new Error('Người dùng chưa yêu cầu ghi đè. Hãy điền với overwrite=false và báo các ô bị bỏ qua, hoặc dùng ask_user để hỏi.'), { code: 'SHEET_OVERWRITE_NOT_ALLOWED' });
      return session.fillWorkbook(args);
    }, effect: true, dangerous: true },
  { name: 'render_chart', description: 'Vẽ biểu đồ từ dữ liệu của tệp. sql là câu SELECT đã gộp nhóm và sắp xếp, trả về tối đa 60 dòng: cột đầu tiên là nhãn (tháng, đơn vị, loại), các cột số còn lại mỗi cột là một chuỗi số liệu. Biểu đồ được hiển thị ngay trong câu trả lời; chỉ cần mô tả nhận xét, không chép lại số liệu thành bảng.',
    parameters: { type: 'object', properties: { sql: { type: 'string' }, type: { type: 'string', enum: ['bar', 'line', 'pie', 'doughnut'] }, title: { type: 'string' } }, required: ['sql', 'type'] },
    run: async (session, args) => chartFromRows(await session.runQuery({ sql: args.sql, previewRows: CHART_MAX_POINTS + 1 }), args) },
  { name: 'load_system_data', description: 'Lấy dữ liệu từ hệ thống (cơ sở dữ liệu của doanh nghiệp) thành một bảng làm việc để đối chiếu hoặc tra cứu cùng với tệp. question là một câu hỏi tiếng Việt độc lập, nêu rõ đối tượng, các cột cần lấy, điều kiện và kỳ, ví dụ "Danh sách <đối tượng> gồm mã và tên" hoặc "Danh sách <chứng từ> trong tháng 2024-02 gồm số chứng từ, mã đối tượng và số tiền". Hệ thống tự kiểm tra quyền của người dùng và tự viết truy vấn. Kết quả trả về số dòng, tên cột và vài dòng mẫu; truncated=true nghĩa là còn dòng chưa lấy, hãy thu hẹp điều kiện. Sau đó dùng check_join, match_codes hoặc run_query để nối với bảng của tệp.',
    parameters: { type: 'object', properties: { question: { type: 'string' }, saveAs: { type: 'string' } }, required: ['question', 'saveAs'] },
    run: async (session, args, context) => {
      if (typeof context.systemData !== 'function') throw fail('SHEET_SYSTEM_DATA_UNAVAILABLE', 'Lượt này không được phép lấy dữ liệu hệ thống.');
      const data = await context.systemData(args.question, { signal: context.signal });
      if (!data.rows.length) return { loaded: false, systemAnswer: data.reply.slice(0, 1200), note: 'Hệ thống không trả về bảng dữ liệu cho câu hỏi này. Hãy hỏi lại rõ hơn hoặc báo cho người dùng.' };
      const imported = await session.importTable({ name: args.saveAs, columns: data.columns, rows: data.rows });
      return { ...imported, source: 'he_thong', truncated: data.hasMore, scope: data.reply.slice(0, 500) };
    } },
  { name: 'ask_user', description: 'Dừng lại và hỏi người dùng khi các cách hiểu cho kết quả rất khác nhau hoặc sắp ghi đè dữ liệu. Không dùng cho việc có thể tự kiểm tra bằng dữ liệu.',
    parameters: { type: 'object', properties: { question: { type: 'string' }, options: { type: 'array', items: { type: 'string' }, maxItems: 5 } }, required: ['question'] },
    run: (_, args) => ({ asked: args.question }) }
];

const CHART_MAX_POINTS = 60;
const fail = (code, message) => Object.assign(new Error(message), { code });
// The chart is built by the server from the rows the query returned, so its values are the file's values.
function chartFromRows(result, { type, title }) {
  const rows = result.rows || [], columns = (result.columns || Object.keys(rows[0] || {})).map(column => typeof column === 'string' ? column : column.name);
  if (!rows.length) throw fail('SHEET_CHART_EMPTY', 'Truy vấn không trả về dòng nào nên chưa vẽ được biểu đồ.');
  if (Number(result.rowCount ?? rows.length) > CHART_MAX_POINTS) throw fail('SHEET_CHART_TOO_MANY', `Biểu đồ nhận tối đa ${CHART_MAX_POINTS} điểm, truy vấn trả về ${result.rowCount}. Hãy gộp nhóm hoặc lấy nhóm lớn nhất.`);
  const [label, ...rest] = columns.filter(column => column !== '_row');
  const numeric = column => rows.every(row => row[column] === null || row[column] === '' || Number.isFinite(Number(row[column])))
    && rows.some(row => row[column] !== null && row[column] !== '');
  const series = rest.filter(numeric).slice(0, 6);
  if (!label || !series.length) throw fail('SHEET_CHART_SHAPE', 'Cần cột đầu là nhãn và ít nhất một cột số. Dùng to_number(x) nếu số đang lưu dạng chữ.');
  const built = require('../../assistant/tool_registry')._renderChart({ type, title: String(title || '').slice(0, 120),
    labels: rows.map(row => String(row[label] ?? '—')), datasets: series.map(column => ({ label: column, data: rows.map(row => Number(row[column]) || 0) })) });
  if (!built.success) throw fail('SHEET_CHART_FAILED', built.error);
  return { chartCreated: true, type, points: rows.length, labelColumn: label, series, chartSpec: built.result.chartSpec };
}

class SheetTool extends BaseTool {
  constructor(spec) {
    super({ name: spec.name, description: spec.description, parameters: spec.parameters, timeoutMs: TOOL_TIMEOUT_MS, isDangerous: Boolean(spec.dangerous) });
    this.spec = spec;
  }
  run(args, context) { return this.spec.run(context.sheetSession, args, context); }
}
function createSheetToolManager() {
  const manager = new ToolManager();
  manager.registerTools(SPECS.map(spec => new SheetTool(spec)));
  return manager;
}

module.exports = { createSheetToolManager, SPECS, chartFromRows };
