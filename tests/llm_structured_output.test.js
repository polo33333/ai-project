'use strict';

// Phase 5.3/5.6: one structured-output path for every JSON call, and reasoning levels written
// into what each protocol reads. The model is a fake dispatch: each case sees the exact
// request the strategy built.
const test = require('node:test');
const assert = require('node:assert/strict');
const so = require('../src/backend/llm/strategies/structured_output');
const reasoning = require('../src/backend/llm/strategies/reasoning');

const SCHEMA = { type: 'object', required: ['kind'], additionalProperties: false,
  properties: { kind: { type: 'string', enum: ['data', 'chat'] }, root: { type: 'string', pattern: '^[A-Z_]+$' } } };
const GEMINI = { id: 'g', model: 'gemini-3-flash-preview', apiFormat: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com', supportsToolCalling: true };
const OPENAI = { id: 'o', model: 'gpt-4o-mini', baseUrl: 'https://api.openai.com/v1', supportsToolCalling: true };
const GEMMA = { id: 'l', model: 'gemma3:4b', apiFormat: 'ollama', baseUrl: 'http://localhost:11434', supportsToolCalling: false };
const MSG = [{ role: 'user', content: 'Có bao nhiêu trạm?' }];

function fake(answers) {
  const seen = [];
  const dispatch = async (provider, messages, tools, signal, options) => {
    seen.push({ provider, messages, tools, options });
    const next = answers.shift();
    if (next instanceof Error) throw next;
    return typeof next === 'function' ? next(provider, messages, tools) : next;
  };
  return { dispatch, seen };
}

test('auto picks native for schema-constrained servers, tool for native tool callers, prompted otherwise', () => {
  const registry = require('../src/backend/llm/profiles/registry');
  assert.equal(so.chooseMode(GEMINI, registry.profileOf(GEMINI)), 'native');
  assert.equal(so.chooseMode(OPENAI, registry.profileOf(OPENAI)), 'native');
  assert.equal(so.chooseMode(GEMMA, registry.profileOf(GEMMA)), 'native', 'Ollama format takes a schema');
  const claude = { id: 'c', model: 'claude-sonnet-5', apiFormat: 'anthropic', baseUrl: 'https://api.anthropic.com', supportsToolCalling: true };
  assert.equal(so.chooseMode(claude, registry.profileOf(claude)), 'tool');
  const plain = { id: 'p', model: 'my-model', baseUrl: 'https://api.example.test/v1', supportsToolCalling: false };
  assert.equal(so.chooseMode(plain, registry.profileOf(plain)), 'prompted');
});

test('native: the transformed schema goes to the server, Ajv checks the original', async () => {
  const { dispatch, seen } = fake([{ content: '{"kind":"data","root":"T_BTS"}' }]);
  const result = await so.generate({ dispatch, provider: GEMINI, messages: MSG, schema: SCHEMA, name: 'contract' });
  assert.equal(result.ok, true);
  assert.deepEqual(result.value, { kind: 'data', root: 'T_BTS' });
  assert.equal(result.strategy.mode, 'native');
  assert.equal(seen[0].provider.responseFormat.properties.root.pattern, undefined, 'Gemini dialect drops pattern');
  assert.equal(GEMINI.responseFormat, undefined, 'the caller\'s provider is not changed');
  assert.deepEqual(seen[0].tools, []);
});

test('tool: one tool with the schema; its arguments are the answer', async () => {
  const { dispatch, seen } = fake([{ content: '', tool_calls: [{ id: 't1', function: { name: 'contract', arguments: '{"kind":"chat"}' } }] }]);
  const result = await so.generate({ dispatch, provider: OPENAI, messages: MSG, schema: SCHEMA, name: 'contract', mode: 'tool' });
  assert.deepEqual([result.ok, result.value, result.strategy.source], [true, { kind: 'chat' }, 'tool_args']);
  assert.equal(seen[0].tools[0].function.name, 'contract');
});

test('prompted: the schema is written into the prompt and the JSON found in prose, think tags removed', async () => {
  const { dispatch, seen } = fake([{ content: '<think>xét câu hỏi {"kind":"x"}</think>Kết quả: ```json\n{"kind":"data",}\n```' }]);
  const result = await so.generate({ dispatch, provider: { ...GEMMA, responseFormat: 'json' }, messages: MSG, schema: SCHEMA, name: 'contract', mode: 'prompted' });
  assert.equal(result.ok, true);
  assert.deepEqual(result.value, { kind: 'data' });
  assert.equal(result.strategy.repaired, true);
  assert.match(seen[0].messages.at(-1).content, /JSON Schema/);
  assert.equal('responseFormat' in seen[0].provider, false);
});

test('a wrong answer is sent back once with the Ajv errors; a second wrong one fails without changing mode', async () => {
  const { dispatch, seen } = fake([{ content: '{"kind":"maybe"}' }, { content: '{"kind":"chat"}' }]);
  const fixed = await so.generate({ dispatch, provider: GEMINI, messages: MSG, schema: SCHEMA, name: 'contract' });
  assert.deepEqual([fixed.ok, fixed.strategy.repairs, fixed.strategy.calls], [true, 1, 2]);
  assert.match(seen[1].messages.at(-1).content, /must be equal to one of the allowed values \(data, chat\)/);
  assert.equal(seen[1].messages.at(-2).role, 'assistant');
  const bad = fake([{ content: 'không biết' }, { content: '{"kind":1}' }]);
  const failed = await so.generate({ dispatch: bad.dispatch, provider: GEMINI, messages: MSG, schema: SCHEMA, name: 'contract' });
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.strategy.tried, ['native']);
  assert.ok(failed.errors.length);
  const none = fake([{ content: '{"kind":"maybe"}' }]);
  assert.equal((await so.generate({ dispatch: none.dispatch, provider: GEMINI, messages: MSG, schema: SCHEMA, repairs: 0 })).strategy.calls, 1);
});

