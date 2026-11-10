'use strict';
// Block Markdown in the chat page: headings, numbered and nested lists, quotes and rules.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const page = fs.readFileSync('src/frontend/shared/js/modules/page_chat.js', 'utf8');
const context = vm.createContext({ URL });
vm.runInContext(page.slice(page.indexOf('function escapeChatMarkdown'), page.indexOf('// Render Chart.js')), context);
const render = text => context.parseMarkdown(text);

test('a report with "###" sections renders headings, not the hash marks', () => {
  const html = render('Dưới đây là báo cáo:\n\n### 1. Tổng quan kết quả đối chiếu dữ liệu:\n- **Tổng số dòng**: 4.298 dòng.\n  - 85 dòng khớp\n\n### 2. Tệp kết quả:\nXong.');
  assert.ok(!html.includes('###'), html);
  assert.match(html, /<div class="chat-markdown-heading chat-markdown-h3" role="heading" aria-level="5">1\. Tổng quan kết quả đối chiếu dữ liệu:<\/div>/);
  assert.equal((html.match(/chat-markdown-heading/g) || []).length, 2);
  assert.match(html, /<ul class="chat-markdown-list"><li><strong>Tổng số dòng<\/strong>: 4\.298 dòng\.<\/li><li class="chat-markdown-subitem">85 dòng khớp<\/li><\/ul>/);
  assert.ok(!/<\/div><br>/.test(html) && !/<br><div class="chat-markdown-heading/.test(html), 'no stray line breaks around a heading');
});

test('numbered lists keep their numbering and their nested bullets', () => {
  const html = render('Các bước:\n1. Mở tệp\n2. Chọn sheet\n   - sheet gthd\n3. Lưu');
  assert.match(html, /<ol class="chat-markdown-list chat-markdown-ordered"><li>Mở tệp<\/li><li>Chọn sheet<\/li><li class="chat-markdown-subitem">sheet gthd<\/li><li>Lưu<\/li><\/ol>/);
  assert.match(render('3. Ba\n4. Bốn'), /<ol class="chat-markdown-list chat-markdown-ordered" start="3">/);
});

test('quotes and rules render; text that only looks like markup is left alone', () => {
  assert.match(render('> Lưu ý quan trọng\n> dòng hai\n\nNội dung'), /<blockquote class="chat-markdown-quote">Lưu ý quan trọng<br>dòng hai<\/blockquote>/);
  assert.match(render('Trên\n\n---\n\nDưới'), /<hr class="chat-markdown-rule">/);
  assert.equal(render('Mã #123 và C# đều giữ nguyên'), 'Mã #123 và C# đều giữ nguyên');
  assert.equal(render('Năm 2024 doanh thu tăng'), 'Năm 2024 doanh thu tăng');
  assert.ok(!render('### <script>alert(1)</script>').includes('<script>'));
});

test('tables and code blocks next to headings are unchanged', () => {
  const html = render('## Kết quả\n| A | B |\n| --- | --- |\n| 1 | 2 |\n```sql\n# không phải tiêu đề\n```');
  assert.match(html, /chat-markdown-h2/);
  assert.match(html, /<table class="chat-markdown-table"/);
  assert.match(html, /# không phải tiêu đề/);
  assert.equal((html.match(/chat-markdown-heading/g) || []).length, 1);
});

// The floating chat renders through the same parseMarkdown; the embed widget has its own renderer.
const app = fs.readFileSync('src/frontend/shared/js/app.js', 'utf8');
vm.runInContext(app.slice(app.indexOf('function renderCopilotText'), app.indexOf('function renderCopilotDownloadAction')), context);
const embedSource = fs.readFileSync('src/frontend/embed-client/knowledgehub-chat.js', 'utf8');
const standalone = vm.createContext({ URL, apiBase: 'http://localhost' });
vm.runInContext(embedSource.slice(embedSource.indexOf('  const escapeHtml'), embedSource.indexOf('  const chartColors')) + '\nthis.render = renderRichText;', standalone);
const REPORT = 'Báo cáo:\n\n### 1. Tổng quan\n- **Tổng**: 4.298 dòng\n  - 85 dòng khớp\n\n### 2. Các bước\n1. Mở tệp\n2. Lưu\n\n> Lưu ý\n\n---\nHết.';

test('the floating chat shows headings and lists like the chat page', () => {
  const html = context.renderCopilotText(REPORT);
  assert.ok(!html.includes('###'));
  assert.equal((html.match(/chat-markdown-heading/g) || []).length, 2);
  assert.match(html, /<ol class="chat-markdown-list chat-markdown-ordered"><li>Mở tệp<\/li><li>Lưu<\/li><\/ol>/);
});

test('the embed widget shows headings, lists, quotes and rules', () => {
  const html = standalone.render(REPORT);
  assert.ok(!html.includes('###'), html);
  assert.match(html, /<div class="kh-embed-heading kh-embed-h3" role="heading" aria-level="5">1\. Tổng quan<\/div><ul class="kh-embed-list"><li><strong>Tổng<\/strong>: 4\.298 dòng<\/li><li class="kh-embed-subitem">85 dòng khớp<\/li><\/ul>/);
  assert.match(html, /<ol class="kh-embed-list"><li>Mở tệp<\/li><li>Lưu<\/li><\/ol>/);
  assert.match(html, /<blockquote class="kh-embed-quote">Lưu ý<\/blockquote>/);
  assert.match(html, /<hr class="kh-embed-rule">Hết\./);
  assert.ok(!standalone.render('### <script>x</script>').includes('<script>'));
  assert.equal(standalone.render('Mã #123 giữ nguyên'), 'Mã #123 giữ nguyên');
});

test('in the embed widget an export link in a list is still a file card, and tables still render', () => {
  const html = standalone.render('Các tệp:\n- [Nam](/api/exports/nam.xlsx) — 7 bản ghi\n- [Nữ](/api/exports/nu.xlsx) — 2 bản ghi');
  assert.equal((html.match(/class="kh-embed-file"/g) || []).length, 2);
  assert.ok(!html.includes('kh-embed-list'));
  assert.match(standalone.render('## Kết quả\n| A | B |\n| --- | --- |\n| 1 | 2 |'), /kh-embed-h2[\s\S]*kh-embed-markdown-table/);
});

test('a long answer keeps appearing steadily when each paint is slow, instead of jumping at the end', async () => {
  // A fake clock: every paint of a long answer costs 150 ms, far more than the 24 ms tick.
  let clock = 1000;
  const timers = new Map(); let next = 0;
  const host = { children: [], classList: { add() {}, remove() {} }, append(node) { this.children.push(node); }, closest: () => null };
  const sandbox = vm.createContext({ window: {}, URL, Date: { now: () => clock },
    setTimeout: fn => { timers.set(++next, fn); return next; }, clearTimeout: id => timers.delete(id),
    document: { hidden: false, createElement() { return { style: {}, querySelectorAll() { return []; }, setAttribute() {}, remove() { host.children = []; } }; } } });
  vm.runInContext(fs.readFileSync('src/frontend/embed-client/chat-stream.js', 'utf8'), sandbox);
  const preview = sandbox.window.ChatStream.createPreview(host, { charactersPerSecond: 400, finishDurationMs: 4000 });
  const paint = () => { clock += 150; const jobs = [...timers.values()]; timers.clear(); jobs.forEach(fn => fn()); };
  const shown = () => host.children[0].textContent.length;
  const text = 'x'.repeat(6000);
  preview.update({ type: 'answer_start', id: 'a', verified: false });
  preview.update({ type: 'answer_delta', id: 'a', seq: 1, delta: text });
  for (let i = 0; i < 10; i++) paint();                      // 1.5 s of typing at 400 characters a second
  assert.ok(shown() >= 550 && shown() <= 650, `typing speed follows the clock: ${shown()}`);
  const before = shown();
  const complete = preview.update({ type: 'answer_complete' });
  const steps = [];
  for (let i = 0; i < 40 && timers.size; i++) { paint(); steps.push(shown()); }
  await complete;
  assert.equal(shown(), 6000);
  const largest = Math.max(...steps.map((value, index) => value - (index ? steps[index - 1] : before)));
  assert.ok(largest <= (6000 - before) / 8, `no single paint shows a large block: ${largest}`);
  assert.ok(steps[Math.floor(steps.length / 2)] >= before + (6000 - before) * 0.35, 'about half is visible half way through');
});
