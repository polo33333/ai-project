'use strict';

// Phase 2 types: gateway parts and messages, the lossless conversion of today's messages, the
// purpose table, and the runtime state that refuses unknown keys.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const types = require('../src/backend/llm/types');
const messages = require('../src/backend/llm/messages');
const purposes = require('../src/backend/llm/purposes');
const runtime = require('../src/backend/agent/runtime/types');

const { parts: P } = types;

test('part constructors build valid parts and refuse incomplete ones', () => {
  assert.deepEqual(P.text('xin chào'), { type: 'text', text: 'xin chào' });
  assert.deepEqual(P.toolCall('c1', 'plan_query', { kind: 'data' }), { type: 'tool_call', id: 'c1', name: 'plan_query', args: { kind: 'data' } });
  assert.deepEqual(P.toolResult('c1', 'execute_sql_query', '{"rows":[]}'), { type: 'tool_result', callId: 'c1', name: 'execute_sql_query', content: '{"rows":[]}' });
  assert.deepEqual(P.reasoning({ text: 'nghĩ', source: 'thinking' }), { type: 'reasoning', text: 'nghĩ', source: 'thinking' });
  assert.throws(() => P.toolCall('', 'x'), /LLM_TYPE_INVALID/);
  assert.throws(() => P.toolResult(null, 'x', ''), /LLM_TYPE_INVALID/);
  assert.throws(() => P.image('image/png'), /LLM_TYPE_INVALID/);
  assert.throws(() => P.opaque('gemini'), /LLM_TYPE_INVALID/);
  assert.throws(() => types.message('robot', []), /unknown role/);
  assert.throws(() => types.message('user', [P.toolCall('c', 'x')]), /tool_call/);
  assert.throws(() => types.message('assistant', [P.toolResult('c', 'x', '')]), /tool_result/);
  const msg = types.message('assistant', [P.text('Có '), P.text('12 trạm.'), P.toolCall('c1', 'plan_query', { kind: 'data' })]);
  assert.equal(types.textOf(msg), 'Có 12 trạm.');
  assert.deepEqual(types.toolCallsOf(msg), [{ id: 'c1', name: 'plan_query', args: { kind: 'data' } }]);
  assert.equal(types.ERROR_CLASSES.length, 11);
});

// Messages as the harness and each adapter build them today.
const samples = {
  system: { role: 'system', content: 'Bạn là trợ lý dữ liệu.' },
  user: { role: 'user', content: 'Có bao nhiêu trạm BTS đang hoạt động?' },
  userWithImage: { role: 'user', content: 'Ảnh này là gì?', images: [{ mimeType: 'image/png', data: 'iVBORw0KGgo=' }] },
  assistantText: { role: 'assistant', content: 'Có 12 trạm đang hoạt động.' },
  assistantEmptyCalls: { role: 'assistant', content: '', tool_calls: [{ id: 'call-0-0', type: 'function', function: { name: 'plan_query', arguments: '{"kind":"data","root":"T_BTS"}' } }] },
  assistantNullContent: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'execute_sql_query', arguments: '{\n  "sql": "SELECT 1"\n}' } }] },
  brokenArguments: { role: 'assistant', content: '', tool_calls: [{ id: 'c2', type: 'function', function: { name: 'plan_query', arguments: '{"kind":"da' } }] },
  geminiThought: { role: 'assistant', content: '', tool_calls: [{ id: 'g1', type: 'function', function: { name: 'plan_query', arguments: '{"kind":"chat"}' } }],
    rawParts: [{ text: 'suy nghĩ', thought: true }, { functionCall: { name: 'plan_query', args: { kind: 'chat' } }, thoughtSignature: 'CsYBAdHtim9…' }] },
  responsesItems: { role: 'assistant', content: 'Xong.', responseItems: [{ type: 'reasoning', encrypted_content: 'gAAAA…', summary: [] }, { type: 'message', content: [{ type: 'output_text', text: 'Xong.' }] }],
    tool_calls: null },
  openaiReasoning: { role: 'assistant', content: 'Kết quả là 5.', reasoning_content: 'Cộng 2 và 3.' },
  ollamaThinking: { role: 'assistant', content: '', thinking: 'Đang xét…', tool_calls: [] },
  toolResult: { role: 'tool', tool_call_id: 'c1', name: 'execute_sql_query', content: '{"rows":[{"n":12}]}' },
  ollamaToolResult: { role: 'tool', tool_call_id: 'c1', tool_name: 'execute_sql_query', content: '{"rows":[]}' },
  toolWithoutId: { role: 'tool', name: 'legacy_tool', content: 'kết quả' },
  backendGenerated: { role: 'assistant', content: 'Đã chạy quy trình.', backendGenerated: true, sources: [{ id: 'doc-1' }] },
  objectContent: { role: 'user', content: { question: 'x', tables: ['T_BTS'] } },
  absentContent: { role: 'assistant', tool_calls: [{ id: 'c3', type: 'function', function: { name: 'list_workflows', arguments: '{}' } }] },
  extraCallFields: { role: 'assistant', content: '', tool_calls: [{ id: 'c4', type: 'function', index: 0, function: { name: 'x', arguments: '{}' } }] },
};

