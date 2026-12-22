'use strict';

// Phase 5.1/5.2: finding and repairing the JSON in model answers. Each sample is what models
// write in practice (prose around it, fences, reasoning tags, cut-off answers, Python-style
// literals); `expect` is the value, or null when there is no JSON to find.
const test = require('node:test');
const assert = require('node:assert/strict');
const { extract, stripReasoning, balanced } = require('../src/backend/llm/strategies/json_extract');
const { repair } = require('../src/backend/llm/strategies/json_repair');

const SAMPLES = [
  // clean
  ['bare object', '{"kind":"data","root":"T_BTS"}', { kind: 'data', root: 'T_BTS' }, 'text'],
  ['bare with spaces', '  \n {"a": 1}\n ', { a: 1 }, 'text'],
  ['nested', '{"a":{"b":[1,2,{"c":null}]}}', { a: { b: [1, 2, { c: null }] } }, 'text'],
  ['unicode', '{"tên":"Trạm BTS Hà Nội","số":3}', { tên: 'Trạm BTS Hà Nội', số: 3 }, 'text'],
  ['escaped quotes', '{"q":"nói \\"xin chào\\""}', { q: 'nói "xin chào"' }, 'text'],
  // fences and prose
  ['fenced json', '```json\n{"a":1}\n```', { a: 1 }, 'fenced'],
  ['fenced no lang', '```\n{"a":2}\n```', { a: 2 }, 'fenced'],
  ['fenced upper', '```JSON\n{"a":3}\n```', { a: 3 }, 'fenced'],
  ['prose before', 'Đây là kết quả:\n{"a":4}', { a: 4 }, 'balanced'],
  ['prose after', '{"a":5}\nHy vọng hữu ích.', { a: 5 }, 'balanced'],
  ['prose both', 'Kết quả {"a":6} như trên.', { a: 6 }, 'balanced'],
  ['prose then fence', 'Mình trả lời:\n```json\n{"a":7}\n```\nCảm ơn.', { a: 7 }, 'fenced'],
  ['fence not closed', 'Kết quả:\n```json\n{"a":8}', { a: 8 }, 'fenced'],
  ['braces in prose before', 'Dùng dạng {x} nhé. {"a":9}', { a: 9 }, 'balanced'],
  ['brace inside string', 'Ok {"text":"có dấu } trong chuỗi","n":1}', { text: 'có dấu } trong chuỗi', n: 1 }, 'balanced'],
  ['two objects takes first', '{"a":1} và {"b":2}', { a: 1 }, 'balanced'],
  // reasoning tags
  ['think tag', '<think>Người dùng hỏi số trạm...</think>{"a":10}', { a: 10 }, 'text'],
  ['think tag with braces', '<think>có thể là {"a":0}</think>\n{"a":11}', { a: 11 }, 'text'],
  ['think not closed before json', '<think>suy nghĩ dài', null],
  ['close tag only', 'phần suy nghĩ bị cắt</think>{"a":12}', { a: 12 }, 'text'],
  ['thinking tag', '<thinking>x</thinking>```json\n{"a":13}\n```', { a: 13 }, 'fenced'],
  // syntax repair
  ['trailing comma object', '{"a":1,"b":2,}', { a: 1, b: 2 }, 'text', true],
  ['trailing comma array', '{"a":[1,2,],}', { a: [1, 2] }, 'text', true],
  ['single quotes', "{'a': 'một', 'b': 2}", { a: 'một', b: 2 }, 'text', true],
  ['single quote with apostrophe escape', "{'a': 'it\\'s'}", { a: "it's" }, 'text', true],
  ['double quote inside single', "{'a': 'nói \"hi\"'}", { a: 'nói "hi"' }, 'text', true],
  ['line comment', '{\n  "a": 1, // số trạm\n  "b": 2\n}', { a: 1, b: 2 }, 'text', true],
  ['block comment', '{"a": /* ghi chú */ 1}', { a: 1 }, 'text', true],
  ['python literals', "{'ok': True, 'missing': None, 'bad': False}", { ok: true, missing: null, bad: false }, 'text', true],
  ['bare keys', '{kind: "data", root: "T_BTS"}', { kind: 'data', root: 'T_BTS' }, 'text', true],
  ['raw newline in string', '{"a":"dòng 1\ndòng 2"}', { a: 'dòng 1\ndòng 2' }, 'text', true],
  ['raw tab in string', '{"a":"x\ty"}', { a: 'x\ty' }, 'text', true],
  // cut-off answers
  ['cut after value', '{"a":1,"b":2', { a: 1, b: 2 }, 'text', true],
  ['cut inside string', '{"a":"chưa xo', { a: 'chưa xo' }, 'text', true],
  ['cut after comma', '{"a":1,', { a: 1 }, 'text', true],
  ['cut after colon', '{"a":1,"b":', { a: 1, b: null }, 'text', true],
  ['cut after key', '{"a":1,"b"', { a: 1, b: null }, 'text', true],
  ['cut nested', '{"a":{"b":[1,2', { a: { b: [1, 2] } }, 'text', true],
  ['cut in fence', '```json\n{"filters":[{"ref":"x","op":"eq"', { filters: [{ ref: 'x', op: 'eq' }] }, 'fenced', true],
  ['cut after prose', 'Kết quả: {"a":1,"b":[3', { a: 1, b: [3] }, 'truncated', true],
  ['missing inner closer', '{"a":[1,2}', { a: [1, 2] }, 'text', true],
  // nothing to find
  ['plain prose', 'Xin lỗi, tôi không hiểu câu hỏi.', null],
  ['empty', '', null],
  ['array when object wanted', '[1,2,3]', null],
  ['number only', '42', null],
  ['broken beyond repair', '{"a" "b" "c"}', null],
];

