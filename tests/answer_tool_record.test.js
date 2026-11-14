'use strict';

// The tools listed under an answer are the ones the answer came from.
const test = require('node:test');
const assert = require('node:assert/strict');
const pipeline = require('../src/backend/agent/pipeline/contract_pipeline');

function calculator(log = []) {
  return { executeTool: async (name, args) => {
    log.push(name);
    if (name === 'calculate_expression') return { success: true, result: { expression: args.expression, value: Function(`"use strict";return (${args.expression})`)() }, durationMs: 1 };
    if (name === 'get_current_datetime') return { success: true, result: { date: '2026-11-12', weekday: 'Thứ Năm' }, durationMs: 1 };
    return { success: false };
  } };
}
const allowed = { allowedToolNames: ['calculate_expression', 'get_current_datetime', 'search_schema', 'execute_sql_query'] };

test('a message that is only arithmetic is computed by the calculation tool, without a model call', async () => {
  const toolCalls = [], trace = { steps: [] }, executed = [];
  let modelCalls = 0;
  const result = await pipeline.run({ question: '43 +435', plan: {}, context: {}, toolContext: { ...allowed }, dispatch: async () => { modelCalls++; return {}; },
    toolManager: calculator(executed), trace, toolCalls, requestTime: {} });
  assert.equal(result.reply, 'Kết quả của phép tính **43 +435** là **478**.');
  assert.equal(result.status, 'SUCCESS');
  assert.equal(modelCalls, 0);
  assert.deepEqual(executed, ['calculate_expression'], 'no schema lookup either');
  assert.deepEqual(toolCalls.map(call => call.toolName), ['calculate_expression']);
});

for (const [question, value] of [['(200 + 300) / 2 = ?', 250], ['12*3', 36], ['100 % 7', 2]]) test(`calculation accepts ${question}`, async () => {
  const toolCalls = [];
  const result = await pipeline.calculation({ question, toolManager: calculator(), toolContext: { ...allowed }, toolCalls, step: () => {} });
  assert.match(result.reply, new RegExp(`\\*\\*${value}\\*\\*`));
});

for (const question of ['12/11/2026', '2026-11-12', '2026', 'tổng 43 + 435 của khách hàng', '0903 123 456', 'doanh thu tháng 10'])
  test(`calculation leaves "${question}" to the normal pipeline`, async () => {
    const toolCalls = [];
    assert.equal(await pipeline.calculation({ question, toolManager: calculator(), toolContext: { ...allowed }, toolCalls, step: () => {} }), null);
    assert.deepEqual(toolCalls, []);
  });

test('calculation is skipped when the tool is not allowed for the request', async () => {
  assert.equal(await pipeline.calculation({ question: '1+1', toolManager: calculator(), toolContext: { allowedToolNames: [] }, toolCalls: [], step: () => {} }), null);
});

test('an answer read from the backend clock records the date/time tool once', async () => {
  const toolCalls = [], executed = [];
  const toolContext = { ...allowed, requestTime: { relative: true } };
  await pipeline.clockSource({ toolManager: calculator(executed), toolContext, toolCalls });
  await pipeline.clockSource({ toolManager: calculator(executed), toolContext, toolCalls });
  assert.deepEqual(toolCalls.map(call => call.toolName), ['get_current_datetime']);
  const plain = [];
  await pipeline.clockSource({ toolManager: calculator(executed), toolContext: { ...allowed, requestTime: { relative: false } }, toolCalls: plain });
  assert.deepEqual(plain, []);
});

test('the schema lookup that only routed the question is not returned as a tool of the answer', () => {
  const core = require('../src/backend/assistant/core');
  const provider = { id: 'p', name: 'P', model: 'm', type: 't' };
  const calls = [{ toolName: 'search_schema', success: true, result: { mode: 'general' }, routingOnly: true },
    { toolName: 'get_current_datetime', success: true, result: { date: '2026-11-12' } }];
  const response = core._buildSuccessResponse('ngày mai là thứ mấy', 'Ngày mai là Thứ Sáu.', calls, provider);
  assert.deepEqual(response.toolCalls.map(call => call.toolName), ['get_current_datetime']);
  const data = core._buildSuccessResponse('danh sách khách hàng', 'Có 2 khách hàng.', [{ toolName: 'search_schema', success: true, result: {} }], provider);
  assert.deepEqual(data.toolCalls.map(call => call.toolName), ['search_schema']);
});
