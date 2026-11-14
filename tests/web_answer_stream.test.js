'use strict';

// Web search answers: shown while written, without the data tags of the request, and a
// retry of a web answer is sent with web search again.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createAnswerStream } = require('../src/backend/services/chat_answer_stream');
const { stripTags } = require('../src/backend/agent/harness/untrusted_content');

test('data tags copied around an answer are removed; other markup stays', () => {
  assert.equal(stripTags('<data-ab4cdc53ff58>\nCập nhật giá vàng.\n</data-ab4cdc53ff58>'), 'Cập nhật giá vàng.\n');
  assert.equal(stripTags('A <data-0123456789ab kind="web" source="x"> B'), 'A B');
  assert.equal(stripTags('Giá <b>x</b> <data-short> <data-0123456789abc>'), 'Giá <b>x</b> <data-short> <data-0123456789abc>');
});

test('a copied data tag does not stop the answer from streaming', () => {
  const events = [];
  const stream = createAnswerStream(event => events.push(event));
  const preview = stream.begin(true);
  preview.push('<final_answer><data-ab4cdc');
  assert.equal(events.length, 0, 'an unfinished tag holds the text back');
  preview.push('53ff58>\nGiá vàng SJC hôm nay giảm ');
  preview.push('1 triệu đồng mỗi lượng.\n</data-ab4cdc53ff58></final_answer>');
  const shown = events.filter(event => event.type === 'answer_delta').map(event => event.delta).join('');
  assert.ok(shown.startsWith('Giá vàng SJC hôm nay giảm'), shown);
  assert.doesNotMatch(shown, /data-/);
});

test('the web search path streams the answer and returns it without tags', async t => {
  const web = require('../src/backend/services/web_search_service');
  const providers = require('../src/backend/services/ai_provider_manager');
  const adapters = require('../src/backend/assistant/adapters');
  const provider = { id: 'cloud', name: 'Cloud', model: 'm', baseUrl: 'https://api.test.invalid' };
  t.mock.method(providers, 'getActiveProvider', () => provider);
  t.mock.method(web, 'search', async () => [{ title: 'Giá vàng', url: 'https://news.example/gia-vang', snippet: 'SJC 139 triệu' }]);
  t.mock.method(web, 'readPages', async results => results);
  let options;
  t.mock.method(adapters, 'dispatchToProvider', async (_provider, messages, _tools, _signal, received) => {
    options = received;
    assert.match(messages[0].content, /<final_answer>/, 'the web prompt asks for the final-answer block');
    for (const part of ['<final_answer><data-ab4cdc53ff58>\nGiá vàng SJC ', 'bán ra 139 triệu đồng [news.example].\n</data-ab4cdc53ff58></final_answer>']) received.onAnswer(part);
    return { content: '<final_answer><data-ab4cdc53ff58>\nGiá vàng SJC bán ra 139 triệu đồng [news.example].\n</data-ab4cdc53ff58></final_answer>', usage: null };
  });
  const events = [];
  const stream = createAnswerStream(event => events.push(event));
  const result = await require('../src/backend/assistant/web_chat').run('giá vàng hôm nay', { answerStream: stream });
  assert.equal(typeof options.onAnswer, 'function');
  assert.ok(events.some(event => event.type === 'answer_start' && event.verified === false));
  assert.match(result.replyText, /^<data-ab4cdc53ff58>/, 'web_chat returns the model text; core removes the tags');
  const core = require('../src/backend/assistant/core');
  const response = core._buildSuccessResponse('giá vàng hôm nay', result.replyText, [], provider, null, [], result.contextSelection, result.trace);
  assert.equal(response.replyText, 'Giá vàng SJC bán ra 139 triệu đồng [news.example].');
});

test('a retry of a web answer is sent with web search, whatever the switch shows now', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/frontend/shared/js/modules/page_chat.js'), 'utf8');
  const start = source.indexOf('function pageChatRetryUsesWeb');
  const end = source.slice(start).search(/\r?\n\}\r?\n/);
  const body = `${source.slice(start, start + end)}\n}`;
  const context = { window: { pageChatWebSearchEnabled: false } };
  vm.runInNewContext(`${body}; this.check = pageChatRetryUsesWeb;`, context);
  const check = context.check;
  assert.equal(check({ questionRecord: { webSearch: true } }), true);
  assert.equal(check({ questionRecord: { webSearch: false }, record: { html: '<span>Web Search</span>' } }), false, 'the stored mode wins');
  assert.equal(check({ questionRecord: {}, record: { html: '<div class="copilot-rag-context"><i class="fa-solid fa-globe"></i><span>Web Search</span><span>5 kết quả</span></div>' } }), true, 'older questions: from the answer label');
  assert.equal(check({ questionRecord: {}, record: { html: '<p>Không phải web</p>' } }), false);
  context.window.pageChatWebSearchEnabled = true;
  assert.equal(check({ questionRecord: {}, record: { html: '' } }), true);
  assert.match(source, /webSearch: window\.pageChatWebSearchEnabled === true,/, 'a new question records its mode');
  assert.match(source, /const webSearch = isRetry \? pageChatRetryUsesWeb\(retryContext\)/);
});
