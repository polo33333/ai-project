'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const pageChat = () => fs.readFileSync('src/frontend/shared/js/modules/page_chat.js', 'utf8');
function chatFunctions() {
  const source = pageChat();
  const context = vm.createContext({ URL });
  vm.runInContext(source.slice(source.indexOf('function escapeChatMarkdown'), source.indexOf('\nfunction splitMarkdownTableRow')), context);
  vm.runInContext(source.slice(source.indexOf('function renderPageChatDownloadAction'), source.indexOf('\nfunction typeThinkingText')), context);
  return context;
}
const URL_SAMPLE = '/api/chat/attachments/file?batchId=11111111-1111-1111-1111-111111111111&fileId=22222222-2222-2222-2222-222222222222';

test('a result file link in the answer becomes a download link with its name, and then a card', () => {
  const context = chatFunctions();
  context.reply = `Tệp kết quả: [Đã đối chiếu.xlsx](${URL_SAMPLE}) (4.306 dòng)`;
  const html = vm.runInContext('parseMarkdownInline(reply)', context);
  assert.match(html, /class="chat-download-link"/);
  assert.match(html, /Đã đối chiếu\.xlsx/);
  assert.ok(html.includes('batchId=11111111-1111-1111-1111-111111111111&amp;fileId=22222222'), html);
  context.url = URL_SAMPLE;
  const card = vm.runInContext("renderPageChatDownloadAction(url, '', { label: 'Đã đối chiếu.xlsx', summary: '4.306 dòng' })", context);
  assert.match(card, /page-chat-download-card/);
  assert.match(card, /Đã đối chiếu\.xlsx/);
  assert.match(card, /Bảng tính · XLSX/);
  assert.match(card, /page-chat-download-meta" title="4\.306 dòng"/);
  assert.match(card, />Tải xuống<\/a>/);
});

test('only this application\'s own result address is accepted as a file card', () => {
  const context = chatFunctions();
  for (const bad of ['https://evil.test/api/chat/attachments/file?x=1', '/api/chat/attachments/file', 'javascript:alert(1)', '/api/chat/attachments/file?a="><script>']) {
    context.url = bad;
    assert.equal(vm.runInContext('renderPageChatDownloadAction(url, "", {})', context), '', bad);
  }
});

test('the name in a result link cannot inject markup', () => {
  const context = chatFunctions();
  context.reply = `[<img src=x onerror=alert(1)>.xlsx](${URL_SAMPLE})`;
  assert.doesNotMatch(vm.runInContext('parseMarkdownInline(reply)', context), /<img/);
});

function attachmentsHelper(fetchImplementation, extra = {}) {
  const source = fs.readFileSync('src/frontend/embed-client/chat-attachments.js', 'utf8');
  const sandbox = { window: { ...extra }, FileReader: class {}, fetch: fetchImplementation };
  vm.runInNewContext(source, sandbox);
  return sandbox.window.ChatAttachments;
}

test('the upload client asks for a stream only when a page wants progress and can read it', async () => {
  const requests = [];
  const reply = { ok: true, json: async () => ({ reply: 'ok' }) };
  const stream = [];
  const helper = attachmentsHelper(async (url, options) => { requests.push(options); return reply; },
    { ChatStream: { read: async (response, handlers) => { stream.push(handlers); return { reply: 'streamed' }; } } });
  const stored = [{ batchId: 'b', id: 'f' }];
  assert.equal((await helper.submit(stored, { sessionId: 's' })).reply, 'ok');
  assert.equal(requests[0].headers.Accept, undefined);
  const onProgress = () => {};
  assert.equal((await helper.submit(stored, { sessionId: 's' }, undefined, undefined, { onProgress })).reply, 'streamed');
  assert.equal(requests[1].headers.Accept, 'text/event-stream');
  assert.equal(stream[0].onProgress, onProgress);
});

test('a page without the stream reader falls back to one JSON reply', async () => {
  const requests = [];
  const helper = attachmentsHelper(async (url, options) => { requests.push(options); return { ok: true, json: async () => ({ reply: 'ok' }) }; });
  const result = await helper.submit([{ batchId: 'b', id: 'f' }], {}, undefined, undefined, { onProgress() {} });
  assert.equal(result.reply, 'ok');
  assert.equal(requests[0].headers.Accept, undefined);
});

test('the chat page passes its progress handler for attachments and shares it with normal chat', () => {
  const source = pageChat();
  // The same preview shows the answer as it is written, for attachments as for normal chat.
  assert.match(source, /requestController\.signal,undefined,\{onProgress:onProgressEvent,onAnswer:event=>answerPreview\?\.update\(event\)\}\)/);
  assert.match(source, /fetchStreamingChat\(requestPayload, onProgressEvent, requestController\.signal/);
});

test('the upload route streams progress when asked, reports errors in the stream, and keeps JSON otherwise', async t => {
  const http = require('node:http');
  process.env.BOOTSTRAP_ADMIN_PASSWORD = 'sheet-ui-test-password';
  const auth = require('../src/backend/services/auth_service');
  const service = require('../src/backend/services/chat_attachment_service');
  const logger = require('../src/backend/services/logger_service');
  const old = { accounts: auth.accounts, sessions: auth.sessions };
  t.after(() => { auth.accounts = old.accounts; auth.sessions = old.sessions; });
  auth.accounts = [{ id: 'owner', username: 'owner', displayName: 'Owner', role: 'admin', isActive: true, passwordHash: auth.hashPassword('owner-password') }];
  t.mock.method(auth, 'persistSessions', () => {});
  t.mock.method(logger, 'addChatAudit', () => ({ id: 'audit-1' }));
  let failing = false;
  t.mock.method(service, 'submit', async (owner, body, options) => {
    assert.equal(owner, 'owner');
    options.onProgress?.({ type: 'tool_start', toolName: 'run_query', label: 'Đang tính', status: 'running', secret: 'không được lộ' });
    if (failing) throw Object.assign(new Error('Tệp quá lớn.'), { statusCode: 413 });
    return { status: 'success', reply: 'Xong', replyText: 'Xong', completionStatus: 'SUCCESS', attachments: [], streamed: Boolean(options.onProgress) };
  });
  const router = require('../src/backend/routes/router');
  const server = http.createServer((req, res) => router.handleRequest(req, res));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const { token } = auth.login('owner', 'owner-password');
  const post = accept => fetch(`http://127.0.0.1:${server.address().port}/api/chat/attachments`, { method: 'POST', body: JSON.stringify({ question: 'x' }),
    headers: { 'Content-Type': 'application/json', Cookie: `kh_session=${token}`, ...(accept ? { Accept: accept } : {}) } });

  const plain = await post();
  assert.match(plain.headers.get('content-type'), /application\/json/);
  const json = await plain.json();
  assert.equal(json.reply, 'Xong');
  assert.equal(json.streamed, false);
  assert.equal(json.auditId, 'audit-1');

  const stream = await post('text/event-stream');
  assert.match(stream.headers.get('content-type'), /text\/event-stream/);
  const text = await stream.text();
  assert.match(text, /event: progress\ndata: .*"toolName":"run_query"/);
  assert.ok(!text.includes('không được lộ'), 'only cleaned progress fields go out');
  const final = JSON.parse(text.match(/event: final\ndata: (.*)\n\n/)[1]);
  assert.equal(final.reply, 'Xong');
  assert.equal(final.streamed, true);
  assert.equal(final.auditId, 'audit-1');

  failing = true;
  const failed = await post('text/event-stream');
  assert.equal(failed.status, 200);
  assert.match(await failed.text(), /event: error\ndata: .*Tệp quá lớn\./);
  const refused = await post();
  assert.equal(refused.status, 413);
});

test('the upload route loads every store the spreadsheet tools read', () => {
  const { requestStores } = require('../src/backend/storage/request_stores');
  for (const url of ['/api/chat/attachments', '/chat/api/chat/attachments']) {
    const files = requestStores({ method: 'POST', url });
    assert.ok(files.includes('tool_settings.json'), `${url}: the tool list reads the admin's switches`);
    assert.ok(files.includes('ai_providers.json'), url);
  }
  assert.ok(requestStores({ method: 'POST', url: '/api/embed/chat' }).includes('tool_settings.json'));
});

// Every page that shows the chat loads the same version of the shared scripts, so a version bump made for
// one page (to beat the browser cache) cannot leave another page on the old file. The test does not pin a
// version: a bump only has to reach every page.
test('every page loads the updated scripts', () => {
  const versionOf = (text, script) => text.match(new RegExp(`${script.replace(/[./]/g, '\\$&')}\\?v=([\\w-]+)`))?.[1];
  const pages = ['src/frontend/admin-client/index.html', 'src/frontend/chat-client/index.html'].map(page => fs.readFileSync(page, 'utf8'));
  for (const script of ['embed/chat-attachments.js', 'js/modules/page_chat.js']) {
    const versions = pages.map(html => versionOf(html, script));
    assert.ok(versions[0], `${script} is loaded with a version`);
    assert.deepEqual(versions, [versions[0], versions[0]], `${script} has the same version on every page`);
  }
  const embed = fs.readFileSync('src/frontend/embed-client/knowledgehub-chat.js', 'utf8');
  assert.equal(versionOf(embed, 'chat-attachments.js'), versionOf(pages[0], 'embed/chat-attachments.js'), 'the widget loads the same attachments script');
});
