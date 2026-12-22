'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const web = require('../src/backend/services/web_search_service');

const KEYS = ['WEB_SEARCH_PROVIDER', 'WEB_SEARCH_API_KEY', 'WEB_SEARCH_ENDPOINT', 'WEB_SEARCH_MAX_RESULTS'];
async function withSearch(env, reply, run) {
  const saved = { fetch: global.fetch, env: Object.fromEntries(KEYS.map(key => [key, process.env[key]])) };
  KEYS.forEach(key => { if (env[key] === undefined) delete process.env[key]; else process.env[key] = env[key]; });
  const calls = [];
  global.fetch = async (url, init) => { calls.push({ url, init }); return reply(url, init); };
  try { return await run(calls); } finally {
    global.fetch = saved.fetch;
    KEYS.forEach(key => { if (saved.env[key] === undefined) delete process.env[key]; else process.env[key] = saved.env[key]; });
  }
}
const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });

test('the search service is chosen by WEB_SEARCH_PROVIDER; the old DuckDuckGo address is not sent to an API', () => {
  assert.equal(web.searchSettings({}).provider, 'duckduckgo');
  const brave = web.searchSettings({ WEB_SEARCH_PROVIDER: 'brave', WEB_SEARCH_API_KEY: 'k', WEB_SEARCH_ENDPOINT: 'https://html.duckduckgo.com/html/' });
  assert.equal(brave.endpoint, 'https://api.search.brave.com/res/v1/web/search');
  assert.throws(() => web.searchSettings({ WEB_SEARCH_PROVIDER: 'tavily' }), error => error.code === 'WEB_SEARCH_NOT_CONFIGURED');
  assert.throws(() => web.searchSettings({ WEB_SEARCH_PROVIDER: 'searxng' }), /WEB_SEARCH_ENDPOINT/);
  assert.throws(() => web.searchSettings({ WEB_SEARCH_PROVIDER: 'bing' }), /không hợp lệ/);
});

test('Brave Search: key in a header, never in the address; results in the common shape', async () => {
  await withSearch({ WEB_SEARCH_PROVIDER: 'brave', WEB_SEARCH_API_KEY: 'secret-key', WEB_SEARCH_MAX_RESULTS: '3' },
    () => json({ web: { results: [{ title: 'Giá vàng <strong>hôm nay</strong>', url: 'https://a.vn/gia-vang', description: 'SJC 1 lượng' }, { title: 'x', url: 'ftp://no' }] } }),
    async calls => {
      const results = await web.search('giá vàng');
      assert.deepEqual(results, [{ title: 'Giá vàng hôm nay', url: 'https://a.vn/gia-vang', snippet: 'SJC 1 lượng' }]);
      assert.match(calls[0].url, /^https:\/\/api\.search\.brave\.com\/res\/v1\/web\/search\?q=gi%C3%A1\+v%C3%A0ng&count=3$/);
      assert.equal(calls[0].init.headers['X-Subscription-Token'], 'secret-key');
      assert.doesNotMatch(calls[0].url, /secret-key/);
    });
});

test('Tavily: a POST with the key as a bearer token', async () => {
  await withSearch({ WEB_SEARCH_PROVIDER: 'tavily', WEB_SEARCH_API_KEY: 'tvly-key' },
    () => json({ results: [{ title: 'Thời tiết Hà Nội', url: 'https://b.vn/thoi-tiet', content: '25°C' }] }),
    async calls => {
      assert.deepEqual(await web.search('thời tiết'), [{ title: 'Thời tiết Hà Nội', url: 'https://b.vn/thoi-tiet', snippet: '25°C' }]);
      assert.equal(calls[0].init.method, 'POST');
      assert.equal(calls[0].init.headers.Authorization, 'Bearer tvly-key');
      assert.deepEqual(JSON.parse(calls[0].init.body), { query: 'thời tiết', max_results: 5, search_depth: 'basic' });
    });
});

test('SearXNG: the instance search address with JSON output', async () => {
  await withSearch({ WEB_SEARCH_PROVIDER: 'searxng', WEB_SEARCH_ENDPOINT: 'http://searx.local:8080' },
    () => json({ results: [{ title: 'App', url: 'https://c.vn/app', content: 'Tải app' }] }),
    async calls => {
      assert.equal((await web.search('tải app')).length, 1);
      assert.equal(calls[0].url, 'http://searx.local:8080/search?q=t%E1%BA%A3i+app&format=json');
    });
});

test('a refused key or used-up quota says so in words', async () => {
  for (const [status, words] of [[401, /khóa API không hợp lệ/], [429, /hết hạn mức/]]) {
    await withSearch({ WEB_SEARCH_PROVIDER: 'brave', WEB_SEARCH_API_KEY: 'k' }, () => json({}, status),
      () => assert.rejects(web.search('x'), error => error.code === 'WEB_SEARCH_HTTP' && words.test(error.message)));
  }
});
