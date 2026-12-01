'use strict';

// SDK option sessionKey: an opaque id of the host sign-in, handed to the widget so a conversation stored by
// another sign-in (signed out and in again, or the host session expired) is not restored.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('src/frontend/integration-sdk/v1/knowledgehub.js', 'utf8');
function loadSdk() {
  const appended = [];
  const element = () => ({ dataset: {}, set src(value) { this._src = value; }, get src() { return this._src; } });
  const document = { currentScript: { src: 'https://ai.test/sdk/v1/knowledgehub.js' }, createElement: element,
    body: { appendChild: node => appended.push(node) }, head: { appendChild: node => appended.push(node) }, getElementById: () => null };
  const window = {};
  vm.runInContext(source, vm.createContext({ window, document, location: { href: 'https://host.test/' }, URL }));
  return { window, appended };
}

test('the host sign-in id reaches the widget; a missing or oversized one is left out', () => {
  const sdk = loadSdk();
  sdk.window.KnowledgeHub.init({ clientId: 'host', getAssertion: async () => 'jwt', sessionKey: 'abc123' });
  assert.equal(sdk.window.KnowledgeHubIntegration.sessionKey, 'abc123');
  assert.ok(Object.isFrozen(sdk.window.KnowledgeHubIntegration));
  assert.match(sdk.appended[0].src, /\/embed\/knowledgehub-chat\.js\?v=/);
  for (const sessionKey of [undefined, 42, 'x'.repeat(201)]) {
    const other = loadSdk();
    other.window.KnowledgeHub.init({ clientId: 'host', getAssertion: async () => 'jwt', sessionKey });
    assert.equal(other.window.KnowledgeHubIntegration.sessionKey, '');
  }
});

test('the widget drops a stored conversation of another sign-in and stamps new ones with this sign-in', () => {
  const widget = fs.readFileSync('src/frontend/embed-client/knowledgehub-chat.js', 'utf8');
  assert.match(widget, /integration\.sessionKey && value\.hostSession !== integration\.sessionKey\) \{ sessionStorage\.removeItem\(integrationStoreKey\(\)\); return null; \}/);
  assert.match(widget, /hostSession: integration\.sessionKey \|\| null/);
});
