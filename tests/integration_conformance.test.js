'use strict';
// The packaged conformance kit (docs/integration/conformance/kh-conformance.mjs) passes against
// this server, and the OpenAPI document is served and lists the implemented paths.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFile } = require('node:child_process');

process.env.BOOTSTRAP_ADMIN_PASSWORD ||= 'integration-conformance-test-password';
process.env.INTEGRATION_DEV_MODE = 'false';

const clients = require('../src/backend/integrations/clients');
const ORIGIN = 'https://host.example';
const KIT = path.join(__dirname, '..', 'docs', 'integration', 'conformance', 'kh-conformance.mjs');
let base, server;

test.before(async () => {
  const router = require('../src/backend/routes/router');
  server = http.createServer((req, res) => router.handleRequest(req, res));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  process.env.INTEGRATION_ISSUER = base;
});
test.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });

function run(args) {
  return new Promise(resolve => execFile(process.execPath, [KIT, ...args], { timeout: 60000 }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr })));
}

for (const alg of ['RS256', 'ES256']) {
  test(`conformance kit passes (${alg})`, async () => {
    const pair = alg === 'RS256' ? crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }) : crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const clientId = `conf-${alg.toLowerCase()}`;
    if (clients.get(clientId)) clients.remove(clientId);
    clients.create({ client_id: clientId, client_name: 'Conformance', scope: 'chat chat:data actions feedback', kh_allowed_origins: [ORIGIN],
      jwks: { keys: [{ ...pair.publicKey.export({ format: 'jwk' }), kid: 'k1', alg }] } });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kh-conformance-'));
    const keyFile = path.join(dir, 'key.pem');
    fs.writeFileSync(keyFile, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }));
    try {
      const result = await run(['--server', base, '--client', clientId, '--key', keyFile, '--kid', 'k1', '--alg', alg, '--origin', ORIGIN]);
      assert.equal(result.code, 0, result.stdout + result.stderr);
      assert.doesNotMatch(result.stdout, /^LỖI/m);
      assert.match(result.stdout, /(\d+)\/\1 mục đạt/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
}

test('OpenAPI 3.1 is served with this server address and lists the implemented paths', async () => {
  const response = await fetch(`${base}/api/v1/integrations/openapi.json`);
  assert.equal(response.status, 200);
  const document = await response.json();
  assert.equal(document.openapi, '3.1.0');
  assert.deepEqual(document.servers, [{ url: base }]);
  const routes = ['/.well-known/oauth-authorization-server/integrations', '/integrations/oauth/jwks.json', '/integrations/oauth/token',
    '/api/v1/integrations/chat', '/api/v1/integrations/feedback', '/api/v1/integrations/events', '/api/v1/integrations/export', '/api/v1/integrations/openapi.json'];
  assert.deepEqual(Object.keys(document.paths).sort(), routes.sort());
  // Every $ref resolves.
  const refs = JSON.stringify(document).match(/"\$ref":"#\/components\/[^"]+"/g) || [];
  for (const ref of refs) {
    const target = ref.slice(8, -1).split('/').slice(1).reduce((node, part) => node?.[part], document);
    assert.ok(target, `${ref} resolves`);
  }
  assert.equal((await fetch(`${base}/api/v1/integrations/openapi.json`, { method: 'POST' })).status, 405);
});