test('a server that refuses the schema moves native → tool → prompted; other errors are thrown', async () => {
  const refused = () => Object.assign(new Error('HTTP 400: Invalid schema'), { status: 400 });
  const { dispatch, seen } = fake([refused(), refused(), { content: '{"kind":"chat"}' }]);
  const result = await so.generate({ dispatch, provider: GEMINI, messages: MSG, schema: SCHEMA, name: 'contract' });
  assert.deepEqual(result.strategy.tried, ['native', 'tool', 'prompted']);
  assert.equal(result.strategy.fallbackReason, 'tool_refused');
  assert.equal(result.ok, true);
  assert.equal(seen.length, 3);
  const down = fake([Object.assign(new Error('HTTP 503'), { status: 503 })]);
  await assert.rejects(so.generate({ dispatch: down.dispatch, provider: GEMINI, messages: MSG, schema: SCHEMA }), /503/);
  so.forgetRefusals();
});

test('a refused mode is remembered per model: the next call starts at the next mode and says why', async () => {
  so.forgetRefusals();
  const refused = () => Object.assign(new Error('HTTP 400: responseJsonSchema not supported with thinking'), { status: 400 });
  const tool = { tool_calls: [{ id: '1', type: 'function', function: { name: 'contract', arguments: '{"kind":"data"}' } }] };
  const first = fake([refused(), tool]);
  const one = await so.generate({ dispatch: first.dispatch, provider: GEMINI, messages: MSG, schema: SCHEMA, name: 'contract' });
  assert.deepEqual(one.strategy.tried, ['native', 'tool']);
  assert.match(one.strategy.refusal, /responseJsonSchema/);
  const second = fake([tool]);
  const two = await so.generate({ dispatch: second.dispatch, provider: GEMINI, messages: MSG, schema: SCHEMA, name: 'contract' });
  assert.deepEqual(two.strategy.tried, ['tool']);
  assert.deepEqual(two.strategy.skipped, ['native_refused_before']);
  assert.equal(second.seen.length, 1);
  // Another model on the same server is not affected.
  const other = fake([{ content: '{"kind":"chat"}' }]);
  const three = await so.generate({ dispatch: other.dispatch, provider: { ...GEMINI, id: 'g2' }, messages: MSG, schema: SCHEMA, name: 'contract' });
  assert.deepEqual(three.strategy.tried, ['native']);
  so.forgetRefusals();
});

