'use strict';

// Phase 5.7–5.10: tool specs, tiered selection, retry/parallel by effect, and the three ways
// a model can call tools.
const test = require('node:test');
const assert = require('node:assert/strict');
const { specOf, compactOf, SPECS } = require('../src/backend/agent/tools/tool_spec');
const registry = require('../src/backend/agent/tools/registry');
const executor = require('../src/backend/agent/tools/executor');
const modes = require('../src/backend/agent/tools/modes');

const def = (name, description, parameters = { type: 'object', properties: {} }) => ({ type: 'function', function: { name, description, parameters } });
const DEFS = [
  def('get_current_datetime', 'Lấy ngày giờ hiện tại của máy chủ. Dùng khi câu hỏi cần biết hôm nay.'),
  def('search_schema', 'Tìm bảng và cột liên quan đến câu hỏi trong danh mục dữ liệu được phép.'),
  def('execute_sql_query', 'Chạy một câu SELECT đã kiểm tra trên nguồn dữ liệu được phép.', { type: 'object', required: ['sql'], properties: { sql: { type: 'string' } } }),
  def('render_chart', 'Vẽ biểu đồ cột, đường hoặc tròn từ kết quả truy vấn.'),
  def('export_data', 'Xuất kết quả ra tệp Excel, CSV hoặc PDF để tải về.'),
  def('search_knowledge_base', 'Tìm trong tài liệu công ty: quy định, hướng dẫn, quy trình.'),
  def('get_glossary_term', 'Tra nghĩa một thuật ngữ nghiệp vụ trong bảng thuật ngữ.'),
  def('run_workflow', 'Chạy một quy trình đã xuất bản.'),
];

test('specs: write and external tools are never retried; unknown tools are external; compact ≤ 160', () => {
  assert.deepEqual([specOf('execute_sql_query').effect, specOf('execute_sql_query').concurrency, specOf('execute_sql_query').retry.maxAttempts], ['read', 'sql', 2]);
  for (const name of ['export_data', 'remember_preference', 'forget_memory', 'run_workflow', 'resume_workflow', 'cancel_workflow'])
    assert.equal(specOf(name).retry.maxAttempts, 1, name);
  assert.deepEqual([specOf('mcp_crm_update').effect, specOf('mcp_crm_update').retry.maxAttempts], ['external', 1]);
  assert.deepEqual([specOf('mcp_crm_lookup', { reviewedReadOnly: true }).effect, specOf('mcp_crm_lookup', { reviewedReadOnly: true }).retry.maxAttempts], ['read', 1]);
  assert.equal(specOf('brand_new_tool').effect, 'external');
  for (const [name] of Object.entries(SPECS)) if (SPECS[name].effect !== 'read') assert.equal(SPECS[name].idempotent, false, name);
  assert.equal(compactOf('Một câu. Câu thứ hai.'), 'Một câu.');
  assert.ok(compactOf('x '.repeat(200)).length <= 160);
});

test('the harness tool list: every registered tool has a known spec', () => {
  const { defaultToolManager } = require('../src/backend/agent');
  const unknown = [...defaultToolManager.tools.keys()].filter(name => !specOf(name).known && !name.startsWith('mcp_'));
  assert.deepEqual(unknown, []);
});

test('selection by tier: default unchanged, T1 all (compact on request), T2 at most 5 matched, T3 none', () => {
  assert.equal(registry.select(DEFS), DEFS);
  assert.equal(registry.select(DEFS, { tier: 'T1' }).length, DEFS.length);
  assert.equal(registry.select(DEFS, { tier: 'T1' })[1], DEFS[1]);
  assert.equal(registry.select(DEFS, { tier: 'T1', compact: true })[0].function.description, 'Lấy ngày giờ hiện tại của máy chủ.');
  const t2 = registry.select(DEFS, { tier: 'T2', question: 'vẽ biểu đồ doanh thu theo tháng' });
  assert.ok(t2.length <= 5);
  assert.ok(t2.some(item => item.function.name === 'render_chart'), 'the matched tool is offered');
  assert.ok(t2.some(item => item.function.name === 'execute_sql_query'), 'usual data tools fill the rest');
  assert.equal(t2.some(item => item.function.name === 'run_workflow'), false);
  const doc = registry.select(DEFS, { tier: 'T2', question: 'quy định nghỉ phép trong tài liệu công ty' }).map(item => item.function.name);
  assert.ok(doc.includes('search_knowledge_base'));
  assert.deepEqual(registry.select(DEFS, { tier: 'T3' }), []);
  const manager = { getToolDefinitions: () => DEFS.slice(0, 2) };
  assert.deepEqual(registry.forRun(manager, {}).map(item => [item.definition.function.name, item.spec.effect]), [['get_current_datetime', 'read'], ['search_schema', 'read']]);
});

