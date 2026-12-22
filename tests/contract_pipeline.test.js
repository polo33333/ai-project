'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const pipeline = require('../src/backend/agent/pipeline/contract_pipeline');

test('coverage check rejects contracts that drop a code, month or year from the question', () => {
  const question = 'Khách hàng nào có tiền điện cao nhất tháng 2024-02?';
  assert.deepEqual(pipeline.uncovered({ filters: [] }, question), ['2024-02']);
  assert.deepEqual(pipeline.uncovered({ filters: [{ evidence: 'tháng 2024-02', value: '2024-02' }] }, question), []);
  assert.deepEqual(pipeline.uncovered({ filters: [{ evidence: 'KA0021', value: 'KA0021' }] }, 'Tiền điện của KA0021 trong năm 2024'), ['2024']);
  assert.deepEqual(pipeline.uncovered({ filters: [] }, 'Hóa đơn của x001 ngày 15/02/2024'), ['15/02/2024', 'x001']);
  // Row limits and plain lists carry no filter.
  assert.deepEqual(pipeline.uncovered({ filters: [], limit: 5 }, 'top 5 khách hàng'), []);
  assert.deepEqual(pipeline.uncovered({ filters: [] }, 'ds nv'), []);
});

test('every condition of the last request is kept, replaced or dropped as the model says', () => {
  const context = require('../src/backend/agent/pipeline/conversation_context');
  const column = (name, type = 'int', label = '') => [name.toLowerCase(), { name, type, label, pk: false }];
  const catalog = { tables: new Map([['t_power', { tableName: 'T_Power', columns: new Map([column('CustomerID'), column('PowerDate', 'datetime', 'Ngày ghi')]) }],
    ['t_water', { tableName: 'T_Water', columns: new Map([column('CustomerID'), column('PowerDate', 'datetime', 'Ngày ghi')]) }],
    ['t_customer', { tableName: 'T_Customer', columns: new Map([column('CustomerCode', 'nvarchar', 'Mã khách hàng')]) }]]),
    relations: ['T_Power', 'T_Water'].map(fromTable => ({ id: fromTable, fromTable, toTable: 'T_Customer', pairs: [{ source: 'CustomerID', target: 'CustomerID' }], role: 'Khách hàng', display: 'CustomerCode' })) };
  const customer = { ref: 'T_Power.CustomerID->CustomerCode', operator: 'eq', value: 'KA0021', evidence: 'KA0021' };
  const from = { ref: 'T_Power.PowerDate', operator: 'gte', value: '2024-01-01', evidence: 'tháng 1' }, to = { ...from, operator: 'lt', value: '2024-02-01' };
  const scope = context.read([], { contract: { kind: 'data', root: 'T_Power', filters: [customer, from, to] } });
  assert.match(context.prompt(scope, catalog), /"n":1,"condition":"Khách hàng = KA0021"\},\{"n":2,"condition":"Ngày ghi >= 2024-01-01, < 2024-02-01"/);
  const next = (extra, strict = true) => { const contract = { kind: 'data', root: 'T_Power', ...extra }; return { contract, ...context.apply(scope, contract, 'câu hỏi', catalog, { strict }) }; };
  const month = { ref: 'T_Power.PowerDate', operator: 'period', value: '2024-02', evidence: 'tháng 2' };
  const moved = next({ filters: [month], context: [{ n: 1, use: 'keep' }, { n: 2, use: 'replace' }] });
  assert.deepEqual(moved.contract.filters, [month, { ...customer, inherited: true }]);
  // The same limits asked of another table: through its own key, and on its own date column.
  assert.deepEqual(next({ root: 'T_Water', context: [{ n: 1, use: 'keep' }, { n: 2, use: 'keep' }] }).contract.filters.map(item => item.ref), ['T_Water.CustomerID->T_Customer.CustomerCode', 'T_Water.PowerDate', 'T_Water.PowerDate']);
  assert.equal(next({ context: [{ n: 1, use: 'drop' }, { n: 2, use: 'drop' }] }).contract.filters, undefined);
  // A follow-up that leaves a condition quotes the words of the question that do.
  assert.throws(() => next({ followup: true, context: [{ n: 1, use: 'drop' }, { n: 2, use: 'drop', evidence: 'câu hỏi' }] }), error => error.code === 'V2_CONTEXT_DROP_UNQUOTED' && /1 \(/.test(error.message) && !/2 \(/.test(error.message));
  assert.equal(next({ followup: true, context: [{ n: 1, use: 'drop' }, { n: 2, use: 'drop' }] }, false).contract.filters, undefined);
  // Broken down by customer: that condition has nothing to add.
  assert.equal(next({ groupBy: [{ ref: 'T_Power.CustomerID->CustomerCode' }], context: [{ n: 1, use: 'keep' }, { n: 2, use: 'drop', evidence: 'câu hỏi' }] }).contract.filters, undefined);
  // Not decided: asked once; after that a follow-up keeps the names it was limited to.
  assert.throws(() => next({ followup: true, filters: [month] }), error => error.code === 'V2_CONTEXT_UNSTATED' && /1: Khách hàng = KA0021/.test(error.message) && !/2: /.test(error.message));
  assert.deepEqual(next({ followup: true, filters: [month] }, false).contract.filters.map(item => item.value), ['2024-02', 'KA0021']);
  assert.equal(next({}, false).contract.filters, undefined);
  assert.throws(() => next({ context: [{ n: 1, use: 'replace' }, { n: 2, use: 'keep' }] }), { code: 'V2_CONTEXT_VALUE_MISSING' });
  assert.match(context.note(scope, { root: 'T_Power', followup: true }, catalog), /không riêng KA0021\. Số liệu này không còn giới hạn theo ngày ghi\./);
});

test('contract decoding accepts COUNT(*) and reports schema errors precisely', () => {
  const call = args => ({ tool_calls: [{ id: '1', type: 'function', function: { name: 'plan_query', arguments: JSON.stringify(args) } }] });
  assert.equal(pipeline.decode(call({ kind: 'data', root: 'M_Employee', operation: 'aggregate', measures: [{ ref: '*', aggregation: 'COUNT' }] })).measures[0].ref, '*');
  assert.throws(() => pipeline.decode(call({ kind: 'data', operation: 'sum' })), error => error.code === 'V2_CONTRACT_INVALID' && error.details.length > 0);
});

test('empty sums are reported as no data while a zero count is an answer', () => {
  const compiled = (alias, operation = 'aggregate') => ({ scope: ['Mã khách hàng = KA0021'], operation, analysis: 'none', outputs: [{ alias, kind: 'measure' }] });
  const call = rows => ({ result: { rows } });
  assert.match(pipeline.render(compiled('Tổng tiền'), call([{ 'Tổng tiền': null }]), 'q'), /^Mình không tìm thấy dữ liệu nào với mã khách hàng KA0021\. Như vậy là chưa có số liệu, không phải bằng 0\.$/);
  assert.match(pipeline.render(compiled('Số bản ghi'), call([{ 'Số bản ghi': 0 }]), 'q'), /^Có \*\*0\*\* bản ghi với mã khách hàng KA0021\.$/);
  assert.match(pipeline.render(compiled('Tổng tiền'), call([{ 'Tổng tiền': 6652704 }]), 'q'), /^Tổng tiền với mã khách hàng KA0021 là \*\*6\.652\.704\*\*\.$/);
});

test('a split list is rendered group by group, and an unknown split column falls back to one table', () => {
  const compiled = { scope: [], operation: 'list', analysis: 'none', outputs: [{ alias: 'Tên', kind: 'field' }, { alias: 'Giới tính', kind: 'field' }] };
  const rows = [{ Tên: 'An', 'Giới tính': 'Nam' }, { Tên: 'Bình', 'Giới tính': 'Nữ' }, { Tên: 'Cường', 'Giới tính': 'Nam' }, { Tên: 'Dũng', 'Giới tính': null }];
  const call = { result: { rows, columns: ['Tên', 'Giới tính'] } };
  const grouped = pipeline.render(compiled, call, 'q', ['Giới tính']);
  assert.match(grouped, /^Có \*\*4\*\* kết quả, chia theo \*\*Giới tính\*\* thành \*\*3\*\* nhóm:/);
  assert.match(grouped, /\*\*Nam \(2\)\*\*\n\n\| Tên \| Giới tính \|\n\| --- \| --- \|\n\| An \| Nam \|\n\| Cường \| Nam \|/);
  assert.match(grouped, /\*\*Nữ \(1\)\*\*\n\n[^*]+\| Bình \| Nữ \|/);
  assert.match(grouped, /\*\*Chưa xác định \(1\)\*\*/);
  assert.match(grouped, /dữ liệu còn thiếu ở \*\*Giới tính\*\* \(1\/4 dòng\)\.$/);
  const flat = pipeline.render(compiled, call, 'q', ['Phòng ban']);
  assert.doesNotMatch(flat, /nhóm|\(2\)\*\*/);
  assert.match(flat, /\| An \| Nam \|\n\| Bình \| Nữ \|/);
});

test('a list groups by its file split and by "theo X", never an aggregate or a time grain', () => {
  const list = { operation: 'list', groupBy: [{ ref: 'E.GenderID' }, { ref: 'E.Date', grain: 'month' }], output: { splitBy: 'E.DeptID' } };
  assert.deepEqual(pipeline.listGroupRefs(list), ['E.DeptID', 'E.GenderID']);
  assert.deepEqual(pipeline.listGroupRefs({ operation: 'list', groupBy: [{ ref: 'E.DeptID' }], output: { splitBy: 'E.DeptID' } }), ['E.DeptID']);
  assert.deepEqual(pipeline.listGroupRefs({ operation: 'aggregate', groupBy: [{ ref: 'E.GenderID' }], measures: [{ ref: '*', aggregation: 'COUNT' }] }), []);
  assert.deepEqual(pipeline.listGroupRefs({ groupBy: [{ ref: 'E.GenderID' }], measures: [{ ref: '*', aggregation: 'COUNT' }] }), []);
  // A ref with or without its display column names the same selected column.
  const compiled = { outputs: [{ alias: 'Tên', kind: 'field', ref: 'E.Name' }, { alias: 'Giới tính', kind: 'field', ref: 'E.GenderID->ConstantName' }] };
  assert.equal(pipeline.groupOutput(compiled, 'E.GenderID')?.alias, 'Giới tính');
  assert.equal(pipeline.groupOutput(compiled, 'E.GenderID->ConstantName')?.alias, 'Giới tính');
  assert.equal(pipeline.groupOutput(compiled, 'E.Gender'), undefined, 'a prefix of another column name is not that column');
});

test('contracts infer an omitted kind and accept numeric or boolean workflow inputs', () => {
  const call = args => ({ tool_calls: [{ id: '1', type: 'function', function: { name: 'plan_query', arguments: JSON.stringify(args) } }] });
  const workflow = pipeline.decode(call({ workflow: { templateId: 'w', inputs: { months: 3, drawChart: true }, evidence: { months: '3 tháng' } } }));
  assert.equal(workflow.kind, 'workflow');
  assert.equal(pipeline.decode(call({ root: 'T', operation: 'list', filters: [{ ref: 'T.ID', operator: 'eq', value: 7, evidence: '7' }] })).kind, 'data');
});

test('"biểu đồ" is not read as "đó": a chart request is not a follow-up by itself', () => {
  const { dependsOnPrevious } = require('../src/backend/memory/followup_policy');
  assert.equal(dependsOnPrevious('Báo cáo sản lượng điện 3 tháng gần nhất, vẽ biểu đồ'), false);
  assert.equal(dependsOnPrevious('xuất file ds đó'), true);
  assert.equal(dependsOnPrevious('vẽ biểu đồ cho danh sách trên'), true);
});

test('chart arguments come straight from compiled rows', () => {
  const compiled = { outputs: [{ alias: 'Tháng', kind: 'dimension' }, { alias: 'Tổng', kind: 'measure' }] };
  const args = pipeline.chartArgs(compiled, [{ 'Tháng': new Date('2024-01-01T00:00:00Z'), 'Tổng': 5 }, { 'Tháng': new Date('2024-02-01T00:00:00Z'), 'Tổng': '7' }], 'auto', 'q');
  assert.deepEqual(args, { type: 'line', title: 'Tổng theo tháng', labels: ['2024-01', '2024-02'], datasets: [{ label: 'Tổng', data: [5, 7] }] });
  assert.equal(pipeline.chartArgs({ outputs: [{ alias: 'Tổng', kind: 'measure' }] }, [{ 'Tổng': 1 }], 'bar', 'q'), null);
});

test('answers about shown rows are copied from the turn log, never written by the model', () => {
  const turns = [{ question: 'Danh sách nhân viên phòng CSKH', result: { columns: ['Mã nhân viên', 'Tên nhân viên'],
    preview: [['NV002', 'Demo4'], ['NV003', 'Demo2'], ['NV005', 'Demo3']] } }];
  assert.equal(pipeline.previousRows({ turn: 1, rows: [2], columns: ['Tên nhân viên'] }, turns),
    'Theo kết quả của câu “Danh sách nhân viên phòng CSKH”:\n\n- **Dòng 2:** Tên nhân viên: Demo2');
  assert.match(pipeline.previousRows({ turn: 1, rows: [1, 3] }, turns), /Dòng 1:\*\* Mã nhân viên: NV002; Tên nhân viên: Demo4\n- \*\*Dòng 3:/);
  // Rows that were not shown cannot be answered from memory.
  assert.equal(pipeline.previousRows({ turn: 1, rows: [4] }, turns), null);
  assert.equal(pipeline.previousRows({ turn: 2, rows: [1] }, turns), null);
});

test('a follow-up keeps the previous measure unless the question names the difference', () => {
  const catalog = { tables: new Map([['t_invoice', { tableName: 'T_Invoice', columns: new Map([
    ['pretotal', { name: 'PreTotal', label: 'Tiền hóa đơn trước thuế' }], ['finaltotal', { name: 'FinalTotal', label: 'Tiền hóa đơn sau thuế' }]]) }]]), relations: [] };
  const previous = { contract: { root: 'T_Invoice', operation: 'aggregate', measures: [{ ref: 'FinalTotal', aggregation: 'SUM' }] } };
  const switched = () => ({ followup: true, root: 'T_Invoice', operation: 'aggregate', measures: [{ ref: 'T_Invoice.PreTotal', aggregation: 'SUM' }] });
  const silent = switched();
  assert.deepEqual(pipeline.keepMeasures(silent, previous, 'Còn tháng 2024-01 thì sao?', catalog), { from: ['T_Invoice.PreTotal'], to: ['FinalTotal'] });
  assert.equal(silent.measures[0].ref, 'FinalTotal');
  const asked = switched();
  assert.equal(pipeline.keepMeasures(asked, previous, 'Còn tiền trước thuế thì sao?', catalog), null);
  assert.equal(asked.measures[0].ref, 'T_Invoice.PreTotal');
  assert.equal(pipeline.keepMeasures({ ...switched(), followup: false }, previous, 'q', catalog), null);
});

test('a sum that is 0 over matching records is flagged as possibly unfilled, a count is not', () => {
  const compiled = outputs => ({ scope: [], operation: 'aggregate', analysis: 'none', outputs });
  const sum = pipeline.render(compiled([{ alias: 'Tiền điện', kind: 'measure', aggregation: 'SUM' }]), { result: { rows: [{ 'Tiền điện': 0 }] } }, 'q');
  assert.match(sum, /^Tiền điện là \*\*0\*\*\.\n\nLưu ý: \*\*Tiền điện\*\* bằng 0 ở mọi bản ghi khớp điều kiện/);
  const count = pipeline.render(compiled([{ alias: 'Số bản ghi', kind: 'measure', aggregation: 'COUNT' }]), { result: { rows: [{ 'Số bản ghi': 0 }] } }, 'q');
  assert.ok(!/Lưu ý/.test(count));
});

test('a follow-up that only states the change inherits the rest of the previous contract', () => {
  const previous = { question: 'Phát hiện tháng bất thường của KA0021 trong 24 tháng', contract: { root: 'T_Invoice', operation: 'aggregate', analysis: 'anomaly',
    measures: [{ ref: 'T_Invoice.Qty', aggregation: 'SUM' }], groupBy: [{ ref: 'T_Invoice.DocDate', grain: 'month' }],
    filters: [{ ref: 'T_Invoice.CustomerID->CustomerCode', operator: 'eq', value: 'KA0021', evidence: 'KA0021' }] } };
  const contract = { kind: 'data', filters: [{ ref: 'T_Invoice.CustomerID->CustomerCode', operator: 'eq', value: 'KA0021', evidence: 'KA0021' },
    { ref: 'T_Invoice.DocDate', operator: 'period', value: '2024', evidence: 'năm 2024' }] };
  const filled = pipeline.completeFollowup(contract, previous, 'Vậy tìm trong năm 2024 đi');
  assert.deepEqual(filled, ['root', 'operation', 'analysis', 'measures', 'groupBy', 'inherited:T_Invoice.CustomerID->CustomerCode']);
  assert.equal(contract.followup, true);
  assert.equal(contract.filters[0].inherited, true);
  assert.equal(contract.filters[1].inherited, undefined);
  // A complete independent contract is left alone.
  assert.deepEqual(pipeline.completeFollowup({ kind: 'data', root: 'M_Employee', operation: 'list' }, previous, 'ds nv'), []);
});

test('a v2 table keeps the compiler labels, heads a metric with its unit and formats months and measures', () => {
  const compiled = { scope: [], operation: 'aggregate', analysis: 'none', outputs: [{ alias: 'Tháng', kind: 'dimension', grain: 'month' },
    { alias: 'Sản lượng điện mua vào', kind: 'measure', aggregation: 'SUM', column: 'TotalQty', metric: 'dien_mua_san_luong', unit: 'kWh' },
    { alias: 'Số bản ghi', kind: 'measure', aggregation: 'COUNT' }] };
  const rows = [{ 'Tháng': new Date('2024-01-01T00:00:00Z'), 'Sản lượng điện mua vào': 40085700, 'Số bản ghi': 1200 },
    { 'Tháng': '2024-02-01T00:00:00.000Z', 'Sản lượng điện mua vào': 22952700, 'Số bản ghi': 1100 }];
  const reply = pipeline.render(compiled, { result: { rows, displayNames: { 'Sản lượng điện mua vào': 'Tổng Tổng sản lượng' } } }, 'q');
  assert.match(reply, /\| Tháng \| Sản lượng điện mua vào \(kWh\) \| Số bản ghi \|/);
  assert.match(reply, /\| 01\/2024 \| 40\.085\.700 \| 1\.200 \|\n\| 02\/2024 \| 22\.952\.700 \| 1\.100 \|/);
  assert.doesNotMatch(reply, /Tổng Tổng/);
  assert.ok(rows[0]['Tháng'] instanceof Date, 'the verified rows are not changed');
});

test('a contract cut off mid-JSON is rejected with what came back and why it stopped', () => {
  let error;
  try { pipeline.decode({ content: '{"kind":"data","root":"T_TelecomLicense","also":[{"root":"T_RF', finish_reason: 'MAX_TOKENS' }); } catch (caught) { error = caught; }
  assert.equal(error.code, 'V2_CONTRACT_INVALID');
  assert.deepEqual(error.details, [' must be object']);
  assert.equal(error.received.finishReason, 'MAX_TOKENS');
  assert.match(error.received.sample, /^\{"kind":"data","root":"T_TelecomLicense"/);
});

test('answers lead with the result: the scope is part of the sentence and the method follows it', () => {
  const compiled = { scope: ['Nhà mạng = Viettel', 'Công nghệ sử dụng = 4G'], scopeInfo: { 'Nhà mạng = Viettel': { owner: true }, 'Công nghệ sử dụng = 4G': {} }, operation: 'aggregate', analysis: 'none',
    outputs: [{ alias: 'Số lượng trạm BTS 4G', kind: 'measure', aggregation: 'COUNT', column: 'BTSStationID' }] };
  const reply = pipeline.render(compiled, { result: { rows: [{ 'Số lượng trạm BTS 4G': 9444 }] } }, 'q');
  assert.equal(reply, 'Số lượng trạm BTS 4G của nhà mạng Viettel là **9.444**.\n\nCách tính: Số lượng trạm BTS 4G: đếm BTSStationID.');
  // An unnamed count reads as records found; "Phường/xã = Phường Vũng Tàu" reads "Phường Vũng Tàu".
  const count = pipeline.render({ ...compiled, scope: ['Phường/xã = Phường Vũng Tàu'],
    outputs: [{ alias: 'Số bản ghi', kind: 'measure', aggregation: 'COUNT' }] }, { result: { rows: [{ 'Số bản ghi': 432 }] } }, 'q');
  assert.equal(count, '**Phường Vũng Tàu** có **432** bản ghi phù hợp.');
  // A scope too long for a sentence stays a note under the answer.
  const long = pipeline.render({ ...compiled, scope: ['Chỉ tiêu: theo định nghĩa chỉ tiêu (Status = 1)'],
    outputs: [{ alias: 'Số trạm', kind: 'measure', aggregation: 'COUNT' }] }, { result: { rows: [{ 'Số trạm': 5 }] } }, 'q');
  assert.equal(long, 'Số trạm là **5**.\n\nPhạm vi: Chỉ tiêu: theo định nghĩa chỉ tiêu (Status = 1).');
});

test('the one row of a ranking names the winner, and a ranked table says its order in words', () => {
  const compiled = { scope: [], operation: 'aggregate', analysis: 'none', sql: 'SELECT TOP 1 t1.[WardName] AS [Phường/xã], COUNT(*) AS [Số trạm BTS] FROM [dbo].[T_BTS] t0 GROUP BY t1.[WardName] ORDER BY [Số trạm BTS] DESC',
    outputs: [{ alias: 'Phường/xã', kind: 'dimension' }, { alias: 'Số trạm BTS', kind: 'measure', aggregation: 'COUNT' }] };
  const top = pipeline.render(compiled, { args: { sql: compiled.sql }, result: { rows: [{ 'Phường/xã': 'Phường Sài Gòn', 'Số trạm BTS': 460 }] } }, 'q');
  assert.equal(top, '**Phường Sài Gòn** có số trạm BTS cao nhất: **460**.');
  const sql = compiled.sql.replace('TOP 1', 'TOP 3').replace('DESC', 'ASC');
  const rows = [{ 'Phường/xã': 'Xã A', 'Số trạm BTS': 6 }, { 'Phường/xã': 'Xã B', 'Số trạm BTS': 25 }, { 'Phường/xã': 'Xã C', 'Số trạm BTS': 28 }];
  const list = pipeline.render({ ...compiled, sql }, { args: { sql }, result: { rows } }, 'q');
  assert.match(list, /^Có \*\*3\*\* kết quả, xếp theo số trạm BTS từ thấp lên cao:\n\n\| Phường\/xã \| Số trạm BTS \|/);
  assert.ok(!/Đã tra cứu được|Thông tin gồm|Thứ tự truy vấn/.test(list));
  // An alphabetical order on a column the table does not show is not described.
  const byName = 'SELECT t1.[MNO] AS [Nhà mạng], COUNT(*) AS [Số trạm BTS] FROM [dbo].[T_BTS] t0 GROUP BY t1.[MNO] ORDER BY t1.[MNO]';
  const names = pipeline.render({ ...compiled, sql: byName, outputs: [{ alias: 'Nhà mạng', kind: 'dimension' }, { alias: 'Số trạm BTS', kind: 'measure', aggregation: 'COUNT' }] },
    { args: { sql: byName }, result: { rows: [{ 'Nhà mạng': 'Mobifone', 'Số trạm BTS': 5328 }, { 'Nhà mạng': 'Viettel', 'Số trạm BTS': 9444 }] } }, 'q');
  assert.match(names, /^Có \*\*2\*\* kết quả:\n\n/);
});

test('several kinds counted the same way are one short answer, not a section per kind', () => {
  const flow = (root, label, value) => ({ compiled: { root, scope: [`${label} chứa "eco"`], outputs: [{ alias: 'Số bản ghi', kind: 'measure', aggregation: 'COUNT' }] },
    call: { success: true, result: { rows: [{ 'Số bản ghi': value }] } } });
  const names = { A: 'Giấy phép viễn thông', B: 'Giấy phép mạng nội bộ', C: 'Giấy phép đài tàu' };
  const name = compiled => names[compiled.root];
  const found = pipeline.countSummary([flow('A', 'Doanh nghiệp', 0), flow('B', 'Tổ chức', 18), flow('C', 'Tổ chức/cá nhân', 1)], name);
  assert.equal(found, 'Tìm thấy dữ liệu khớp “eco” ở 2/3 loại:\n\n- **Giấy phép mạng nội bộ:** 18\n- **Giấy phép đài tàu:** 1\n\nKhông có kết quả ở: Giấy phép viễn thông.');
  const none = pipeline.countSummary([flow('A', 'Doanh nghiệp', 0), flow('B', 'Tổ chức', 0)], name);
  assert.equal(none, 'Không tìm thấy dữ liệu nào khớp “eco” trong 2 loại đã kiểm tra: Giấy phép viễn thông, Giấy phép mạng nội bộ.');
  // A failed flow or a grouped one keeps the sections.
  assert.equal(pipeline.countSummary([flow('A', 'Doanh nghiệp', 0), { ...flow('B', 'Tổ chức', 1), call: { success: false } }], name), null);
});
