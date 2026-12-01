'use strict';
// Conformance tests of the integration authorization server:
// RFC 8414 metadata, RFC 7523 assertion grant, RFC 6749 errors, RFC 9068 tokens.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');

process.env.BOOTSTRAP_ADMIN_PASSWORD ||= 'integration-oauth-test-password';
process.env.INTEGRATION_ISSUER = 'https://ai.test';
process.env.INTEGRATION_DEV_MODE = 'false';

const clients = require('../src/backend/integrations/clients');
const tokens = require('../src/backend/integrations/tokens');
const assertion = require('../src/backend/integrations/assertion');
const routes = require('../src/backend/integrations/routes');
const jwks = require('../src/backend/integrations/jwks');
const jwtLib = require('../src/backend/integrations/jwt');

const JWT_BEARER = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
const TOKEN_ENDPOINT = 'https://ai.test/integrations/oauth/token';
const ORIGIN = 'https://host.example';
const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const jwkOf = (publicKey, kid, alg) => ({ ...publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg });
const now = () => Math.floor(Date.now() / 1000);

function metadata(overrides = {}) {
  return {
    client_id: 'host', client_name: 'Host system', scope: 'chat chat:data actions',
    jwks: { keys: [jwkOf(rsa.publicKey, 'rsa-1', 'RS256'), jwkOf(ec.publicKey, 'ec-1', 'ES256')] },
    kh_allowed_origins: [ORIGIN], ...overrides
  };
}

function sign(claims = {}, { header = {}, key = rsa.privateKey, alg = 'RS256', kid = 'rsa-1' } = {}) {
  const t = now();
  return jwtLib.sign({ alg, typ: 'JWT', kid, ...header },
    { iss: 'host', sub: 'user-7', aud: TOKEN_ENDPOINT, iat: t, exp: t + 120, jti: crypto.randomBytes(16).toString('hex'), kh_data_scope: {}, name: 'Nguyễn Văn A', entitlements: ['Map.View'], ...claims }, key);
}

function unsigned(header, claims) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode(header)}.${encode(claims)}.`;
}

let base, server;
test.before(async () => {
  const router = require('../src/backend/routes/router');
  server = http.createServer((req, res) => router.handleRequest(req, res));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });

test.beforeEach(() => {
  for (const client of [...clients.list()]) clients.remove(client.client_id);
  clients.create(metadata());
  routes.resetForTests();
  assertion.resetForTests();
  delete process.env.INTEGRATION_AUTH_FAIL_LIMIT;
  process.env.INTEGRATION_DEV_MODE = 'false';
});

function form(fields) {
  return new URLSearchParams(fields).toString();
}

async function requestToken(fields, headers = {}) {
  const response = await fetch(`${base}/integrations/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers }, body: typeof fields === 'string' ? fields : form(fields) });
  return { status: response.status, headers: response.headers, body: await response.json().catch(() => null) };
}

test('RFC 8414 metadata advertises issuer, token endpoint, keys and the JWT bearer grant', async () => {
  const response = await fetch(`${base}/.well-known/oauth-authorization-server/integrations`);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.issuer, 'https://ai.test/integrations');
  assert.equal(body.token_endpoint, TOKEN_ENDPOINT);
  assert.equal(body.jwks_uri, 'https://ai.test/integrations/oauth/jwks.json');
  assert.deepEqual(body.grant_types_supported, [JWT_BEARER]);
  assert.deepEqual(body.token_endpoint_auth_methods_supported, ['none']);
  assert.ok(body.scopes_supported.includes('chat'));
  const keys = await (await fetch(`${base}/integrations/oauth/jwks.json`)).json();
  assert.ok(keys.keys.length >= 1);
  assert.ok(keys.keys.every(key => key.kty === 'RSA' && key.kid && !('d' in key)));
  // The root metadata belongs to the hosted-MCP authorization server, not to integrations.
  const root = await fetch(`${base}/.well-known/oauth-authorization-server`);
  const rootBody = await root.json().catch(() => ({}));
  assert.notEqual(rootBody.issuer, 'https://ai.test/integrations');
});