test(`extracts and repairs JSON in ${SAMPLES.length} model answers`, () => {
  assert.ok(SAMPLES.length >= 40);
  for (const [name, input, expected, source, repaired = false] of SAMPLES) {
    const found = extract(input);
    if (expected === null) { assert.equal(found.ok, false, name); continue; }
    assert.equal(found.ok, true, `${name}: ${found.error}`);
    assert.deepEqual(found.value, expected, name);
    if (source) assert.equal(found.source, source, `${name} source`);
    assert.equal(found.repaired, repaired, `${name} repaired`);
  }
});

test('answers as objects: native value, tool arguments, then the text', () => {
  assert.equal(extract({ kind: 'data' }).source, 'native');
  const fromTool = extract({ content: 'bỏ qua {"x":1}', tool_calls: [{ function: { name: 'plan_query', arguments: '{"kind":"chat",}' } }] });
  assert.deepEqual([fromTool.value, fromTool.source, fromTool.repaired], [{ kind: 'chat' }, 'tool_args', true]);
  assert.equal(extract({ content: '', tool_calls: [{ name: 'chart', args: { type: 'bar' } }] }, { toolName: 'chart' }).value.type, 'bar');
  assert.deepEqual(extract({ content: '{"y":2}', tool_calls: [{ function: { name: 'other', arguments: '{}' } }] }, { toolName: 'plan_query' }).value, { y: 2 },
    'a call to another tool is not the answer');
  assert.deepEqual(extract('Danh sách: [1, 2,]', { want: 'array' }).value, [1, 2]);
  assert.equal(extract({ content: null }).ok, false);
});

test('helpers: reasoning tags, balanced scan, repair reports what it changed', () => {
  assert.equal(stripReasoning('<think>a</think> b <reasoning>c</reasoning>d'), 'b d');
  assert.equal(stripReasoning('trả lời', [['<t>', '</t>']]), 'trả lời');
  assert.equal(balanced('x {"a":"}"} y').text, '{"a":"}"}');
  assert.equal(balanced('không có'), null);
  assert.deepEqual(repair('{"a":1}').changes, []);
  assert.deepEqual(repair("{'a':1,}").changes.sort(), ['single_quotes', 'trailing_comma']);
  assert.equal(repair('{"a":[1').text, '{"a":[1]}');
  assert.equal(repair('{"a":1}}').changes.includes('stray_closer'), true);
});
