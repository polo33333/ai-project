'use strict';
// How every chat types an answer out and keeps its last line in view (embed-client/chat-stream.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('src/frontend/embed-client/chat-stream.js', 'utf8');

// A browser reduced to a clock, screen frames and timers. `frames: false` is a hidden tab: frames never come.
function browser({ frames = true, hidden = false, reduced = false, step = 16 } = {}) {
  let now = 1000, next = 0;
  const pending = new Map(), timers = new Map();
  const window = { document: { hidden }, matchMedia: () => ({ matches: reduced }),
    requestAnimationFrame: fn => { pending.set(++next, fn); return next; }, cancelAnimationFrame: id => pending.delete(id) };
  const context = vm.createContext({ window, Date: { now: () => now },
    setTimeout: (fn, wait) => { timers.set(++next, { fn, at: now + wait }); return next; }, clearTimeout: id => timers.delete(id),
    document: { hidden, createElement() { return { style: {}, querySelectorAll: () => [], setAttribute() {}, remove() {} }; } } });
  vm.runInContext(source, context);
  return { chat: window.ChatStream, hide: () => { window.document.hidden = true; }, idle: () => !pending.size && !timers.size, now: () => now,
    tick() {
      now += step;
      if (frames) { const due = [...pending.values()]; pending.clear(); due.forEach(fn => fn()); }
      for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.fn(); }
    } };
}
function scroller(over = {}) {
  const listeners = {};
  return { children: [], clientHeight: 300, scrollHeight: 1000, _top: 700, listeners,
    get scrollTop() { return this._top; }, set scrollTop(top) { this._top = Math.max(0, Math.min(top, this.scrollHeight - this.clientHeight)); },
    addEventListener(type, fn) { listeners[type] = fn; }, end() { return this.scrollHeight - this.clientHeight; }, ...over };
}
function host() {
  const node = { children: [], classList: { add() {}, remove() {} }, append(child) { node.children.push(child); }, closest: () => null };
  return node;
}
const settle = (page, done, limit = 1000) => { for (let i = 0; i < limit && !done(); i++) page.tick(); };

test('the view glides to a new line in small steps and stops at the end', () => {
  const page = browser(), box = scroller(), follower = page.chat.followResponse(box);
  settle(page, page.idle);
  box.scrollHeight = 1120;
  follower.sync();
  const steps = [];
  for (let i = 0; i < 200 && !page.idle(); i++) { const before = box.scrollTop; page.tick(); steps.push(box.scrollTop - before); }
  assert.equal(box.scrollTop, box.end());
  assert.ok(steps.length > 10 && Math.max(...steps) < 40, `no jump: ${Math.max(...steps)}`);
  assert.ok(steps.every(move => move >= 0));
});

test('a reader who scrolls up during the glide keeps the place, and the control brings the view back', () => {
  const page = browser(), box = scroller(), follower = page.chat.followResponse(box);
  settle(page, page.idle);
  box.scrollHeight = 1300; follower.sync(); page.tick(); page.tick();
  box.scrollHeight = 1340;                      // the answer grows at the same moment
  box.scrollTop -= 150; box.listeners.scroll();
  const kept = box.scrollTop;
  assert.equal(follower.following, false);
  follower.sync(); for (let i = 0; i < 20; i++) page.tick();
  assert.equal(box.scrollTop, kept);
  follower.resume(); settle(page, page.idle);
  assert.equal(box.scrollTop, box.end());
});

test('a taller message area is not taken for the reader scrolling up', () => {
  const page = browser(), box = scroller(), follower = page.chat.followResponse(box);
  settle(page, page.idle);
  box.clientHeight = 380; box.scrollTop = box.scrollTop; box.listeners.scroll(); // the composer shrank back to one line
  assert.equal(follower.following, true);
  // Slow steps up count together.
  for (let i = 0; i < 8; i++) { box.scrollTop -= 1; box.listeners.scroll(); }
  assert.equal(follower.following, false);
});

test('opening a details block at the end leaves it under the pointer', () => {
  const page = browser(), box = scroller(), follower = page.chat.followResponse(box);
  const click = open => box.listeners.click({ target: { closest: () => ({ parentElement: { open } }) } });
  click(true); assert.equal(follower.following, true, 'closing one changes nothing');
  click(false); assert.equal(follower.following, false);
});

test('a finished answer is shown from where the reader was, and a hidden tab goes straight to the end', () => {
  const page = browser(), box = scroller(), follower = page.chat.followResponse(box);
  settle(page, page.idle);
  const top = box.scrollTop;
  box.scrollHeight = 600; box.scrollTop = box.scrollTop;  // the typed text left the page
  box.scrollHeight = 1200; follower.settle(top);
  assert.equal(box.scrollTop, top, 'the text does not move when it is replaced');
  settle(page, page.idle); assert.equal(box.scrollTop, box.end());

  const away = browser({ hidden: true }), far = scroller({ _top: 690 }), hidden = away.chat.followResponse(far);
  far.scrollHeight = 2000; hidden.sync();
  assert.equal(far.scrollTop, far.end());
});

