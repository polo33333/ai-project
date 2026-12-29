'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const load = (context, ...files) => { for (const file of files) vm.runInContext(fs.readFileSync(file, 'utf8'), context); };
const SHARED = 'src/frontend/embed-client/chat-stream.js', PAGE = 'src/frontend/shared/js/chat_reasoning_ui.js';

test('page chat shows its steps through the shared step line and stops it on removal', () => {
  const timers = new Map(), shown = []; let id = 0, now = 1000, text = 'Đang chuẩn bị câu trả lời…', removed = false;
  const current = { get textContent() { return text; }, set textContent(value) { text = value; shown.push(value); } };
  const root = { querySelector: () => current, remove() { removed = true; } };
  const context = vm.createContext({ window: {}, document: {}, Date: { now: () => now },
    setTimeout(fn) { timers.set(++id, fn); return id; }, clearTimeout(key) { timers.delete(key); } });
  const pass = ms => { now += ms; for (const [key, fn] of [...timers]) { timers.delete(key); fn(); } };
  load(context, SHARED, PAGE);
  const step = label => context.window.ChatReasoningUI.update(root, {}, label);
  step('Đang tìm bảng'); step('**Đang** truy vấn dữ liệu');
  assert.deepEqual(shown, []);
  pass(700);
  assert.equal(text, 'Đa');
  step('Đang diễn giải kết quả'); pass(100);
  assert.ok('Đang truy vấn dữ liệu'.startsWith(text) && text.length > 2, `typing goes on: ${text}`);
  pass(300);
  assert.equal(text, 'Đang truy vấn dữ liệu');
  assert.equal(timers.size, 1, 'the latest step waits its turn');
  root.remove();
  assert.equal(timers.size, 0);
  assert.ok(removed);
});

test('the light on the status title loops without a jump', () => {
  const css = fs.readFileSync('src/frontend/shared/css/chat-conversation.css', 'utf8');
  const size = Number(css.match(/chat-thinking-shimmer \{[^}]*background-size:([\d.]+)%/)[1]) / 100;
  const [, from, to] = css.match(/@keyframes chat-text-shimmer \{ from \{ background-position:(-?[\d.]+)% 0; \} to \{ background-position:(-?[\d.]+)% 0; \} \}/).map(Number);
  // Travel in text widths over the width of one repeat must be a whole number.
  const repeats = (from - to) / 100 * (size - 1) / size;
  assert.ok(Math.abs(repeats - Math.round(repeats)) < 1e-3 && Math.round(repeats) >= 1, `covers ${repeats} repeats`);
});

test('status keeps updating after reasoning text is shown', () => {
  const current = { textContent: 'Đang chuẩn bị câu trả lời…' };
  const content = { hidden: true, appendChild() {} };
  const root = { querySelector: selector => selector === '.chat-thinking-copy span' ? current : selector === '.chat-thinking-steps' ? content : null };
  const context = vm.createContext({ window: { matchMedia: () => ({ matches: true }) }, document: { hidden: false, createElement: () => ({ textContent: '' }) },
    setInterval: () => 1, clearInterval() {} });
  load(context, SHARED, PAGE);
  const ui = context.window.ChatReasoningUI;
  ui.update(root, { type: 'reasoning_delta', delta: 'Người dùng hỏi hợp đồng' });
  assert.equal(current.textContent, '');
  ui.update(root, { type: 'workflow_assessment' }, 'Đang kiểm tra quy trình có khớp câu hỏi');
  assert.equal(current.textContent, 'Đang kiểm tra quy trình có khớp câu hỏi');
  ui.update(root, { type: 'reasoning_delta', delta: ' theo mã' });
  assert.equal(current.textContent, 'Đang kiểm tra quy trình có khớp câu hỏi');
});
