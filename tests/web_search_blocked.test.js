'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const web = require('../src/backend/services/web_search_service');

// DuckDuckGo answers automated queries it distrusts with a check page (HTTP 202, no results). The search
// says so instead of "nothing found", so the chat and the flow diagram show the real cause.
test('a search check page is told apart from an empty result', async () => {
  const saved = { fetch: global.fetch, endpoint: process.env.WEB_SEARCH_ENDPOINT };
  process.env.WEB_SEARCH_ENDPOINT = 'https://html.duckduckgo.com/html/';
  try {
    global.fetch = async () => ({ ok: true, status: 202, text: async () => '<html><div class="anomaly-modal__title">Unfortunately, bots use DuckDuckGo too.</div></html>' });
    await assert.rejects(web.search('giá vàng'), error => error.code === 'WEB_SEARCH_BLOCKED' && /chặn truy vấn tự động/.test(error.message));
    global.fetch = async () => ({ ok: true, status: 200, text: async () => '<html><div class="no-results">No results.</div></html>' });
    assert.deepEqual(await web.search('một câu không có kết quả'), []);
  } finally {
    global.fetch = saved.fetch;
    if (saved.endpoint === undefined) delete process.env.WEB_SEARCH_ENDPOINT; else process.env.WEB_SEARCH_ENDPOINT = saved.endpoint;
  }
  assert.equal(web.isBlockedPage(200, '<div class="result results_links">'), false);
});
