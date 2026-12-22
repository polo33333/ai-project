'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const root = '../src/backend/';
const { words, note, rangeWords } = require(`${root}agent/pipeline/scope_words`);
const { compile } = require(`${root}agent/pipeline/query_compiler`);
const catalogApi = require(`${root}agent/pipeline/query_catalog`);

const owner = { owner: true };
const said = (...parts) => words({ scope: parts.map(([text]) => text), scopeInfo: Object.fromEntries(parts.map(([text, info]) => [text, info || {}])) });

test('a period is said the way people say it', () => {
  for (const [text, expected] of [['01/01/2025 – trước 01/01/2026', 'trong năm 2025'], ['01/11/2026 – trước 01/12/2026', 'trong tháng 11/2026'], ['01/12/2026 – trước 01/01/2027', 'trong tháng 12/2026'],
    ['01/07/2026 – trước 01/10/2026', 'trong quý 3/2026'], ['01/08/2026 – trước 01/11/2026', 'từ 01/08/2026 đến 31/10/2026'], ['22/12/2026 – trước 23/12/2026', 'là 22/12/2026'],
    ['14/12/2026 – trước 21/12/2026', 'từ 14/12/2026 đến 20/12/2026'], ['28/02/2028 – trước 01/03/2028', 'từ 28/02/2028 đến 29/02/2028'], ['26/11/2026 – 26/12/2026', 'từ 26/11/2026 đến 26/12/2026'],
    ['sau 01/11/2026 – trước 05/11/2026', 'sau 01/11/2026 đến trước 05/11/2026'], ['cộng khoảng cách', null]]) assert.equal(rangeWords(text), expected, text);
  assert.equal(said(['Ngày ghi: 01/01/2024 – trước 01/02/2024; 01/02/2024 – trước 01/03/2024']).after('có'), ' có ngày ghi trong tháng 1/2024 và trong tháng 2/2024');
  assert.equal(note('Sắp hết hạn: 26/11/2026 – 26/12/2026'), 'Sắp hết hạn từ 26/11/2026 đến 26/12/2026');
});

test('whose data it is comes first, what the records are like after it', () => {
  const both = said(['Công nghệ sử dụng = 4G'], ['Nhà mạng = Viettel', owner]);
  assert.equal(both.after('có', 'Số trạm BTS'), ' của nhà mạng Viettel có công nghệ sử dụng 4G');
  assert.equal(both.after('có', 'Số trạm BTS 4G'), ' của nhà mạng Viettel', 'not said twice');
  assert.equal(both.after('có', 'Số trạm BTS 4GB'), ' của nhà mạng Viettel có công nghệ sử dụng 4G', 'only whole words count as said');
  assert.deepEqual([both.subject, both.rest], ['Nhà mạng Viettel', ' với công nghệ sử dụng 4G']);
  const place = said(['Nhà mạng: Viettel, Mobifone', { ...owner, values: ['Viettel', 'Mobifone'] }], ['Phường/xã = Phường Sài Gòn']);
  assert.equal(place.subject, 'Nhà mạng Viettel và Mobifone, Phường Sài Gòn');
  assert.equal(said(['Công nghệ sử dụng: 3G, 5G', { values: ['3G', '5G'] }]).after('có'), ' có công nghệ sử dụng 3G hoặc 5G');
  assert.equal(said(['Tên doanh nghiệp/tổ chức = Viettel Thành phố Hồ Chí Minh']).after('với'), ' của doanh nghiệp/tổ chức Viettel Thành phố Hồ Chí Minh');
});

