'use strict';

// Phase 5.11–5.13: the context builder gives the same messages as before, the overflow
// ladder shortens history without a model call and ends with CONTEXT_TOO_LARGE, and
// TOKEN_CALIBRATION=on corrects the estimate used to decide whether a prompt fits.
const test = require('node:test');
const assert = require('node:assert/strict');
const { fromStage } = require('../src/backend/agent/context/sections');
const { build } = require('../src/backend/agent/context/builder');
const { summarize } = require('../src/backend/agent/context/summarizer');
const overflow = require('../src/backend/agent/context/overflow');

// What steps/dispatch.js built before 5.11, kept here as the reference.
function before(stageMessages, clock, conversation, local) {
  return stageMessages === conversation ? stageMessages
    : stageMessages[0]?.role !== 'system' ? [{ role: 'system', content: clock }, ...stageMessages]
    : local ? stageMessages.map((message, index) => index ? message : { ...message, content: `${message.content}\n${clock}` })
    : [stageMessages[0], { role: 'system', content: clock }, ...stageMessages.slice(1)];
}

test('the builder gives byte-identical messages for every stage shape, remote and local', () => {
  const clock = 'Current request time: 2026-12-19 10:00 (Asia/Ho_Chi_Minh).';
  const conversation = [{ role: 'system', content: 'Shared rules.' }, { role: 'user', content: 'q1' }];
  const shapes = [
    conversation,
    [{ role: 'system', content: 'Rules.' }, { role: 'user', content: 'Câu hỏi' }],
    [{ role: 'system', content: 'Rules.' }, { role: 'system', content: 'PREVIOUS: []' }, { role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }],
    [{ role: 'user', content: 'chỉ có câu hỏi' }],
    [{ role: 'system', content: 'Only rules.' }],
    [{ role: 'system', content: 'Rules.' }, { role: 'assistant', content: 'x', tool_calls: [{ id: '1', function: { name: 't', arguments: '{}' } }] }, { role: 'tool', tool_call_id: '1', name: 't', content: '{}' }],
  ];
  for (const local of [false, true]) for (const shape of shapes) {
    const { messages, footprint } = build(fromStage(shape, { clock, conversation }), { local });
    assert.deepEqual(messages, before(shape, clock, conversation, local), JSON.stringify({ local, shape }).slice(0, 120));
    assert.ok(Object.values(footprint).every(value => value >= 0));
  }
  const { footprint } = build(fromStage(shapes[2], { clock, conversation }));
  assert.deepEqual(Object.keys(footprint), ['rules', 'clock', 'history', 'user']);
});

const turns = count => Array.from({ length: count }, (_, index) => [
  { role: 'user', content: `Câu hỏi số ${index + 1} về doanh thu tháng ${index + 1}` },
  { role: 'assistant', content: '', tool_calls: [{ id: `c${index}`, function: { name: 'execute_sql_query', arguments: '{"sql":"SELECT 1"}' } }] },
  { role: 'tool', tool_call_id: `c${index}`, name: 'execute_sql_query', content: JSON.stringify({ rows: Array(40).fill({ value: 'x'.repeat(40) }) }) },
  { role: 'assistant', content: `Doanh thu tháng ${index + 1} là ${index + 1}00 triệu đồng.` },
]).flat();

test('summarizer: recent turns stay as they are, older ones become one cut-from-text block', () => {
  const history = turns(10);
  const short = summarize(history, { keep: 4 });
  assert.equal(short.summarized, 6);
  assert.equal(short.messages[0].role, 'system');
  assert.match(short.messages[0].content, /^EARLIER TURNS[\s\S]*1\. Asked: Câu hỏi số 1 về doanh thu tháng 1 \| tools: execute_sql_query \| answered: Doanh thu tháng 1 là 100 triệu đồng\./);
  assert.deepEqual(short.messages.slice(1), history.slice(24), 'the last 4 turns are unchanged');
  assert.equal(short.messages[1].role, 'user', 'no tool result is left without its call');
  assert.deepEqual(summarize(turns(3), { keep: 4 }), { messages: turns(3), summarized: 0 });
});