test('reasoning levels per protocol; "default" changes nothing', () => {
  const gemini3 = reasoning.apply(GEMINI, { stage: 'x' }, 'high', { protocol: 'gemini', control: 'effort' });
  assert.deepEqual([gemini3.provider.thinkingLevel, gemini3.provider.thinkingBudget], ['HIGH', 8192]);
  assert.equal(reasoning.apply(GEMINI, {}, 'low', { protocol: 'gemini', control: 'effort' }).options.reasoningEffort, 'low');
  assert.equal(reasoning.apply(GEMINI, { reasoningEffort: 'low' }, 'medium', { protocol: 'gemini', control: 'effort' }).options.reasoningEffort, undefined);
  assert.equal(reasoning.apply({}, {}, 'off', { protocol: 'anthropic', control: 'budget' }).provider.thinkingBudget, 0);
  assert.equal(reasoning.apply({}, {}, 'medium', { protocol: 'anthropic', control: 'budget' }).provider.thinkingBudget, 4096);
  assert.equal(reasoning.apply({}, {}, 'off', { protocol: 'ollama', control: 'toggle' }).provider.think, false);
  assert.equal(reasoning.apply({}, {}, 'high', { protocol: 'ollama', control: 'effort' }).provider.think, 'high');
  assert.equal(reasoning.apply({}, {}, 'high', { protocol: 'ollama', control: 'none' }).applied, null);
  assert.equal(reasoning.apply({}, {}, 'off', { protocol: 'openai_chat', control: 'effort' }).provider.reasoningEffort, 'minimal');
  assert.equal(reasoning.apply({}, {}, 'low', { protocol: 'openai_chat', control: 'none' }).provider.reasoningEffort, undefined);
  const same = reasoning.apply(GEMINI, { a: 1 }, 'default');
  assert.deepEqual([same.provider, same.options, same.applied], [GEMINI, { a: 1 }, null]);
  assert.throws(() => reasoning.apply(GEMINI, {}, 'max'), /REASONING_LEVEL_INVALID|Unknown reasoning level/);
  // The chat-completions adapter sends reasoning_effort only when a level was set.
  const chat = require('../src/backend/llm/adapters/openai_chat');
  assert.equal('reasoning_effort' in chat.build({ provider: OPENAI, messages: MSG, tools: [] }).body, false);
  assert.equal(chat.build({ provider: { ...OPENAI, reasoningEffort: 'low' }, messages: MSG, tools: [] }).body.reasoning_effort, 'low');
});

test('single-tool stages go through the strategy and come back as that tool call', async () => {
  const stage = require('../src/backend/agent/harness/structured_stage');
  const def = { type: 'function', function: { name: 'assess_calculation', description: 'd', parameters: { type: 'object', required: ['allowed'], properties: { allowed: { type: 'boolean' } } } } };
  assert.equal(stage.applies('calculation_scope_assessment', [def], false), true);
  assert.equal(stage.applies('v2_contract', [def], false), false, 'the contract keeps its own tool call (live B6R 20/12)');
  assert.equal(stage.applies('v2_contract_repair', [def], false), false);
  assert.equal(stage.applies('calculation_scope_assessment', [def], true), false, 'local models keep their own path');
  assert.equal(stage.applies('calculation_scope_assessment', [def, def], false), false);
  assert.equal(stage.applies('v2_chat', [def], false), false, 'a text stage');
  assert.deepEqual([stage.repairsFor('v2_contract'), stage.repairsFor('v2_contract_repair'), stage.repairsFor('chart_output')], [0, 0, 1]);
  const answers = [{ content: '{"allowed":"yes"}', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } }, { content: '{"allowed":true}', usage: { inputTokens: 14, outputTokens: 2, totalTokens: 16 } }];
  const response = await stage.call({ dispatch: async () => answers.shift(), provider: GEMINI, messages: MSG, definition: def, stage: 'calculation_scope_assessment', options: {} });
  assert.deepEqual(JSON.parse(response.tool_calls[0].function.arguments), { allowed: true });
  assert.equal(response.tool_calls[0].function.name, 'assess_calculation');
  assert.deepEqual([response.usage.calls, response.usage.inputTokens, response.usage.totalTokens], [2, 24, 28]);
  assert.deepEqual([response.structuredStrategy.mode, response.structuredStrategy.repairs, response.structuredStrategy.ok], ['native', 1, true]);
  const failed = await stage.call({ dispatch: async () => ({ content: 'không rõ' }), provider: GEMINI, messages: MSG, definition: def, stage: 'v2_contract', options: {} });
  assert.equal(failed.content, 'không rõ', 'a failed answer reaches the stage unchanged');
  assert.equal(failed.tool_calls, undefined);
  assert.equal(failed.structuredStrategy.ok, false);
});

test('JSON-in-text steps read prose, fences and trailing commas', async () => {
  const analysis = require('../src/backend/agent/harness/analysis_response');
  const grouping = require('../src/backend/agent/harness/result_grouping');
  const scope = require('../src/backend/agent/harness/schema_scope');
  const prose = 'Kết quả phân loại:\n```json\n{"analysis": "trend",}\n```';
  const grouped = 'Here you go: {"fields": ["Phường"]} done';
  assert.equal(await analysis.resolveTask(async () => ({ content: '{"analysis":"none"}' }), 'q'), 'none', 'plain JSON');
  assert.equal(await analysis.resolveTask(async () => ({ content: prose }), 'xu hướng'), 'trend');
  assert.deepEqual(await grouping.bind(['phuong xa'], ['Phường', 'Tỉnh'], async () => ({ content: grouped }), 'q'), ['Phường']);
  await assert.rejects(analysis.resolveTask(async () => ({ content: 'không có JSON' }), 'q'), SyntaxError, 'nothing found: the old error');
  assert.throws(() => scope.decodeScope('<think>x</think> {"filters": [{"table": "Missing"}]', []), error => !(error instanceof SyntaxError), 'cut-off JSON is repaired, then the scope checks decide');
});
