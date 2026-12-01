'use strict';

// Internal record ids are not shown to readers; the rows keep them for follow-ups and record buttons.
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildSqlRowsFallbackReply, isTechnicalId, asksForIdentifiers } = require('../src/backend/agent/harness/grounded_reply');

test('record id columns are recognized by label or raw name, business codes are not', () => {
  for (const [column, label] of [['ID điểm wifi'], ['WifiID'], ['BTSStationID'], ['id'], ['x', 'ID trạm BTS']]) assert.equal(isTechnicalId(column, label), true, column + label);
  for (const column of ['Mã điểm wifi', 'Tên điểm wifi', 'Số giấy phép', 'Địa chỉ', 'Video', 'PAID']) assert.equal(isTechnicalId(column), false, column);
  assert.equal(asksForIdentifiers('cho tôi ID của các điểm wifi'), true);
  assert.equal(asksForIdentifiers('các điểm wifi ở Phú Nhuận'), false);
});

test('a WiFi list shows names and addresses without the internal id; the rows are untouched', () => {
  const rows = [{ 'ID điểm wifi': 187, 'Tên điểm wifi': 'Openwifi Hành Chính Công', 'Địa chỉ': '159 Nguyễn Văn Trỗi' },
    { 'ID điểm wifi': 262, 'Tên điểm wifi': 'Openwifi TT Cung Ứng', 'Địa chỉ': '20 Hoàng Minh Giám' }];
  const reply = buildSqlRowsFallbackReply({ result: { rows } }, {}, { forceTable: true });
  assert.match(reply, /\| Tên điểm wifi \| Địa chỉ \|/);
  assert.doesNotMatch(reply, /ID điểm wifi|187|262/);
  assert.equal(rows[0]['ID điểm wifi'], 187);
  // Asked for, or the only column: shown.
  assert.match(buildSqlRowsFallbackReply({ result: { rows } }, {}, { forceTable: true, showIdentifiers: true }), /\| ID điểm wifi \|/);
  assert.match(buildSqlRowsFallbackReply({ result: { rows: [{ WifiID: 5 }, { WifiID: 6 }] } }, {}, { forceTable: true }), /\| WifiID \|\n\| --- \|\n\| 5 \|/);
});