test('a valid RS256 or ES256 assertion yields an RFC 9068 access token', async () => {
  for (const options of [{}, { key: ec.privateKey, alg: 'ES256', kid: 'ec-1' }]) {
    const result = await requestToken({ grant_type: JWT_BEARER, assertion: sign({}, options), scope: 'chat actions' }, { Origin: ORIGIN });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.token_type, 'Bearer');
    assert.equal(result.body.scope, 'chat actions');
    assert.equal(result.headers.get('cache-control'), 'no-store');
    assert.equal(result.headers.get('pragma'), 'no-cache');
    assert.equal(result.headers.get('access-control-allow-origin'), ORIGIN);
    const decoded = jwtLib.decode(result.body.access_token);
    assert.equal(decoded.header.typ, 'at+jwt');
    const { claims } = tokens.verify(result.body.access_token, { clients });
    assert.equal(claims.sub, 'user-7');
    assert.equal(claims.client_id, 'host');
    assert.equal(claims.aud, 'https://ai.test/api/v1/integrations');
    assert.deepEqual(claims.kh_data_scope, {});
    assert.deepEqual(claims.entitlements, ['Map.View']);
    assert.equal(claims.exp - claims.iat, 900);
  }
});

test('token endpoint errors follow RFC 6749 §5.2', async () => {
  const cases = [
    [{ grant_type: 'password', assertion: sign() }, 400, 'unsupported_grant_type'],
    [{ assertion: sign() }, 400, 'invalid_request'],
    [`grant_type=${encodeURIComponent(JWT_BEARER)}&assertion=a&assertion=b`, 400, 'invalid_request'],
    [{ grant_type: JWT_BEARER, assertion: 'not-a-jwt' }, 400, 'invalid_request'],
    [{ grant_type: JWT_BEARER, assertion: sign({ iss: 'nobody' }) }, 401, 'invalid_client'],
    [{ grant_type: JWT_BEARER, assertion: sign({}, { key: crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey }) }, 400, 'invalid_grant'],
    [{ grant_type: JWT_BEARER, assertion: sign({ exp: now() - 120, iat: now() - 200 }) }, 400, 'invalid_grant'],
    [{ grant_type: JWT_BEARER, assertion: sign({ exp: now() + 600 }) }, 400, 'invalid_grant'],
    [{ grant_type: JWT_BEARER, assertion: sign({ aud: 'https://elsewhere/oauth/token' }) }, 400, 'invalid_grant'],
    [{ grant_type: JWT_BEARER, assertion: sign({ kh_data_scope: undefined }) }, 400, 'invalid_grant'],
    [{ grant_type: JWT_BEARER, assertion: sign({ kh_data_scope: { ward: [] } }) }, 400, 'invalid_grant'],
    [{ grant_type: JWT_BEARER, assertion: sign({ jti: 'short' }) }, 400, 'invalid_grant'],
    [{ grant_type: JWT_BEARER, assertion: sign({}, { kid: 'unknown' }) }, 400, 'invalid_grant'],
    [{ grant_type: JWT_BEARER, assertion: sign({}, { header: { typ: 'at+jwt' } }) }, 400, 'invalid_grant'],
    [{ grant_type: JWT_BEARER, assertion: sign({}, { header: { crit: ['exp'] } }) }, 400, 'invalid_grant'],
    [{ grant_type: JWT_BEARER, assertion: unsigned({ alg: 'none', kid: 'rsa-1' }, { iss: 'host', sub: 'u', aud: TOKEN_ENDPOINT, iat: now(), exp: now() + 60, jti: 'x'.repeat(20), kh_data_scope: {} }) }, 400, 'invalid_request'],
    [{ grant_type: JWT_BEARER, assertion: sign(), scope: 'chat feedback' }, 400, 'invalid_scope']
  ];
  for (const [fields, status, error] of cases) {
    const result = await requestToken(fields);
    assert.equal(result.status, status, `${error}: ${JSON.stringify(result.body)}`);
    assert.equal(result.body.error, error);
    assert.equal(result.headers.get('cache-control'), 'no-store');
  }
  const wrongType = await fetch(`${base}/integrations/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal((await wrongType.json()).error, 'invalid_request');
});

test('alg confusion: HS256 signed with the public key and ES256 header on an RSA key are rejected', async () => {
  const t = now();
  const claims = { iss: 'host', sub: 'u', aud: TOKEN_ENDPOINT, iat: t, exp: t + 60, jti: crypto.randomBytes(16).toString('hex'), kh_data_scope: {} };
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const input = `${encode({ alg: 'HS256', kid: 'rsa-1' })}.${encode(claims)}`;
  const secret = rsa.publicKey.export({ type: 'spki', format: 'pem' });
  const hs = `${input}.${crypto.createHmac('sha256', secret).update(input).digest('base64url')}`;
  assert.equal((await requestToken({ grant_type: JWT_BEARER, assertion: hs })).body.error, 'invalid_grant');
  const mismatched = sign({}, { alg: 'ES256', key: ec.privateKey, kid: 'rsa-1' });
  assert.equal((await requestToken({ grant_type: JWT_BEARER, assertion: mismatched })).body.error, 'invalid_grant');
});

test('an assertion is accepted once (jti replay protection)', async () => {
  const value = sign();
  assert.equal((await requestToken({ grant_type: JWT_BEARER, assertion: value })).status, 200);
  const replay = await requestToken({ grant_type: JWT_BEARER, assertion: value });
  assert.equal(replay.status, 400);
  assert.equal(replay.body.error, 'invalid_grant');
});

test('origins: preflight and token requests only from the client domains', async () => {
  const allowed = await fetch(`${base}/integrations/oauth/token`, { method: 'OPTIONS', headers: { Origin: ORIGIN, 'Access-Control-Request-Method': 'POST' } });
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers.get('access-control-allow-origin'), ORIGIN);
  assert.equal(allowed.headers.get('access-control-allow-credentials'), null);
  const denied = await fetch(`${base}/integrations/oauth/token`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' } });
  assert.equal(denied.status, 403);
  const foreign = await requestToken({ grant_type: JWT_BEARER, assertion: sign() }, { Origin: 'https://evil.example' });
  assert.equal(foreign.body.error, 'unauthorized_client');
  assert.equal(foreign.headers.get('access-control-allow-origin'), null);
});

test('development clients work only while INTEGRATION_DEV_MODE=true', async () => {
  assert.throws(() => clients.create(metadata({ client_id: 'prod-http', kh_allowed_origins: ['http://localhost:52751'] })), /HTTPS/);
  clients.create(metadata({ client_id: 'host-dev', kh_environment: 'development', kh_allowed_origins: ['http://localhost:52751'] }));
  const devAssertion = () => sign({ iss: 'host-dev' });
  assert.equal((await requestToken({ grant_type: JWT_BEARER, assertion: devAssertion() })).body.error, 'invalid_client');
  process.env.INTEGRATION_DEV_MODE = 'true';
  assert.equal((await requestToken({ grant_type: JWT_BEARER, assertion: devAssertion() }, { Origin: 'http://localhost:52751' })).status, 200);
});

test('disabling a client stops its access tokens at once', async () => {
  const result = await requestToken({ grant_type: JWT_BEARER, assertion: sign() });
  assert.ok(tokens.verify(result.body.access_token, { clients }));
  clients.setActive('host', false);
  assert.throws(() => tokens.verify(result.body.access_token, { clients }), { reason: 'client_disabled' });
  assert.equal((await requestToken({ grant_type: JWT_BEARER, assertion: sign() })).body.error, 'invalid_client');
  clients.setActive('host', true);
  const [h, p] = result.body.access_token.split('.');
  const tampered = `${h}.${Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p, 'base64url')), sub: 'admin' })).toString('base64url')}.${result.body.access_token.split('.')[2]}`;
  assert.throws(() => tokens.verify(tampered, { clients }), { reason: 'bad_signature' });
  const assertionAsToken = sign();
  assert.throws(() => tokens.verify(assertionAsToken, { clients }), { reason: 'wrong_type' });
});

test('usage limits come from kh_limits (0 = unlimited) and return 429 with Retry-After', async () => {
  clients.update('host', metadata({ kh_limits: { token_per_user_per_minute: 2 } }));
  for (let i = 0; i < 2; i += 1) assert.equal((await requestToken({ grant_type: JWT_BEARER, assertion: sign() })).status, 200);
  const limited = await requestToken({ grant_type: JWT_BEARER, assertion: sign() });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
  clients.update('host', metadata({ kh_limits: { token_per_user_per_minute: 0 } }));
  routes.resetForTests();
  for (let i = 0; i < 5; i += 1) assert.equal((await requestToken({ grant_type: JWT_BEARER, assertion: sign() })).status, 200);
  assert.throws(() => clients.update('host', metadata({ kh_limits: { unknown: 1 } })), /không hỗ trợ/);
  assert.throws(() => clients.update('host', metadata({ kh_limits: { per_user_per_day: -1 } })), /≥ 0/);
});

test('repeated invalid assertions block the IP for a while', async () => {
  process.env.INTEGRATION_AUTH_FAIL_LIMIT = '3';
  for (let i = 0; i < 3; i += 1) await requestToken({ grant_type: JWT_BEARER, assertion: sign({ aud: 'wrong' }) });
  const blocked = await requestToken({ grant_type: JWT_BEARER, assertion: sign() });
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get('retry-after')) > 0);
});

test('client metadata validation (RFC 7591 fields)', () => {
  const privateJwk = { ...rsa.privateKey.export({ format: 'jwk' }), kid: 'p' };
  assert.throws(() => clients.normalize(metadata({ jwks: { keys: [privateJwk] } })), /khóa riêng/);
  const weak = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 });
  assert.throws(() => clients.normalize(metadata({ jwks: { keys: [jwkOf(weak.publicKey, 'w')] } })), /2048/);
  assert.throws(() => clients.normalize(metadata({ scope: 'chat admin' })), /không hỗ trợ/);
  assert.throws(() => clients.normalize(metadata({ kh_allowed_origins: ['https://host.example/path'] })), /Origin/);
  assert.throws(() => clients.normalize(metadata({ jwks_uri: 'https://host.example/jwks' })), /một trong hai/);
  assert.throws(() => clients.normalize(metadata({ jwks: undefined, jwks_uri: 'http://host.example/jwks' })), /HTTPS/);
  assert.throws(() => clients.normalize(metadata({ grant_types: ['client_credentials'] })), /grant_types/);
  assert.throws(() => clients.normalize(metadata({ client_id: 'Bad Id' })), /client_id/);
  const ok = clients.normalize(metadata({ kh_allowed_origins: ['https://HOST.example/'] }));
  assert.deepEqual(ok.kh_allowed_origins, ['https://host.example']);
  assert.equal(ok.token_endpoint_auth_method, 'none');
  assert.ok(ok.jwks.keys.every(key => key.use === 'sig' && !('d' in key)));
});

test('jwks_uri: cached, refetched for an unknown kid at most every 5 minutes', async () => {
  let fetches = 0;
  let served = { keys: [jwkOf(rsa.publicKey, 'rsa-1', 'RS256')] };
  const keyServer = http.createServer((req, res) => { fetches += 1; res.writeHead(200, { 'Content-Type': 'application/jwk-set+json', 'Cache-Control': 'max-age=3600' }); res.end(JSON.stringify(served)); });
  await new Promise(resolve => keyServer.listen(0, '127.0.0.1', resolve));
  try {
    process.env.INTEGRATION_DEV_MODE = 'true';
    const uri = `http://localhost:${keyServer.address().port}/jwks`;
    const client = clients.create(metadata({ client_id: 'remote', kh_environment: 'development', jwks: undefined, jwks_uri: uri, kh_allowed_origins: ['http://localhost:52751'] }));
    const t = Date.now();
    assert.ok(await jwks.findKey(client, 'rsa-1', { now: t }));
    assert.ok(await jwks.findKey(client, 'rsa-1', { now: t + 1000 }));
    assert.equal(fetches, 1);
    assert.equal(await jwks.findKey(client, 'rotated', { now: t + 2000 }), null);
    assert.equal(fetches, 1, 'unknown kid within 5 minutes of the last fetch does not refetch');
    served = { keys: [...served.keys, jwkOf(ec.publicKey, 'rotated', 'ES256')] };
    assert.ok(await jwks.findKey(client, 'rotated', { now: t + jwks.REFETCH_INTERVAL_MS + 1000 }));
    assert.equal(fetches, 2);
    jwks.forget('remote');
  } finally {
    keyServer.closeAllConnections();
    await new Promise(resolve => keyServer.close(resolve));
  }
});

