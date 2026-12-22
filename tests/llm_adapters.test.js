'use strict';

// The protocol adapters (src/backend/llm/adapters): the same input must give the same HTTP
// request, the same answer object and the same stream callbacks as the adapters they replaced
// (assistant/adapters, removed in Phase 8). Those results were recorded in
// tests/fixtures/llm_adapters_golden.json while both ran side by side with identical output;
// LLM_ADAPTERS_GOLDEN=write records them again. The provider responses are samples built from
// each protocol's documented format (not recordings of live calls). Intended differences are
// tested apart, below the parity cases.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const adapters = require('../src/backend/llm/adapters');
const GOLDEN_FILE = path.join(__dirname, 'fixtures', 'llm_adapters_golden.json');
const writing = process.env.LLM_ADAPTERS_GOLDEN === 'write';
const golden = writing ? {} : JSON.parse(fs.readFileSync(GOLDEN_FILE, 'utf8'));
if (writing) process.on('exit', () => fs.writeFileSync(GOLDEN_FILE, JSON.stringify(golden, null, 1) + '\n'));

const json = body => () => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
const sse = events => () => new Response(events.map(event => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`).join(''), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
const ndjson = lines => () => new Response(lines.map(line => JSON.stringify(line)).join('\n') + '\n', { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } });
const failing = (status, text) => () => new Response(text, { status });

// Runs one adapter call with fetch answering from the given responders in turn.
async function capture(fn, responders, args) {
  const requests = [], events = [];
  const original = global.fetch;
  let index = 0;
  global.fetch = async (url, init) => { requests.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) }); return responders[Math.min(index++, responders.length - 1)](); };
  const options = { ...(args.options || {}) };
  if (options.onAnswer) options.onAnswer = text => events.push(['answer', text]);
  if (options.onReasoning) options.onReasoning = text => events.push(['reasoning', text]);
  if (options.onToolCall) options.onToolCall = () => events.push(['tool']);
  try {
    const result = await fn(args.provider, args.messages, args.tools || [], undefined, options).then(value => ({ value }), error => ({ error: { message: error.message, status: error.status, code: error.code } }));
    return { requests, events, ...result };
  } finally { global.fetch = original; }
}

// Ids made up from the clock differ between two runs; everything else must match.
const steady = value => JSON.parse(JSON.stringify(value ?? null).replace(/"(gemini|claude)-tool-\d+-(\d+)"/g, '"$1-tool-T-$2"').replace(/"tool-\d+"/g, '"tool-T"'));

async function same(name, newFn, responders, args) {
  const after = await capture(newFn, responders, args);
  const key = `${args.provider.id}:${name}`;
  const recorded = { requests: steady(after.requests), answer: steady(after.value ?? after.error), events: after.events };
  if (writing) { golden[key] = recorded; return after; }
  const before = golden[key];
  assert.ok(before, `${key}: recorded result`);
  assert.ok(after.requests.length > 0, `${name}: the adapter sent a request`);
  assert.deepEqual(recorded.requests, before.requests, `${name}: request`);
  assert.deepEqual(recorded.answer, before.answer, `${name}: answer`);
  assert.deepEqual(recorded.events, before.events, `${name}: stream callbacks`);
  return after;
}

const tools = [{ type: 'function', function: { name: 'plan_query', description: 'Lập hợp đồng truy vấn', parameters: { type: 'object', properties: { kind: { type: 'string' } } } } }];
const conversation = [
  { role: 'system', content: 'Bạn là trợ lý dữ liệu.' },
  { role: 'system', content: 'Hôm nay là 19/12/2026.' },
  { role: 'user', content: 'Có bao nhiêu trạm BTS?', images: [{ mimeType: 'image/png', data: 'iVBORw0KGgo=' }] },
  { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'plan_query', arguments: '{"kind":"data"}' } }] },
  { role: 'tool', tool_call_id: 'c1', name: 'plan_query', content: '{"rows":[{"n":12}]}' },
  { role: 'assistant', content: 'Có 12 trạm.' },
  { role: 'user', content: 'Còn trạm đang tắt?' }
];
const listeners = { onAnswer: true, onReasoning: true, onToolCall: true };

test('openai_chat: same requests, answers and callbacks as the adapter in use', async () => {
  const provider = { id: 'o', model: 'gpt-4o-mini', baseUrl: 'https://api.example.test/v1', apiKey: 'k', supportsToolCalling: true };
  const reply = { choices: [{ message: { role: 'assistant', content: 'Có 3 trạm.', reasoning_content: 'đếm' }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55 } };
  await same('json', adapters.ADAPTERS.openai_chat.call, [json(reply)], { provider, messages: conversation, tools });
  await same('stream', adapters.ADAPTERS.openai_chat.call, [sse([
    { choices: [{ index: 0, delta: { reasoning_content: 'Đang xét' } }] },
    { choices: [{ index: 0, delta: { content: 'Có ' } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'x1', function: { name: 'plan_query', arguments: '{"ki' } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'nd":"data"}' } }] } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 } }, '[DONE]'])],
  { provider, messages: conversation, tools, options: listeners });
  await same('stream unsupported -> retried without', adapters.ADAPTERS.openai_chat.call,
    [failing(400, '{"error":{"message":"streaming is not supported for this model"}}'), json(reply)], { provider, messages: conversation, options: listeners });
  await same('cut stream', adapters.ADAPTERS.openai_chat.call, [sse([{ choices: [{ index: 0, delta: { content: 'Có' } }] }])], { provider, messages: conversation, options: listeners });
  await same('error body', adapters.ADAPTERS.openai_chat.call, [failing(429, '{"error":{"message":"Rate limit","code":"rate_limit_exceeded","metadata":{"provider_name":"x"}}}')], { provider, messages: conversation });
  await same('error text', adapters.ADAPTERS.openai_chat.call, [failing(502, '<html> bad   gateway </html>')], { provider, messages: conversation });
});

test('openai_responses: same requests, answers and callbacks, encrypted reasoning kept', async () => {
  const provider = { id: 'r', model: 'o4-mini', baseUrl: 'https://api.openai.com/v1/', apiKey: 'k', supportsToolCalling: true };
  const items = [{ type: 'reasoning', encrypted_content: 'gAAAA', summary: [] }, { type: 'function_call', call_id: 'f1', name: 'plan_query', arguments: '{}' }];
  const messages = [...conversation, { role: 'assistant', content: null, responseItems: items, tool_calls: [{ id: 'f1', type: 'function', function: { name: 'plan_query', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'f1', content: 'ok' }];
  const after = await same('stream', adapters.ADAPTERS.openai_responses.call, [sse([
    { type: 'response.output_item.added', item: { type: 'function_call' } },
    { type: 'response.reasoning_summary_text.delta', delta: 'Xét bảng' },
    { type: 'response.output_text.delta', delta: 'Xong' },
    { type: 'response.completed', response: { status: 'completed', output: [...items, { type: 'message', content: [{ type: 'output_text', text: 'Xong' }] }], usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } } }])],
  { provider, messages, tools, options: listeners });
  assert.equal(after.requests[0].body.input.find(item => item.type === 'reasoning').encrypted_content, 'gAAAA');
  await same('failed', adapters.ADAPTERS.openai_responses.call, [sse([{ type: 'response.failed', response: { error: { message: 'boom' } } }])], { provider, messages: conversation });
});

test('gemini: same requests, answers and callbacks; thought signatures go back unchanged', async () => {
  const provider = { id: 'g', model: 'gemini-3-flash-preview', baseUrl: 'https://generativelanguage.googleapis.com', apiKey: 'k', supportsToolCalling: true };
  const rawParts = [{ text: 'suy nghĩ', thought: true }, { functionCall: { name: 'plan_query', args: { kind: 'data' } }, thoughtSignature: 'CsYB' }];
  const messages = conversation.map(message => (message.tool_calls ? { ...message, rawParts } : message));
  const answer = { candidates: [{ content: { parts: [{ text: 'nghĩ', thought: true }, { text: 'Có 2 trạm' }, { text: ' đang tắt.' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 80, candidatesTokenCount: 6, totalTokenCount: 96, thoughtsTokenCount: 10, cachedContentTokenCount: 40 } };
  const after = await same('json', adapters.ADAPTERS.gemini.call, [json(answer)], { provider, messages, tools });
  assert.equal(after.requests[0].body.contents[1].parts[1].thoughtSignature, 'CsYB');
  assert.ok(!after.requests[0].url.includes('key='), 'the key is not in the address');
  await same('stream with thinking', adapters.ADAPTERS.gemini.call, [sse([
    { candidates: [{ content: { parts: [{ text: 'Đang xét', thought: true }] } }] },
    { candidates: [{ content: { parts: [{ functionCall: { name: 'plan_query', args: { kind: 'chat' } }, thoughtSignature: 'Zx' }] } }] },
    { candidates: [{ content: { parts: [] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 } }])],
  { provider, messages, tools, options: { ...listeners, reasoningEffort: 'low' } });
  await same('flash-lite budget', adapters.ADAPTERS.gemini.call, [json(answer)], { provider: { ...provider, model: 'gemini-2.5-flash-lite' }, messages, options: { onAnswer: true } });
  await same('schema output', adapters.ADAPTERS.gemini.call, [json(answer)], { provider: { ...provider, responseFormat: { type: 'object' } }, messages });
  await same('/openai endpoint', adapters.call, [json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] })],
    { provider: { ...provider, baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', apiFormat: 'gemini' }, messages: conversation });
  await same('error', adapters.ADAPTERS.gemini.call, [failing(503, '{"error":{"message":"The model is overloaded."}}')], { provider, messages });
  await same('no candidate', adapters.ADAPTERS.gemini.call, [json({ candidates: [] })], { provider, messages });
  process.env.AI_GEMINI_STABLE_SYSTEM = 'true';
  try { await same('stable system', adapters.ADAPTERS.gemini.call, [json(answer)], { provider, messages }); } finally { delete process.env.AI_GEMINI_STABLE_SYSTEM; }
});

test('anthropic: same requests and answers for a call without listeners', async () => {
  const provider = { id: 'a', model: 'claude-x', baseUrl: 'https://api.anthropic.com', apiKey: 'k', supportsToolCalling: true };
  const reply = { content: [{ type: 'text', text: 'Có 2.' }, { type: 'tool_use', id: 'tu1', name: 'plan_query', input: { kind: 'data' } }], stop_reason: 'tool_use',
    usage: { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 30, cache_creation_input_tokens: 5 } };
  await same('tool use', adapters.ADAPTERS.anthropic.call, [json(reply)], { provider, messages: [...conversation, { role: 'tool', tool_call_id: 'c1', content: 'thêm' }], tools });
  await same('text', adapters.ADAPTERS.anthropic.call, [json({ content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } })], { provider, messages: conversation });
  await same('error', adapters.ADAPTERS.anthropic.call, [failing(529, '{"error":{"message":"Overloaded"}}')], { provider, messages: conversation });
});

test('ollama: same requests, answers and callbacks, including the retry without thinking', async () => {
  const provider = { id: 'l', model: 'qwen3:8b', baseUrl: 'http://localhost:11434', supportsToolCalling: true, numCtx: 8192 };
  const done = { message: { role: 'assistant', content: 'Có 4 trạm.' }, done: true, done_reason: 'stop', prompt_eval_count: 30, eval_count: 6 };
  await same('json', adapters.ADAPTERS.ollama.call, [json(done)], { provider, messages: conversation, tools });
  await same('ndjson stream', adapters.ADAPTERS.ollama.call, [ndjson([
    { message: { content: '', thinking: 'xét' } }, { message: { content: 'Có ' } },
    { message: { content: '', tool_calls: [{ function: { name: 'plan_query', arguments: { kind: 'data' } } }] } },
    { message: { content: '4.' }, done: true, done_reason: 'stop', prompt_eval_count: 3, eval_count: 2 }])], { provider, messages: conversation, tools, options: listeners });
  const thinkingOnly = { message: { role: 'assistant', content: '', thinking: 'nghĩ mãi' }, done: true, done_reason: 'length', prompt_eval_count: 30, eval_count: 2048 };
  await same('empty after thinking -> retried', adapters.ADAPTERS.ollama.call, [json(thinkingOnly), json(done)], { provider: { ...provider, think: true }, messages: conversation });
  await same('still empty', adapters.ADAPTERS.ollama.call, [json(thinkingOnly)], { provider: { ...provider, think: true }, messages: conversation });
  await same('json format', adapters.ADAPTERS.ollama.call, [json(done)], { provider: { ...provider, responseFormat: { type: 'object' } }, messages: conversation });
  await same('error', adapters.ADAPTERS.ollama.call, [failing(500, 'model not found')], { provider, messages: conversation });
  const task = { state: { a: 1 }, questions: { q1: 'x', q2: 'y' } };
  await same('decision', adapters.call, [json({ answers: {}, usage: { input_tokens: 4, output_tokens: 2 } })],
    { provider: { ...provider, apiFormat: 'ollama-decision', decisionTask: task }, messages: [] });
});

test('the protocol chosen for a provider', () => {
  const cases = [
    [{ apiFormat: 'openai-responses' }, {}, 'openai_responses'],
    [{ baseUrl: 'https://api.openai.com/v1', model: 'o4-mini' }, { onReasoning() {} }, 'openai_responses'],
    [{ baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o' }, { onReasoning() {} }, 'openai_chat'],
    [{ apiFormat: 'ollama-decision' }, {}, 'ollama_decision'],
    [{ type: 'Anthropic' }, {}, 'anthropic'],
    [{ baseUrl: 'https://generativelanguage.googleapis.com' }, {}, 'gemini'],
    [{ type: 'Google Gemini API', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' }, {}, 'openai_chat'],
    [{ type: 'Ollama (Local)' }, {}, 'ollama'],
    [{ baseUrl: 'http://192.168.1.5:11434' }, {}, 'ollama'],
    [{ baseUrl: 'http://localhost:1234/v1' }, {}, 'openai_chat']
  ];
  for (const [provider, options, expected] of cases) assert.equal(adapters.protocolOf(provider, options), expected, JSON.stringify(provider));
});

// Intended differences (04 §A.2).
test('openai_chat sends response_format and the provider temperature', () => {
  const build = schema => adapters.ADAPTERS.openai_chat.build({ provider: { model: 'm', baseUrl: 'http://localhost:1234/v1', responseFormat: schema, temperature: 0.1 }, messages: [] }).body;
  assert.deepEqual(build({ type: 'object' }).response_format, { type: 'json_schema', json_schema: { name: 'response', schema: { type: 'object' }, strict: false } });
  assert.deepEqual(build('json').response_format, { type: 'json_object' });
  assert.equal(build(null).response_format, undefined);
  assert.equal(build(null).temperature, 0.1);
});

test('gemini matches a tool result without a name to its call, and keeps the id Gemini gives', () => {
  const body = adapters.ADAPTERS.gemini.build({ provider: { model: 'gemini-2.0-flash', baseUrl: 'x' }, messages: [
    { role: 'assistant', content: '', tool_calls: [{ id: 'c9', type: 'function', function: { name: 'execute_sql_query', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c9', content: '{"rows":[]}' }] }).body;
  assert.equal(body.contents[1].parts[0].functionResponse.name, 'execute_sql_query');
  const parsed = adapters.ADAPTERS.gemini.parse({ candidates: [{ content: { parts: [{ functionCall: { id: 'fc-1', name: 'x', args: {} } }] }, finishReason: 'STOP' }] });
  assert.equal(parsed.tool_calls[0].id, 'fc-1');
});

test('anthropic streams text, thinking and tool calls, and returns thinking blocks for the next turn', async () => {
  const provider = { id: 'a', model: 'claude-x', baseUrl: 'https://api.anthropic.com', apiKey: 'k', supportsToolCalling: true, thinkingBudget: 2048 };
  const run = await capture(adapters.ADAPTERS.anthropic.call, [sse([
    { type: 'message_start', message: { usage: { input_tokens: 12, cache_read_input_tokens: 4 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Xét bảng' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Đang tra.' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'tu1', name: 'plan_query' } },
    { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"kind":' } },
    { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '"data"}' } },
    { type: 'content_block_stop', index: 2 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 20 } },
    { type: 'message_stop' }])], { provider, messages: conversation, tools, options: listeners });
  const body = run.requests[0].body;
  assert.equal(body.stream, true);
  assert.deepEqual(body.thinking, { type: 'enabled', budget_tokens: 2048 });
  assert.equal(body.temperature, undefined);
  assert.deepEqual(run.events, [['reasoning', 'Xét bảng'], ['answer', 'Đang tra.'], ['tool']]);
  assert.equal(run.value.content, 'Đang tra.');
  assert.deepEqual(run.value.tool_calls, [{ id: 'tu1', type: 'function', function: { name: 'plan_query', arguments: '{"kind":"data"}' } }]);
  assert.deepEqual(run.value.usage, { inputTokens: 16, outputTokens: 20, totalTokens: 36, cachedInputTokens: 4, cacheWriteTokens: 0 });
  assert.equal(run.value.rawContent[0].signature, 'sig');
  const next = adapters.ADAPTERS.anthropic.convert([{ role: 'assistant', content: 'Đang tra.', tool_calls: run.value.tool_calls, rawContent: run.value.rawContent }]);
  assert.equal(next[0].content[0].type, 'thinking', 'the signed thinking block is sent back first');
  const cut = await capture(adapters.ADAPTERS.anthropic.call, [sse([{ type: 'message_start', message: { usage: {} } }])], { provider, messages: conversation, options: listeners });
  assert.match(cut.error.message, /stream ended before completion/);
});

test('the gateway answers through its protocol adapters', async t => {
  const llm = require('../src/backend/llm');
  const usage = require('../src/backend/services/ai_usage_service');
  const os = require('node:os');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-adapters-'));
  const original = usage.service;
  usage.service = new usage.AiUsageService({ directory });
  const originalFetch = global.fetch;
  global.fetch = json({ choices: [{ message: { content: 'Có 12 trạm.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } });
  t.after(() => { usage.service = original; global.fetch = originalFetch; fs.rmSync(directory, { recursive: true, force: true }); });
  const ask = () => llm.createLlmClient({ requestId: 'r', signal: new AbortController().signal, deadline: Date.now() + 10000 })
    .call({ provider: { id: 'o', model: 'm', baseUrl: 'https://api.example.test/v1' }, messages: [{ role: 'user', content: 'x' }], purpose: 'chat' });
  const { raw } = await ask();
  assert.equal(raw.content, 'Có 12 trạm.');
  assert.equal(raw.usage.totalTokens, 6);
});
