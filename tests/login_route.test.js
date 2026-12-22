'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

test('admin login lives at /admin/login, / opens the chat client and old URLs redirect without weakening authentication', async t => {
  process.env.BOOTSTRAP_ADMIN_PASSWORD = 'isolated-login-route-test';
  const auth = require('../src/backend/services/auth_service');
  let account = null;
  t.mock.method(auth, 'getAccountBySession', () => account);
  const router = require('../src/backend/routes/router');
  const server = http.createServer((req, res) => router.handleRequest(req, res));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const request = (url, options = {}) => fetch(base + url, { redirect: 'manual', ...options });

  const login = await request('/admin/login');
  assert.equal(login.status, 200);
  assert.match(login.headers.get('content-type'), /^text\/html/);
  assert.match(login.headers.get('cache-control'), /no-store/);
  const loginHtml = await login.text();
  assert.match(loginHtml, /id="login-form"/);
  const { version } = require('../package.json');
  assert.ok(loginHtml.includes('Phiên bản v' + version));
  assert.ok(!loginHtml.includes('{{APP_VERSION}}'));
  const head = await request('/admin/login', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  for (const alias of ['/login', '/login.html', '/login/', '/admin/login.html', '/admin/login/']) {
    const result = await request(alias + '?source=test');
    assert.equal(result.status, 308, alias);
    assert.equal(result.headers.get('location'), '/admin/login?source=test', alias);
  }
  assert.equal((await request('/')).headers.get('location'), '/chat');
  assert.equal((await request('/page-chat?x=1')).headers.get('location'), '/admin/page-chat?x=1');
  assert.equal((await request('/index.html')).headers.get('location'), '/admin');
  const privatePage = await request('/admin/page-chat');
  assert.equal(privatePage.status, 302);
  assert.equal(privatePage.headers.get('location'), '/admin/login');
  assert.equal((await request('/api/accounts')).status, 401);
  account = { id: 'login-route-user', role: 'user', permissions: [] };
  const signedIn = await request('/admin/login');
  assert.equal(signedIn.status, 302);
  assert.equal(signedIn.headers.get('location'), '/admin');
  assert.equal((await request('/api/accounts')).status, 403);
  // The admin page and the assets it loads come from admin-client/, then shared/, and /embed/* from embed-client/.
  account = { id: 'admin-user', role: 'admin' };
  const adminPage = await request('/admin/overview');
  assert.equal(adminPage.status, 200);
  assert.match(await adminPage.text(), /id="app-sidebar"/);
  for (const asset of ['/admin/js/core/main_tabs.js', '/admin/js/app.js', '/js/app.js', '/admin/embed/chat-stream.js', '/embed/knowledgehub-chat.js', '/favicon.svg', '/views/page_chat.html'])
    assert.equal((await request(asset)).status, 200, asset);
  // The widget's font: read by pages of other sites without a sign-in, and kept for good.
  account = null;
  const widget = fs.readFileSync(path.join(__dirname, '../src/frontend/embed-client/knowledgehub-chat.js'), 'utf8');
  const [, stem] = widget.match(/\/embed\/fonts\/([\w.-]+)\$\{part\}\.woff2/);
  for (const part of [...widget.matchAll(/\['([a-z-]+)', 'U\+/g)].map(match => match[1])) {
    const font = await request(`/embed/fonts/${stem}${part}.woff2`, { headers: { Origin: 'https://another.example' } });
    assert.deepEqual([font.status, font.headers.get('content-type'), font.headers.get('access-control-allow-origin'), font.headers.get('access-control-allow-credentials')], [200, 'font/woff2', '*', null], part);
    assert.match(font.headers.get('cache-control'), /immutable/);
    assert.equal(Buffer.from(await font.arrayBuffer()).subarray(0, 4).toString(), 'wOF2');
  }
  assert.equal((await request('/embed/fonts/..%2F..%2F..%2Fpackage.json')).status, 404);
  account = { id: 'admin-user', role: 'admin' };
  assert.equal((await request('/admin/../package.json')).status, 404);
  assert.equal((await request('/embed/..%2F..%2Fpackage.json')).status, 404);
});
