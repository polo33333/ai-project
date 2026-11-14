'use strict';

// Reading the pages behind web search results: public hosts only, text only, bounded size.
const test = require('node:test');
const assert = require('node:assert/strict');
const web = require('../src/backend/services/web_search_service');
const pipeline = require('../src/backend/agent/pipeline/contract_pipeline');

const lookupOf = table => async host => { if (!table[host]) throw new Error('ENOTFOUND'); return table[host].map(address => ({ address })); };
const lookup = lookupOf({ 'news.example': ['93.184.216.34'], 'intranet.example': ['10.0.0.5'], 'mixed.example': ['93.184.216.34', '127.0.0.1'], 'v6.example': ['2606:2800:220:1::1'] });

for (const address of ['http://localhost/x', 'http://127.0.0.1/', 'http://10.1.2.3/', 'http://192.168.1.1/', 'http://172.20.0.1/', 'http://169.254.169.254/latest/meta-data',
  'http://[::1]/', 'http://[fd00::1]/', 'http://[::ffff:10.0.0.1]/', 'http://100.64.0.1/', 'http://0.0.0.0/', 'ftp://news.example/', 'file:///etc/passwd',
  'http://user:pass@news.example/', 'http://news.example:8080/', 'http://intranet.example/', 'http://mixed.example/', 'http://printer.local/', 'http://unknown.example/', 'not a url'])
  test(`a page address that is not a public web page is refused: ${address}`, async () => {
    assert.equal(await web.publicUrl(address, lookup), null);
  });

for (const address of ['https://news.example/a?b=1', 'http://news.example/', 'https://v6.example/', 'https://93.184.216.34/'])
  test(`a public page address is accepted: ${address}`, async () => {
    assert.equal((await web.publicUrl(address, lookup)).href, new URL(address).href);
  });

const page = (body, { status = 200, type = 'text/html; charset=utf-8', location = null } = {}) => ({ status, ok: status >= 200 && status < 300,
  headers: { get: name => name.toLowerCase() === 'content-type' ? type : name.toLowerCase() === 'location' ? location : null }, text: async () => body });

test('page text drops scripts, styles, navigation and markup', () => {
  const text = web.pageText('<html><head><style>p{}</style><script>steal()</script></head><body><nav>Menu</nav><h1>Giá điện 2026</h1><p>Tăng&nbsp;4,8% từ <b>tháng 5</b>.</p><!-- hidden --><footer>© EVN</footer></body></html>');
  assert.equal(text, 'Giá điện 2026\nTăng 4,8% từ tháng 5.');
  assert.equal(web.pageText('<p>' + 'a'.repeat(5000) + '</p>', 100).length, 101);
});

test('a redirect to an internal address is not followed', async () => {
  const requested = [];
  const fetchImpl = async url => { requested.push(url); return url.includes('/go') ? page('', { status: 302, location: 'http://169.254.169.254/latest/meta-data' }) : page('<p>secret</p>'); };
  assert.equal(await web.readPage('https://news.example/go', { fetchImpl, lookup }), '');
  assert.deepEqual(requested, ['https://news.example/go']);
});

test('a public redirect is followed and only text pages are read', async () => {
  const fetchImpl = async url => url.endsWith('/old') ? page('', { status: 301, location: '/new' }) : url.endsWith('/new') ? page('<p>Nội dung mới</p>') : page('%PDF', { type: 'application/pdf' });
  assert.equal(await web.readPage('https://news.example/old', { fetchImpl, lookup }), 'Nội dung mới');
  assert.equal(await web.readPage('https://news.example/file.pdf', { fetchImpl, lookup }), '');
});

test('the first results gain page content; a page that fails keeps its snippet', async t => {
  const results = [{ title: 'A', url: 'https://news.example/a', snippet: 'sa' }, { title: 'B', url: 'http://intranet.example/b', snippet: 'sb' }, { title: 'C', url: 'https://news.example/c', snippet: 'sc' }];
  const fetchImpl = async url => page(`<p>Trang ${new URL(url).pathname}</p>`);
  const read = await web.readPages(results, { fetchImpl, lookup });
  assert.deepEqual(read.map(item => item.content || null), ['Trang /a', null, null], 'two pages by default; the internal one is skipped');
  assert.equal(read[1].snippet, 'sb');
  process.env.WEB_SEARCH_READ_PAGES = '0';
  t.after(() => { delete process.env.WEB_SEARCH_READ_PAGES; });
  assert.deepEqual(await web.readPages(results, { fetchImpl, lookup }), results);
});

test('a clarifying question offers its readings as complete questions', () => {
  assert.deepEqual(pipeline.clarifyChoices(['Tổng tiền hóa đơn tháng 10?', 'Tổng tiền đã thu tháng 10?', 'Tổng tiền hóa đơn tháng 10?', 'x', 'y']).map(item => item.prompt),
    ['Tổng tiền hóa đơn tháng 10?', 'Tổng tiền đã thu tháng 10?', 'x']);
  const values = pipeline.clarifyChoices([{ label: 'Công ty An Phát', value: 'Công ty An Phát', replaces: 'an phat' }, { label: 'An Phát 2', value: 'An Phát 2', replaces: 'an phat' }], 'Hóa đơn của An Phat tháng 1');
  assert.deepEqual(values.map(item => [item.speaker, item.label, item.prompt]), [['user', 'Công ty An Phát', 'Hóa đơn của Công ty An Phát tháng 1'], ['user', 'An Phát 2', 'Hóa đơn của An Phát 2 tháng 1']]);
  assert.equal(pipeline.clarifyChoices([{ label: 'A', value: 'A', replaces: 'không có' }], 'Hóa đơn tháng 1')[0].prompt, 'Hóa đơn tháng 1 (A)');
  assert.deepEqual(pipeline.clarifyChoices(undefined), []);
});
