'use strict';
// Commentary on a summary result is kept only when every number it cites
// appears in the rows the user sees.
const test = require('node:test');
const assert = require('node:assert/strict');
const { narrate, verify, eligible } = require('../src/backend/agent/pipeline/narration');

const compiled = { operation: 'aggregate', analysis: 'none', scope: ['Ngày chứng từ: 01/02/2024 – trước 01/03/2024'],
  outputs: [{ alias: 'Khách hàng', kind: 'dimension' }, { alias: 'Tổng tiền', kind: 'measure' }] };
const call = { result: { rows: [{ 'Khách hàng': 'Công ty A', 'Tổng tiền': 6652704 }, { 'Khách hàng': 'Công ty B', 'Tổng tiền': 1250000.5 }], hasMore: false } };

test('numbers are checked against the shown rows in Vietnamese formats', () => {
  const rows = call.result.rows;
  assert.equal(verify('Công ty A cao nhất với 6.652.704, gấp nhiều lần Công ty B (1.250.000,5).', rows, compiled.scope).valid, true);
  assert.equal(verify('Có 2 khách hàng trong tháng 02/2024.', rows, compiled.scope).valid, true);
  assert.deepEqual(verify('Công ty A chiếm 84% tổng tiền.', rows, compiled.scope).unknown, ['84']);
  assert.deepEqual(verify('Tổng cộng 7.902.704,5.', rows, compiled.scope).unknown, ['7.902.704,5']);
});

test('a checked commentary is returned; one with a new number is dropped', async () => {
  const steps = [];
  const step = (type, data) => steps.push({ type, ...data });
  const good = await narrate({ compiled, call, question: 'Khách hàng nào có tiền cao nhất tháng 2024-02?', step,
    dispatch: async (definitions, messages, stage) => {
      assert.equal(definitions.length, 0); assert.equal(stage, 'v2_narration');
      assert.match(messages[1].content, /6\.652\.704/);
      return { content: 'Công ty A dẫn đầu với 6.652.704, cao hơn hẳn Công ty B.' };
    } });
  assert.equal(good, 'Công ty A dẫn đầu với 6.652.704, cao hơn hẳn Công ty B.');
  const bad = await narrate({ compiled, call, question: 'q', step, dispatch: async () => ({ content: 'Công ty A chiếm 84% tổng.' }) });
  assert.equal(bad, null);
  assert.deepEqual(steps.map(item => item.accepted), [true, false]);
  // A failed model call never breaks the answer.
  assert.equal(await narrate({ compiled, call, question: 'q', step, dispatch: async () => { throw new Error('HTTP 503'); } }), null);
});

test('only multi-row summaries get a commentary', () => {
  assert.equal(eligible(compiled, call), true);
  assert.equal(eligible({ ...compiled, operation: 'list' }, call), false);
  assert.equal(eligible(compiled, { result: { rows: [call.result.rows[0]] } }), false);
  assert.equal(eligible({ ...compiled, analysis: 'anomaly' }, call), false);
  assert.equal(eligible(compiled, { result: { ...call.result, hasMore: true } }), false);
  process.env.V2_NARRATION = 'off';
  try { assert.equal(eligible(compiled, call), false); } finally { delete process.env.V2_NARRATION; }
});

test('month buckets reach the commentary as MM/YYYY, like the question would say', async () => {
  const monthly = { operation: 'aggregate', analysis: 'none', scope: [],
    outputs: [{ alias: 'Tháng', kind: 'dimension', grain: 'month' }, { alias: 'Tổng', kind: 'measure' }] };
  const rows = [{ 'Tháng': new Date('2024-01-01T00:00:00Z'), 'Tổng': 10 }, { 'Tháng': new Date('2024-02-01T00:00:00Z'), 'Tổng': 12 }];
  let sent;
  const text = await narrate({ compiled: monthly, call: { result: { rows } }, question: 'Tổng theo tháng',
    dispatch: async (_definitions, messages) => { sent = JSON.parse(messages[1].content); return { content: 'Tháng 02/2024 cao hơn tháng 01/2024 (12 so với 10).' }; } });
  assert.deepEqual(sent.rows.map(row => row['Tháng']), ['01/2024', '02/2024']);
  assert.equal(text, 'Tháng 02/2024 cao hơn tháng 01/2024 (12 so với 10).');
});

// Live 22/12: "Vietnamobile thấp nhất với …", followed by a number of the table that was another row's.
// The numbers below are made up.
const byOperator = [{ alias: 'Nhà mạng', kind: 'dimension' }, { alias: 'Số trạm', kind: 'measure' }];
const operators = [['Mobifone', 512], ['Vietnamobile', 104], ['Viettel', 930], ['Vinaphone', 675]].map(([name, count]) => ({ 'Nhà mạng': name, 'Số trạm': count }));
const wrongRow = (text, rows = operators, outputs = byOperator) => verify(text, rows, [], outputs).wrongRow.map(item => item.token);

test('a number that belongs to another row than the one named is caught', () => {
  assert.deepEqual(wrongRow('Viettel dẫn đầu với 930, trong khi Vietnamobile thấp nhất với 512 (hoặc 104 tùy cách tính).'), ['512', '104']);
  assert.deepEqual(wrongRow('Viettel có 104 trạm, Vietnamobile có 930 trạm.'), ['104', '930'], 'swapped');
  assert.deepEqual(wrongRow('Vinaphone và Mobifone lần lượt đạt 512 và 675 trạm.'), ['675'], 'a list in the wrong order');
  assert.deepEqual(wrongRow('Viettel cao nhất đạt 104 trạm và Vietnamobile thấp nhất với 104 trạm.'), ['104'], 'one number for two rows');
  assert.equal(verify('Vietnamobile thấp nhất với 512.', operators, [], byOperator).valid, false);
});