test('typing goes on when screen frames stop', async () => {
  const page = browser({ frames: false }), target = host(), preview = page.chat.createPreview(target);
  preview.update({ type: 'answer_start', id: 'a', verified: false });
  preview.update({ type: 'answer_delta', id: 'a', seq: 1, delta: 'Một câu trả lời dài. '.repeat(30) });
  let done = false;
  const complete = preview.update({ type: 'answer_complete' }).then(() => { done = true; });
  settle(page, page.idle);
  await complete;
  assert.equal(done, true);
});

test('unfinished Markdown marks never show while an answer is typed', async () => {
  const page = browser(), target = host(), seen = new Set();
  const text = '## Kết quả\n\nCó **hai mươi thiết bị** ở [báo cáo tháng](https://example.com/b) và `ma_thiet_bi`.\n\n'
    + '| Tên | Số |\n| --- | --- |\n| Một | 1 |\n| Hai | 2 |\n\n1. Bước **đầu tiên**\n2. Bước sau';
  const preview = page.chat.createPreview(target, { renderMarkdown: value => { seen.add(value); return value; } });
  preview.update({ type: 'answer_start', id: 'a', verified: true, animate: true });
  preview.update({ type: 'answer_delta', id: 'a', seq: 1, delta: text });
  const complete = preview.update({ type: 'answer_complete' });
  settle(page, page.idle); await complete;
  const shown = [...seen];
  assert.equal(shown.at(-1), text, 'the whole answer at the end, exactly as written');
  assert.ok(shown.length > 10);
  for (const value of shown) {
    const line = value.split('\n').at(-1);
    assert.equal((line.match(/\*\*/g) || []).length % 2, 0, `bold is closed: ${line}`);
    assert.equal((line.match(/`/g) || []).length % 2, 0, `code is closed: ${line}`);
    assert.doesNotMatch(line, /\[[^\]]*$|\]\([^)]*$/, `link is whole: ${line}`);
    assert.doesNotMatch(line, /^\s*(?:#+|\d+\.|\|[^|]*)$/, `no mark on its own: ${line}`);
    if (line.startsWith('|')) assert.match(value, /\| --- \| --- \|/, 'a table appears with its divider');
  }
});

test('uneven chunks are typed as one flow, without racing ahead and stopping', () => {
  const page = browser(), target = host(), preview = page.chat.createPreview(target);
  preview.update({ type: 'answer_start', id: 'a', verified: false });
  let seq = 0, still = 0, longest = 0, shown = 0;
  for (let i = 0; i < 250; i++) {
    if (i % 12 === 0 && seq < 18) preview.update({ type: 'answer_delta', id: 'a', seq: ++seq, delta: 'thêm vài chữ nữa vào đây ' }); // 25 characters every 192 ms
    page.tick();
    const length = (target.children[0].textContent || '').length;
    if (i > 12 && seq < 18) { still = length === shown ? still + 1 : 0; longest = Math.max(longest, still); }
    shown = length;
  }
  assert.ok(longest <= 8, `never stands still for more than ${8 * 16} ms: ${longest} frames`);
  assert.equal(shown, 18 * 25);
});

test('a reply that came whole is typed out the same way', async () => {
  const page = browser(), target = host();
  const revealed = page.chat.reveal(target, 'Tệp có ba dòng, trong đó một dòng trống.');
  const lengths = new Set();
  for (let i = 0; i < 100 && !page.idle(); i++) { page.tick(); lengths.add((target.children[0].textContent || '').length); }
  const preview = await revealed;
  assert.ok(lengths.size > 3);
  assert.equal(target.children[0].textContent, 'Tệp có ba dòng, trong đó một dòng trống.');
  preview.dispose();
});

// A status line that records every text it was given.
function line(text = '') {
  const shown = [];
  return { shown, get textContent() { return text; }, set textContent(value) { text = value; shown.push(value); } };
}
const wait = (page, ms) => { for (const end = page.now() + ms; page.now() < end;) page.tick(); };
// The labels that were typed to their end, and a check that nothing was cut off on the way.
function typedLabels(shown) {
  const whole = [];
  shown.forEach((text, i) => {
    assert.ok(text, 'the line never empties');
    if (i + 1 === shown.length || !(shown[i + 1].startsWith(text) && shown[i + 1].length > text.length)) whole.push(text);
  });
  return whole;
}

test('the step line types each label to its end and skips to the latest of a burst', () => {
  const page = browser(), element = line(), titles = [], status = page.chat.createStatusLine(element, { onShow: label => titles.push(label) });
  status.show('Đang phân tích yêu cầu');
  assert.equal(element.textContent, 'Đa', 'the first step starts at once');
  for (const label of ['Đang tìm bảng', 'Đã tìm schema', 'Đang chọn kỹ năng', 'Đã chuẩn bị yêu cầu']) { wait(page, 32); status.show(label); }
  wait(page, 300);
  assert.equal(element.textContent, 'Đang phân tích yêu cầu', 'steps that come meanwhile do not cut it off');
  wait(page, 500);
  assert.equal(element.textContent, 'Đang phân tích yêu cầu', 'it stays long enough to read');
  wait(page, 700);
  assert.deepEqual(typedLabels(element.shown), ['Đang phân tích yêu cầu', 'Đã chuẩn bị yêu cầu']);
  wait(page, 700); status.show('Đang truy vấn dữ liệu');
  assert.equal(element.textContent, 'Đa', 'a later step starts at once');
  wait(page, 320);
  assert.deepEqual(typedLabels(element.shown), titles);
});

test('a long label is typed in the same short time', () => {
  const page = browser(), element = line(), status = page.chat.createStatusLine(element), label = 'Đang phân tích câu hỏi '.repeat(8).trim();
  status.show(label); wait(page, 340);
  assert.equal(element.textContent, label);
});

test('the step line holds the text it starts with, is not retyped for the same label, and stops when disposed', () => {
  const page = browser(), element = line('Đang kết nối trợ lý…'), status = page.chat.createStatusLine(element);
  status.show('Đang tìm bảng'); status.show('Đang kết nối trợ lý…');
  wait(page, 800);
  assert.deepEqual(element.shown, []);
  status.show('Đang tìm bảng'); wait(page, 32);
  status.dispose();
  assert.ok(page.idle());
  const kept = element.textContent;
  status.show('Đã xong'); wait(page, 800);
  assert.equal(element.textContent, kept);
});

test('a label being typed is finished when its step comes back in a tab that was just hidden', () => {
  const page = browser(), element = line(), status = page.chat.createStatusLine(element);
  status.show('Đang truy vấn dữ liệu'); status.show('Đang tìm bảng');
  page.hide(); status.show('Đang truy vấn dữ liệu');
  wait(page, 100);
  assert.equal(element.textContent, 'Đang truy vấn dữ liệu');
});

test('the step line neither waits nor types in a hidden tab, and does not type with reduced motion', () => {
  const page = browser({ hidden: true }), element = line('Đang kết nối trợ lý…'), status = page.chat.createStatusLine(element);
  status.show('Đang tìm bảng'); status.show('Đang truy vấn dữ liệu');
  assert.deepEqual(element.shown, ['Đang tìm bảng', 'Đang truy vấn dữ liệu']);
  const calm = line();
  browser({ reduced: true }).chat.createStatusLine(calm).show('Đang tìm bảng');
  assert.deepEqual(calm.shown, ['Đang tìm bảng']);
});

test('the widget passes its steps through the shared step line', () => {
  const widget = fs.readFileSync('src/frontend/embed-client/knowledgehub-chat.js', 'utf8');
  const setup = widget.match(/const stepLabel=[^\n]*\n\s*statusLine=[^\n]*/)[0], handler = widget.match(/readChatResponse\(response, (progress => \{[\s\S]*?\n {6}\}),/)[1];
  const page = browser(), element = line('Đang kết nối trợ lý…');
  const context = vm.createContext({ streamUI: page.chat, thinking: { querySelector: () => element }, requestVersion: 1, conversationVersion: 1 });
  vm.runInContext(`let statusLine;${setup};globalThis.onProgress=${handler};`, context);
  for (const label of ['Đang phân tích yêu cầu', 'Đang tìm bảng', 'Đã chuẩn bị yêu cầu']) { context.onProgress({ label }); wait(page, 32); }
  assert.deepEqual(element.shown, []);
  wait(page, 1000);
  assert.deepEqual(typedLabels(element.shown), ['Đã chuẩn bị yêu cầu']);
  assert.equal(element.title, 'Đã chuẩn bị yêu cầu');
  context.conversationVersion = 2; context.onProgress({ label: 'Bước của hội thoại cũ' }); wait(page, 800);
  assert.equal(element.textContent, 'Đã chuẩn bị yêu cầu', 'a conversation left behind changes nothing');
  assert.match(widget, /statusLine\?\.dispose\(\)/);
});

test('every chat loads the same version of the shared code and keeps no pace or scrolling of its own', () => {
  const read = file => fs.readFileSync(file, 'utf8');
  const widget = read('src/frontend/embed-client/knowledgehub-chat.js');
  const versions = [widget, read('src/frontend/admin-client/index.html'), read('src/frontend/chat-client/index.html')]
    .map(text => text.match(/chat-stream\.js\?v=([\w-]+)/)[1]);
  assert.equal(new Set(versions).size, 1, versions.join(', '));
  for (const file of ['src/frontend/shared/js/app.js', 'src/frontend/shared/js/modules/page_chat.js']) assert.doesNotMatch(read(file), /charactersPerSecond|finishDurationMs/);
  assert.match(widget, /api\.followResponse\(messages\)/);
  assert.doesNotMatch(widget, /messages\.scrollTo\(/);
});