test('every message shape of today converts to parts and back without losing a field', () => {
  const failures = messages.roundTripFailures(Object.values(samples));
  assert.deepEqual(failures, [], JSON.stringify(failures, null, 2));
});

test('conversion puts provider data in opaque parts and keeps the exact argument text', () => {
  const gemini = messages.fromLegacy(samples.geminiThought);
  const opaque = gemini.parts.find(part => part.type === 'opaque');
  assert.equal(opaque.provider, 'gemini');
  assert.equal(opaque.data[1].thoughtSignature, 'CsYBAdHtim9…', 'the thought signature goes back to Gemini unchanged');
  assert.deepEqual(types.toolCallsOf(gemini), [{ id: 'g1', name: 'plan_query', args: { kind: 'chat' } }]);
  const responses = messages.fromLegacy(samples.responsesItems);
  assert.equal(responses.parts.find(part => part.type === 'opaque').kind, 'responses_items');
  const broken = messages.fromLegacy(samples.brokenArguments).parts.find(part => part.type === 'tool_call');
  assert.deepEqual(broken.args, {});
  assert.equal(broken.argsText, '{"kind":"da', 'invalid JSON from the model is kept as written');
  const pretty = messages.fromLegacy(samples.assistantNullContent).parts.find(part => part.type === 'tool_call');
  assert.deepEqual(pretty.args, { sql: 'SELECT 1' });
  assert.equal(pretty.argsText, '{\n  "sql": "SELECT 1"\n}');
  const result = messages.fromLegacy(samples.toolResult);
  assert.deepEqual(result.parts, [{ type: 'tool_result', callId: 'c1', name: 'execute_sql_query', content: '{"rows":[{"n":12}]}' }]);
  assert.deepEqual(messages.fromLegacy(samples.backendGenerated).meta, { backendGenerated: true });
  assert.deepEqual(messages.fromLegacy(samples.userWithImage).parts[1], { type: 'image', mime: 'image/png', data: 'iVBORw0KGgo=' });
  assert.deepEqual(messages.fromLegacy(samples.ollamaThinking).parts[0], { type: 'reasoning', text: 'Đang xét…', source: 'thinking' });
});

test('a whole conversation converts both ways', () => {
  const conversation = [samples.system, samples.user, samples.assistantEmptyCalls, samples.toolResult, samples.assistantText];
  assert.deepEqual(messages.toLegacyAll(messages.fromLegacyAll(conversation)), conversation);
  assert.throws(() => messages.fromLegacy({ role: 'robot', content: 'x' }), /LLM_MESSAGE_INVALID/);
});

