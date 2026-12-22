'use strict';

// 22/12/2026: a name typed slightly wrong is matched to a stored value (agent/pipeline/near_values.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const near = require('../src/backend/agent/pipeline/near_values');

const operators = { small: true, values: ['Viettel', 'Mobifone', 'Vinaphone', 'Vietnamobile'] };
const wards = { small: true, values: ['Phường Phú Nhuận', 'Phường Tân Bình', 'Phường Tân Hùng', 'Phường Tân Sơn Hòa', 'Phường 1', 'Phường 2'] };

test('a slip of the keyboard finds the one value it can be', () => {
  for (const [typed, value] of [['viettek', 'Viettel'], ['vietel', 'Viettel'], ['viet tel', 'Viettel'], ['mobiphone', 'Mobifone'], ['vinafone', 'Vinaphone'], ['vietnammobile', 'Vietnamobile']])
    assert.deepEqual(near.nearest(typed, operators), { match: value }, typed);
  for (const [typed, value] of [['phunogwf phú nhuận', 'Phường Phú Nhuận'], ['phuong phu nhuan', 'Phường Phú Nhuận'], ['phường tân sơn hoà', 'Phường Tân Sơn Hòa'], ['phuong 2', 'Phường 2']])
    assert.deepEqual(near.nearest(typed, wards), { match: value }, typed);
});

test('every one-letter slip of a name finds that name or asks, never another one', () => {
  for (const stored of [operators, wards]) for (const value of stored.values) for (let at = 0; at < value.length; at++) {
    if (/\d/.test(value[at])) continue;
    for (const typed of [value.slice(0, at) + value.slice(at + 1), `${value.slice(0, at)}k${value.slice(at + 1)}`]) {
      const result = near.nearest(typed, stored);
      assert.ok(!result.match || result.match === value, `${typed} → ${result.match}`);
    }
  }
});

test('another real name is asked about, and an unlike one is not matched', () => {
  assert.deepEqual(near.nearest('phường tân định', wards), { choices: ['Phường Tân Bình'] });
  assert.deepEqual(near.nearest('phường tân hưng', wards), { choices: ['Phường Tân Hùng'] });
  assert.deepEqual(near.nearest('viettel', operators), { exists: true });
  for (const typed of ['fpt', 'vina', 'gtel']) assert.deepEqual(near.nearest(typed, operators), {}, typed);
});

test('codes and numbers are never corrected', () => {
  assert.deepEqual(near.nearest('phường 3', wards), {});
  for (const [typed, stored] of [['12345/GP-SKHCN', '12346/GP-SKHCN'], ['KA0021', 'KA0022'], ['5G', '4G'], ['0312345678', '0312345679'], ['12345/GP-SKHCM', '12345/GP-SKHCN']])
    assert.deepEqual(near.nearest(typed, { small: true, values: [stored] }), {}, typed);
});

test('a value of a large column (company names) is proposed, never put in', () => {
  const stored = { small: false, values: ['CÔNG TY TNHH AN PHÁT'] };
  assert.deepEqual(near.nearest('công ty tnhh an phat', stored), { choices: ['CÔNG TY TNHH AN PHÁT'] });
  assert.deepEqual(near.nearest('an phatt', stored, { contains: true }), { choices: ['CÔNG TY TNHH AN PHÁT'] });
});

test('a large column is searched by pieces of the name, quotes escaped', async () => {
  const queries = [];
  const read = async sql => { queries.push(sql); return queries.length === 1 ? Array.from({ length: 501 }, (_, index) => ({ v: `Tên ${index}` })) : [{ v: "CÔNG TY O'NEIL ĐẠI PHÁT" }]; };
  const result = await near.suggest({ target: { schemaName: 'dbo', table: 'T_Org', column: 'Name' }, typed: "cong ty o'neil đại phatt", read });
  assert.match(result.clarify, /Ý bạn là \*\*CÔNG TY O'NEIL ĐẠI PHÁT\*\*/);
  assert.equal(queries.length, 2);
  assert.match(queries[1], /COLLATE Vietnamese_CI_AI LIKE N'%/);
  assert.ok(!/[^']'neil/.test(queries[1]) && !/LIKE N'[^']*d[^']*'/.test(queries[1]), 'đ and d both match');
});

test('nothing is said about a value that could not be looked up', async () => {
  const target = { table: 'T_Org', column: 'Name' };
  assert.deepEqual(await near.suggest({ target, typed: 'viettek', read: async () => null }), { exists: true });
  assert.deepEqual(await near.suggest({ target, typed: 'abc', read: async () => Array.from({ length: 501 }, (_, index) => ({ v: `Tên ${index}` })) }), { exists: true });
});