test('executor: a read tool is retried once on a passing error, a write tool never', async () => {
  const runner = results => { const calls = []; return { calls, run: async (name, args) => { calls.push(name); return results.shift(); } }; };
  const timeout = { success: false, code: 'OPERATION_TIMEOUT', outcome: 'timeout', effectState: 'none' };
  let r = runner([timeout, { success: true }]);
  const retried = [];
  const again = await executor.runOne(r.run, 'execute_sql_query', {}, { onRetry: item => retried.push(item) });
  assert.deepEqual([again.success, again.retriedAfter, r.calls.length, retried[0].code], [true, 'OPERATION_TIMEOUT', 2, 'OPERATION_TIMEOUT']);
  for (const name of ['export_data', 'run_workflow', 'remember_preference', 'mcp_anything']) {
    r = runner([timeout, { success: true }]);
    assert.equal((await executor.runOne(r.run, name, {})).success, false, name);
    assert.equal(r.calls.length, 1, `${name} is never retried`);
  }
  for (const failure of [{ success: false, code: 'INVALID_INPUT', outcome: 'invalid_input' }, { success: false, code: 'SQL_SYNTAX', outcome: 'failed' },
    { success: false, outcome: 'cancelled' }, { success: false, code: 'OPERATION_TIMEOUT', outcome: 'timeout', effectState: 'committed' }]) {
    r = runner([failure, { success: true }]);
    await executor.runOne(r.run, 'execute_sql_query', {});
    assert.equal(r.calls.length, 1, JSON.stringify(failure));
  }
  r = runner([timeout]);
  const controller = new AbortController(); controller.abort();
  await executor.runOne(r.run, 'search_schema', {}, { signal: controller.signal });
  assert.equal(r.calls.length, 1, 'a cancelled request is not retried');
});

test('executor: only rounds of independent lookups run together', async () => {
  assert.equal(executor.together([{ name: 'search_schema' }, { name: 'get_glossary_term' }]), true);
  assert.equal(executor.together([{ name: 'search_schema' }, { name: 'execute_sql_query' }]), false, 'SQL is checked against the schema found first');
  assert.equal(executor.together([{ name: 'search_schema' }]), false);
  let running = 0, peak = 0;
  const run = async name => { running++; peak = Math.max(peak, running); await new Promise(resolve => setTimeout(resolve, 10)); running--; return { success: true, name }; };
  const results = await executor.runRound(run, [{ name: 'search_schema' }, { name: 'get_glossary_term' }, { name: 'search_knowledge_base' }]);
  assert.deepEqual([peak, results.map(item => item.name)], [3, ['search_schema', 'get_glossary_term', 'search_knowledge_base']]);
  peak = 0;
  await executor.runRound(run, [{ name: 'search_schema' }, { name: 'export_data' }]);
  assert.equal(peak, 1);
});

test('modes: chosen by capability; a non-native openai_chat model sees the schemas (T3)', () => {
  const registryProfiles = require('../src/backend/llm/profiles/registry');
  const native = { model: 'gpt-4o-mini', baseUrl: 'https://api.openai.com/v1', supportsToolCalling: true };
  const plain = { model: 'my-model', baseUrl: 'https://llm.example.test/v1', supportsToolCalling: false };
  const constrained = { ...plain, profileOverrides: { structured: { constrained: 'json_schema' } } };
  assert.equal(modes.chooseMode(native, registryProfiles.profileOf(native)), 'native');
  assert.equal(modes.chooseMode(plain, registryProfiles.profileOf(plain)), 'emulated');
  assert.equal(modes.chooseMode(constrained, registryProfiles.profileOf(constrained)), 'constrained');
  const messages = [{ role: 'system', content: 'Rules.' }, { role: 'user', content: 'Có bao nhiêu trạm?' }];
  const emulated = modes.get('emulated').request({ provider: { ...plain, responseFormat: 'json' }, messages, definitions: DEFS.slice(2, 3) });
  assert.deepEqual(emulated.tools, []);
  assert.match(emulated.messages[0].content, /^Rules\.\n\nYou can use these tools/);
  assert.match(emulated.messages[0].content, /execute_sql_query: .*\n  arguments schema: \{"type":"object","required":\["sql"\]/);
  assert.equal('responseFormat' in emulated.provider, false);
  assert.equal(messages[0].content, 'Rules.', 'the caller\'s messages are not changed');
  const held = modes.get('constrained').request({ provider: plain, messages, definitions: DEFS.slice(0, 3) });
  assert.deepEqual(held.provider.responseFormat.properties.tool.enum, ['get_current_datetime', 'search_schema', 'execute_sql_query', 'final']);
  const passed = modes.get('native').request({ provider: native, messages, definitions: DEFS });
  assert.equal(passed.tools, DEFS);
});

test('modes: answers become tool_calls or plain answers', () => {
  const emulated = modes.get('emulated');
  const call = emulated.normalize({ content: 'Mình sẽ truy vấn:\n```json\n{"tool":"execute_sql_query","arguments":{"sql":"SELECT 1",}}\n```', usage: { inputTokens: 5 } }, DEFS);
  assert.equal(call.content, '');
  assert.deepEqual([call.tool_calls[0].function.name, JSON.parse(call.tool_calls[0].function.arguments), call.toolJsonRepaired, call.usage.inputTokens],
    ['execute_sql_query', { sql: 'SELECT 1' }, true, 5]);
  assert.equal(emulated.normalize({ content: '{"final":"Có 12 trạm."}' }, DEFS).content, 'Có 12 trạm.');
  assert.equal(modes.get('constrained').normalize({ content: '{"tool":"final","final":"Xin chào"}' }, DEFS).content, 'Xin chào');
  assert.equal(emulated.normalize({ content: 'Xin chào, mình giúp gì được?' }, DEFS).content, 'Xin chào, mình giúp gì được?');
  const unknown = emulated.normalize({ content: '{"tool":"drop_database","arguments":{}}' }, DEFS);
  assert.equal(unknown.tool_calls, undefined, 'a tool that was not offered is not called');
  const thought = emulated.normalize({ content: '<think>{"tool":"run_workflow"}</think>{"tool":"search_schema","arguments":{"query":"trạm"}}' }, DEFS);
  assert.equal(thought.tool_calls[0].function.name, 'search_schema');
  const normalized = require('../src/backend/agent/harness/tool_call_normalizer').normalizeAssistantResponse(call);
  assert.deepEqual([normalized.kind, normalized.calls[0].name], ['tool_call', 'execute_sql_query']);
});