test('overflow ladder: fits at the first rung that is enough, otherwise CONTEXT_TOO_LARGE with a hint', () => {
  const messages = [{ role: 'system', content: 'Rules.' }, ...turns(12), { role: 'user', content: 'Câu hỏi hiện tại' }];
  const size = list => JSON.stringify(list).length;
  assert.deepEqual(overflow.fit(messages, () => true), { messages, fitted: true, steps: [] });
  const fitted = overflow.fit(messages, list => size(list) < size(messages) * 0.6);
  assert.equal(fitted.fitted, true);
  assert.equal(fitted.messages.at(-1).content, 'Câu hỏi hiện tại');
  assert.equal(fitted.messages[0].content, 'Rules.');
  assert.ok(fitted.steps.length >= 1 && fitted.steps[0].rung === 'history_summary');
  const tight = overflow.fit(messages, list => size(list) < 300);
  assert.deepEqual(tight.steps.map(step => [step.keep, step.maxLines]), [[8, undefined], [4, undefined], [2, undefined], [2, 10], [1, 3], [1, 0]]);
  assert.equal(tight.fitted, false);
  const error = overflow.tooLarge({ providerId: 'p', neededTokens: 9000, contextWindow: 8192, steps: tight.steps });
  assert.deepEqual([error.code, require('../src/backend/llm/errors').classOf(error)], ['CONTEXT_TOO_LARGE', 'context_overflow']);
  assert.match(error.hint, /thu hẹp câu hỏi/);
  const status = require('../src/backend/agent/harness/answer_status');
  assert.equal(status.category('CONTEXT_TOO_LARGE'), 'CONTEXT_TOO_LARGE');
  assert.equal(status.fallbackReply('CONTEXT_TOO_LARGE', []), overflow.HINT);
  assert.equal(status.category('CONTEXT_BUDGET_EXCEEDED'), 'BUDGET_EXHAUSTED', 'unchanged');
  assert.deepEqual(overflow.largerFirst([{ id: 'a', w: 8 }, { id: 'b', w: 32 }, { id: 'c', w: 8 }], item => item.w).map(item => item.id), ['b', 'a', 'c']);
});

test('TOKEN_CALIBRATION: "on" corrects the fit estimate after enough calls; "log" (default) never does', t => {
  const llm = require('../src/backend/llm');
  const { createCalibrator, keyOf, MIN_SAMPLES } = require('../src/backend/llm/tokens');
  const provider = { id: 'g', model: 'gemini-3.5-flash-lite' };
  const saved = process.env.TOKEN_CALIBRATION;
  t.after(() => { saved === undefined ? delete process.env.TOKEN_CALIBRATION : process.env.TOKEN_CALIBRATION = saved; });
  delete process.env.TOKEN_CALIBRATION;
  assert.equal(llm.calibratedEstimate(provider, 1000), 1000);
  const on = createCalibrator({ mode: 'on' });
  for (let index = 0; index < MIN_SAMPLES; index++) on.observe(keyOf(provider), 1000, 730);
  assert.equal(on.adjusted(keyOf(provider), 1000), 730);
  const log = createCalibrator({ mode: 'log' });
  for (let index = 0; index < MIN_SAMPLES; index++) log.observe(keyOf(provider), 1000, 730);
  assert.equal(log.adjusted(keyOf(provider), 1000), 1000);
});

test('summarizer: the list of older turns can be cut to the latest ones, the rest only counted', () => {
  const short = summarize(turns(10), { keep: 2, maxLines: 3 });
  assert.equal(short.summarized, 8);
  assert.match(short.messages[0].content, /\(5 earlier turns not listed\)\n6\. Asked: Câu hỏi số 6/);
  assert.equal((short.messages[0].content.match(/Asked:/g) || []).length, 3);
  assert.doesNotMatch(summarize(turns(10), { keep: 1, maxLines: 0 }).messages[0].content, /Asked:/);
});

test('5.11: system prompts by named parts keep the bytes of the templates they replaced', () => {
  const { joinParts } = require('../src/backend/agent/context/sections');
  // steps/prepare.js: [...caller system messages, rules, join path, page note, clock].filter(Boolean).join('\n\n')
  const prepareCases = [
    [['CALLER A', 'CALLER B'], 'RULES', 'JOIN', 'PAGE', 'CLOCK'],
    [[], 'RULES', 'JOIN', '', 'CLOCK'],
    [['ONLY'], 'RULES', '', null, 'CLOCK'],
    [['', 'X'], 'RULES', 'JOIN', undefined, '']
  ];
  for (const [callers, rules, join, page, clock] of prepareCases) {
    const before = [...callers, rules, join, page, clock].filter(Boolean).join('\n\n');
    const after = joinParts([...callers.map((text, index) => ({ id: `caller_${index}`, text })), { id: 'agent_rules', text: rules },
      { id: 'join_path', text: join }, { id: 'page', text: page }, { id: 'clock', text: clock }], '\n\n');
    assert.equal(after.content, before);
  }
  // assistant/core.js: `${persona}\n\n${governance}${knowledge}${reference}${web}${memory ? `\n\n# Memory hội thoại\n${memory}` : ''}`
  const coreCases = [
    ['PERSONA', 'GOV', '\n\nKNOW', '', '\n\nWEB', 'MEM'],
    ['PERSONA', 'GOV', '', '\n\nREF', '', ''],
    ['', 'GOV', '', '', '', 'MEM']
  ];
  for (const [persona, governance, knowledge, reference, web, memory] of coreCases) {
    const before = `${persona}\n\n${governance}${knowledge}${reference}${web}${memory ? `\n\n# Memory hội thoại\n${memory}` : ''}`;
    const after = joinParts([{ id: 'persona_schema', text: persona }, { id: 'governance', before: '\n\n', text: governance },
      { id: 'knowledge', text: knowledge }, { id: 'reference', text: reference }, { id: 'web', text: web },
      { id: 'memory', before: '\n\n# Memory hội thoại\n', text: memory }]);
    assert.equal(after.content, before);
    assert.ok(after.footprint.governance > 0);
    assert.equal('knowledge' in after.footprint, Boolean(knowledge));
  }
});