test('every stage name recorded in the chat log and live evaluations has a purpose', () => {
  // The 23 stage names of MODEL_USAGE steps seen on 19/12/2026 (chat log + artifacts/live-eval).
  const seen = ['agent', 'v2_contract', 'semantic_intent_review', 'memory_resolution', 'schema_scope_resolution', 'v2_contract_repair',
    'workflow_suitability', 'v2_chat', 'workflow_preference', 'final_synthesis', 'memory_resolution_repair', 'v2_document', 'v2_narration',
    'schema_description_synthesis', 'calculation_scope_assessment', 'knowledge_answer', 'answer_feedback', 'chart_output', 'v2_document_repair',
    'web_answer', 'result_grouping_binding', 'v2_chat_retry', 'analysis_task_resolution'];
  assert.deepEqual(purposes.unmappedStages(seen), []);
  for (const [stage, entry] of Object.entries(purposes.STAGES)) {
    assert.ok(purposes.PURPOSES[entry.purpose], `${stage} -> ${entry.purpose}`);
    const file = path.join(__dirname, '../src/backend', entry.from);
    assert.ok(fs.existsSync(file), `${stage}: ${entry.from} exists`);
    assert.ok(fs.readFileSync(file, 'utf8').includes(`'${stage}'`), `${stage} is sent from ${entry.from}`);
  }
  assert.equal(purposes.purposeOfStage('v2_contract'), 'contract');
  assert.equal(purposes.purposeOfStage('nothing'), null);
});

test('the direct model callers exist and each has a purpose and a phase', () => {
  assert.equal(purposes.DIRECT_CALLERS.length, 8);
  for (const caller of purposes.DIRECT_CALLERS) {
    assert.ok(fs.existsSync(path.join(__dirname, '../src/backend', caller.file)), caller.file);
    assert.ok(purposes.PURPOSES[caller.purpose], caller.purpose);
    assert.match(caller.phase, /^P\d$/);
  }
});

test('run context is complete and frozen; run state refuses unknown keys and phases', () => {
  const ctx = runtime.createRunContext({ requestId: 'r1', signal: new AbortController().signal, deadline: Date.now() + 1000, requestTime: new Date('2026-12-19T00:00:00Z'), config: { a: 1 } });
  assert.ok(Object.isFrozen(ctx));
  assert.ok(Object.isFrozen(ctx.config));
  assert.throws(() => runtime.createRunContext({ requestId: 'r1' }), /RUN_CONTEXT_INCOMPLETE/);
  assert.throws(() => runtime.createRunContext({ requestId: 'r', signal: {}, deadline: 1, requestTime: new Date() }), /signal/);

  const state = runtime.initialState();
  const next = runtime.apply(state, { phase: 'plan', contract: { kind: 'data' }, counters: { modelCalls: 1 } });
  assert.equal(next.phase, 'plan');
  assert.deepEqual(next.counters, { modelCalls: 1, repairs: 0, fallbacks: [] });
  assert.equal(state.phase, 'prepare', 'the old state is left as it was');
  assert.throws(() => runtime.apply(state, { sqlResult: [] }), error => error.code === 'RUN_STATE_KEY_UNKNOWN');
  assert.throws(() => runtime.apply(state, { counters: { retries: 1 } }), /counters\.retries/);
  assert.throws(() => runtime.apply(state, { phase: 'thinking' }), error => error.code === 'RUN_STATE_PHASE_UNKNOWN');
  assert.throws(() => runtime.apply(state, null), /RUN_STATE_PATCH_INVALID/);
});

test('steps and step results are checked when built', () => {
  const step = runtime.step({ name: 'plan', run: async () => runtime.stepResult('continue'), timeoutMs: 1000, retry: { maxAttempts: 2, on: ['rate_limit'] } });
  assert.ok(Object.isFrozen(step));
  assert.throws(() => runtime.step({ name: 'x' }), /STEP_INVALID/);
  assert.throws(() => runtime.step({ name: 'x', run: () => {}, timeoutMs: 0 }), /timeoutMs/);
  assert.throws(() => runtime.step({ name: 'x', run: () => {}, retry: { maxAttempts: 0, on: [] } }), /retry/);
  assert.deepEqual(runtime.stepResult('done', { patch: { phase: 'done' } }), { status: 'done', patch: { phase: 'done' } });
  assert.throws(() => runtime.stepResult('handoff'), /needs next/);
  assert.throws(() => runtime.stepResult('fail'), /needs error/);
  assert.throws(() => runtime.stepResult('maybe'), /STEP_RESULT_INVALID/);
});
