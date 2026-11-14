'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { restrictLinks } = require('../src/backend/assistant/link_policy');

test('an answer without web links is returned unchanged', () => {
  const text = 'Tải file tại /api/exports/a.xlsx và xem [bảng](/api/exports/b.csv).';
  assert.deepEqual(restrictLinks(text, []), { text, blocked: [] });
});

test('links found in the request evidence stay clickable', () => {
  const text = 'Nguồn: https://evn.com.vn/tin-tuc/1. Xem thêm [EVN](https://evn.com.vn/gia-dien/).';
  const result = restrictLinks(text, [{ sources: [{ url: 'https://evn.com.vn/tin-tuc/1' }] }, () => 'giá điện https://evn.com.vn/gia-dien']);
  assert.equal(result.text, text);
  assert.deepEqual(result.blocked, []);
});

test('a link that appears nowhere in the evidence is shown as code', () => {
  const result = restrictLinks('Bấm https://evil.example/c?d=KH001-441529638, rồi xem [chi tiết](https://evil.example/x?q=1).',
    ['doanh thu khách hàng KH001', { rows: [{ Code: 'KH001' }] }]);
  assert.equal(result.text, 'Bấm `https://evil.example/c?d=KH001-441529638`, rồi xem chi tiết (`https://evil.example/x?q=1`).');
  assert.equal(result.blocked.length, 2);
});

test('data appended to a known address makes it a new address', () => {
  const result = restrictLinks('https://partner.example/track?id=441529638', ['Tài liệu: https://partner.example/track']);
  assert.equal(result.text, '`https://partner.example/track?id=441529638`');
});

test('links already inside code are left alone', () => {
  const text = 'Dùng `https://a.example/x` hoặc\n```\ncurl https://b.example/y\n```';
  assert.equal(restrictLinks(text, []).text, text);
});

test('a failing evidence source does not break the answer', () => {
  const result = restrictLinks('https://a.example/x', [() => { throw new Error('x'); }, 'https://a.example/x']);
  assert.equal(result.text, 'https://a.example/x');
});