test('admin API requires the admin role and manages clients', async () => {
  const calls = [];
  const fakeRes = () => { const res = { status: 0, body: null, writeHead(status) { this.status = status; }, end(body) { this.body = JSON.parse(body); calls.push(this); } }; return res; };
  const user = { id: 'u1', role: 'user' }, admin = { id: 'a1', role: 'admin' };
  let res = fakeRes();
  assert.equal(await routes.handleAdmin({ method: 'GET' }, res, '/api/integrations/clients', user, async () => ({})), true);
  assert.equal(res.status, 403);
  res = fakeRes();
  await routes.handleAdmin({ method: 'GET' }, res, '/api/integrations/clients', admin, async () => ({}));
  assert.equal(res.status, 200);
  assert.equal(res.body.clients[0].client_id, 'host');
  assert.equal(res.body.clients[0].effective_limits.per_user_per_minute, 120);
  res = fakeRes();
  await routes.handleAdmin({ method: 'POST' }, res, '/api/integrations/clients/host/active', admin, async () => ({ is_active: false }));
  assert.equal(res.body.client.is_active, false);
  res = fakeRes();
  await routes.handleAdmin({ method: 'GET' }, res, '/api/integrations/status', admin, async () => ({}));
  assert.equal(res.body.token_endpoint, TOKEN_ENDPOINT);
  assert.equal(await routes.handleAdmin({ method: 'GET' }, fakeRes(), '/api/other', admin, async () => ({})), false);
});
