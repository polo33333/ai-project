'use strict';
// Synthetic workbooks for the spreadsheet tests. No customer data; every value is generated here.
const XLSX = require('xlsx');

const toBuffer = book => XLSX.write(book, { type: 'buffer', bookType: 'xlsx', cellStyles: true });
function workbook(sheets) {
  const book = XLSX.utils.book_new();
  for (const [name, content] of Object.entries(sheets)) {
    const sheet = Array.isArray(content) ? XLSX.utils.aoa_to_sheet(content) : content;
    XLSX.utils.book_append_sheet(book, sheet, name);
  }
  return book;
}
const xlsx = sheets => toBuffer(workbook(sheets));
const limits = (overrides = {}) => ({ maxRows: 500000, maxCells: 10000000, ...overrides });

// Three linked sheets. A purchase row names a code inside free text, and that code appears in a
// note column of the sales sheet. Keys differ in leading zeros, case and spacing on purpose.
function linkedLedger({ purchases = 40, sales = 400 } = {}) {
  const code = i => `${['AB', 'CD', 'EF'][i % 3]}${String(20000000 + i)}`;
  const summary = [['Công ty Mẫu - Bảng tổng hợp'], [],
    ['Đầu vào', '', 'Đầu ra', '', ''], ['Số phiếu', 'Bên bán', 'Số phiếu', 'Ngày', 'Trị giá']];
  const purchaseRows = [['Số CT', 'Đơn vị', 'Nội dung']];
  for (let i = 0; i < purchases; i++) {
    const number = String(1000 + i);
    summary.push([number, `Nhà cung cấp ${i % 7}`, null, null, null]);
    purchaseRows.push([`00${number}`, `  NHÀ CUNG CẤP ${i % 7} `, `Phí xử lý lô ${code(i)} tháng ${i % 12 + 1}`]);
  }
  const salesRows = [['Số HĐ bán', 'Ngày HĐ', 'Khách hàng', 'Trước thuế', 'Ghi chú']];
  for (let i = 0; i < sales; i++) salesRows.push([`B${i}`, 43831 + i, `Khách ${i % 11}`, 100 + i, `Hồ sơ ${code(i)}`]);
  const summarySheet = XLSX.utils.aoa_to_sheet(summary);
  summarySheet['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: 4 } }, { s: { r: 2, c: 0 }, e: { r: 2, c: 1 } }, { s: { r: 2, c: 2 }, e: { r: 2, c: 4 } }];
  const salesSheet = XLSX.utils.aoa_to_sheet(salesRows);
  for (let i = 0; i < sales; i++) salesSheet[`B${i + 2}`].z = 'dd/mm/yyyy';
  return { sheets: { 'Tổng hợp': summarySheet, 'Mua vào': purchaseRows, 'Bán ra': salesSheet }, code };
}

module.exports = { xlsx, workbook, toBuffer, limits, linkedLedger };