test('a number next to its own row passes however the sentence is built', () => {
  for (const text of [
    'Viettel dẫn đầu với 930 trạm, trong khi Vietnamobile thấp nhất với 104 trạm.',
    'Mức cao nhất là 930 thuộc về Viettel và mức thấp nhất là 104 thuộc về Vietnamobile.',
    'Viettel cao nhất, bên cạnh các mức 512 của Mobifone và 675 của Vinaphone.',
    'Vinaphone và Mobifone ghi nhận các mức lần lượt là 675 trạm và 512 trạm.',
    'Số trạm dao động từ 104 (Vietnamobile) lên đến 930 (Viettel).',
    'Có 4 nhà mạng. Các mức còn lại dao động từ 512 đến 675.',
    'VIETTEL có 930 trạm.'
  ]) assert.deepEqual(wrongRow(text), [], text);
});

test('names: longest first, a row without a name, periods in any date form, several measures', () => {
  const zones = [['Vinaphone', 40], ['Vinaphone Miền Nam', 70], [null, 90]].map(([name, count]) => ({ 'Nhà mạng': name, 'Số trạm': count }));
  assert.deepEqual(wrongRow('Vinaphone Miền Nam có 70 trạm, còn Vinaphone có 40.', zones), []);
  assert.deepEqual(wrongRow('Vinaphone Miền Nam có 40 trạm.', zones), ['40']);
  assert.deepEqual(wrongRow('Vinaphone có 40 trạm và 90 trạm chưa rõ nhà mạng.', zones), [], 'a row without a name can only be described');
  assert.deepEqual(wrongRow('Vinaphone có 90 trạm.', zones), ['90']);

  const months = [{ alias: 'Tháng', kind: 'dimension', grain: 'month' }, { alias: 'Tổng', kind: 'measure' }, { alias: 'Tỷ trọng', kind: 'derived' }];
  const rows = [{ 'Tháng': new Date('2024-01-01T00:00:00Z'), 'Tổng': 1500, 'Tỷ trọng': 37.5 }, { 'Tháng': '2024-02-01', 'Tổng': 2500, 'Tỷ trọng': 62.5 }];
  assert.deepEqual(wrongRow('Cao nhất là 2.500 (62,5%) vào tháng 02/2024, còn tháng 1 đạt 1.500 (37,5%).', rows, months), []);
  assert.deepEqual(wrongRow('Cao nhất là 2.500 vào tháng 01/2024.', rows, months), ['2.500']);
  assert.deepEqual(wrongRow('Tháng 2024-02 chiếm 37,5%.', rows, months), ['37,5']);
});

test('a two-way table: one name may cover several numbers', () => {
  const outputs = [{ alias: 'Công nghệ', kind: 'dimension' }, { alias: 'Nhà mạng', kind: 'dimension' }, { alias: 'Số trạm', kind: 'measure' }];
  const rows = [['4G', 'Viettel', 910], ['4G', 'Vinaphone', 620], ['5G', 'Viettel', 330], ['5G', 'Vinaphone', 150]]
    .map(([tech, name, count]) => ({ 'Công nghệ': tech, 'Nhà mạng': name, 'Số trạm': count }));
  assert.deepEqual(wrongRow('Với 4G, Viettel có 910 và Vinaphone có 620; với 5G, Viettel có 330 và Vinaphone có 150.', rows, outputs), []);
  assert.deepEqual(wrongRow('Vinaphone có 910 trạm 4G.', rows, outputs), ['910']);
});

test('the model is given the highest and lowest rows, and a commentary with a misplaced number is dropped', async () => {
  const steps = [], compiledByOperator = { operation: 'aggregate', analysis: 'none', scope: [], outputs: byOperator };
  let sent;
  const text = await narrate({ compiled: compiledByOperator, call: { result: { rows: operators } }, question: 'phân bố trạm theo nhà mạng', step: (type, data) => steps.push(data),
    dispatch: async (_definitions, messages) => { sent = JSON.parse(messages[1].content); return { content: 'Viettel dẫn đầu với 930, trong khi Vietnamobile thấp nhất với 512.' }; } });
  assert.equal(text, null);
  assert.deepEqual(steps, [{ accepted: false, wrongRow: [{ token: '512', name: 'Vietnamobile' }] }]);
  assert.deepEqual(sent.extremes, { 'Số trạm': { highest: [{ 'Nhà mạng': 'Viettel', 'Số trạm': '930' }], lowest: [{ 'Nhà mạng': 'Vietnamobile', 'Số trạm': '104' }] } });
});

test('a year that names a row reaches the commentary as 2024, not 2.024', async () => {
  const yearly = { operation: 'aggregate', analysis: 'none', scope: [], outputs: [{ alias: 'Năm', kind: 'dimension', grain: 'year' }, { alias: 'Tổng', kind: 'measure' }] };
  const rows = [{ 'Năm': 2024, 'Tổng': 7 }, { 'Năm': 2025, 'Tổng': 7 }];
  let sent;
  const text = await narrate({ compiled: yearly, call: { result: { rows } }, question: 'Tổng theo năm',
    dispatch: async (_definitions, messages) => { sent = JSON.parse(messages[1].content); return { content: 'Năm 2024 và năm 2025 bằng nhau, cùng đạt 7.' }; } });
  assert.deepEqual(sent.rows.map(row => row['Năm']), ['2024', '2025']);
  assert.deepEqual(sent.extremes, {}, 'equal rows have no highest or lowest');
  assert.equal(text, 'Năm 2024 và năm 2025 bằng nhau, cùng đạt 7.');
});