test('comparisons, searches and empty values read as words', () => {
  for (const [text, expected, info] of [['Chiều cao cột (m) > 40', 'chiều cao cột trên 40 m'], ['Số tiền >= 1500000', 'số tiền từ 1.500.000 trở lên'], ['Ngày hết hạn >= 26/11/2026', 'ngày hết hạn từ 26/11/2026 trở đi'],
    ['Ngày hết hạn < 26/11/2026', 'ngày hết hạn trước 26/11/2026'], ['Mã số thuế (mã số doanh nghiệp) = 03176209', 'mã số thuế 03176209'], ['Địa chỉ chứa "Lê Lợi"', 'địa chỉ chứa “Lê Lợi”'],
    ['Nhà mạng không phải: Viettel', 'nhà mạng khác Viettel'], ['Ngày hết hạn trống', 'ngày hết hạn còn trống'], ['Ngày hết hạn có giá trị', 'ngày hết hạn đã có dữ liệu']])
    assert.equal(said([text, info]).after('với'), ` với ${expected}`, text);
  assert.equal(said(['Tình trạng hoạt động = Đang hoạt động']).after('có'), ' có tình trạng hoạt động là Đang hoạt động');
  // Part of a name may match many: it is said behind the noun and never opens the sentence as if it were one.
  const company = said(['Doanh nghiệp chủ quản trạm chứa "MobiFone"', { owner: true, named: true }]), route = said(['Tên tuyến chứa "Nguyễn Gia Trí"']);
  assert.deepEqual([company.subject, company.rest, company.after('có')], ['', ' với doanh nghiệp chủ quản trạm có tên chứa “MobiFone”', ' của doanh nghiệp chủ quản trạm có tên chứa “MobiFone”']);
  assert.deepEqual([route.subject, route.rest, route.after('có')], ['', ' với tên tuyến chứa “Nguyễn Gia Trí”', ' của tuyến có tên chứa “Nguyễn Gia Trí”']);
});

test('a definition stays under the answer, and what does not fit a sentence is listed', () => {
  const route = said(['Tên tuyến = Nguyễn Gia Trí'], ['Chiều dài tuyến (km): cộng khoảng cách giữa các điểm', { note: true }]);
  assert.deepEqual([route.subject, route.notes], ['Tuyến Nguyễn Gia Trí', ['Chiều dài tuyến (km): cộng khoảng cách giữa các điểm']]);
  assert.equal(said([`Tên = ${'A'.repeat(120)}`]), null);
  assert.equal(words({ scope: ['Chỉ tiêu: theo định nghĩa (Status = 1)'] }), null, 'nobody said what it is');
  assert.equal(said(...['A', 'B', 'C', 'D', 'E'].map(name => [`${name} = 1`])), null);
});

test('the compiler tells whose data it is from the relationships, not from names', () => {
  const column = (columnName, dataType, displayName) => ({ columnName, dataType, displayName, isPrimaryKey: columnName === 'ID' });
  const table = (tableName, entity, ...columns) => ({ tableId: `s::${tableName}`, tableName, schemaName: 'dbo', dbSourceId: 's', isActive: true, semanticModel: { entity }, columns: [column('ID', 'INT', 'ID'), ...columns] });
  const tables = [table('Rec', 'Phiếu', column('A1', 'INT', 'x'), column('B1', 'INT', 'y'), column('C1', 'INT', 'z')), table('Rec2', 'Phiếu khác', column('A1', 'INT', 'x')),
    table('Who', 'Bên', column('Name', 'NVARCHAR', 'Tên bên'), column('Brand', 'NVARCHAR', 'Thương hiệu')), table('Kinds', 'Danh mục', column('Name', 'NVARCHAR', 'Tên danh mục'))];
  const relation = (sourceTable, sourceColumn, targetTable, businessRole) => ({ id: `${sourceTable}.${sourceColumn}`, revision: 1, sourceTable, targetTable, columnPairs: [{ sourceColumn, targetColumn: 'ID' }], cardinality: 'many-to-one', displayColumn: 'Name', businessRole });
  const relationships = { verifiedRelationships: () => [relation('Rec', 'A1', 'Who', 'Bên lập'), relation('Rec2', 'A1', 'Who', 'Bên lập'), relation('Rec', 'B1', 'Kinds', 'Màu'), relation('Rec', 'C1', 'Kinds', 'Cỡ')] };
  const catalog = catalogApi.build({ dbSourceId: 's', tableDirectory: tables.map(item => ({ tableName: item.tableName, entity: item.semanticModel.entity })), selectedTables: ['Rec', 'Who', 'Kinds'] },
    { dictionary: { getGroupedTables: () => tables }, relationships, policy: [], metrics: [] });
  const eq = (ref, value) => ({ ref, operator: 'eq', value, evidence: value });
  const compiled = compile({ root: 'Rec', operation: 'aggregate', measures: [{ ref: '*', aggregation: 'COUNT', label: 'Số phiếu' }],
    filters: [eq('Rec.B1->Name', 'Đỏ'), eq('Rec.A1->Who.Brand', 'Zeta')] }, catalog, { question: 'số phiếu Đỏ của Zeta' });
  assert.deepEqual(compiled.scope, ['Màu = Đỏ', 'Thương hiệu = Zeta']);
  assert.equal(words(compiled).after('có'), ' của thương hiệu Zeta có màu Đỏ');
});
