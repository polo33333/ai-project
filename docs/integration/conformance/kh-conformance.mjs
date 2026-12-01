#!/usr/bin/env node
// KnowledgeHub integration — conformance check for a host system (OAuth 2.0 client).
// Node.js ≥ 18, no dependencies. Run it against a DEVELOPMENT client with its own test key:
//
//   node kh-conformance.mjs --server http://localhost:5500 --client myhost-dev \
//        --key ./dev-private.pem --kid <kid in the registered JWKS> [--alg RS256|ES256] \
//        [--origin https://host.example] [--sub conformance-user] [--scope-data '{"ward":[1]}']
//
// It signs correct and deliberately wrong user assertions (RFC 7523) and checks that the server
// answers with the standard codes: RFC 8414 metadata, RFC 6749 §5.2 errors, RFC 9068 access token,
// RFC 6750 Bearer errors, RFC 9457 problem details. It never calls the AI (no model cost).
// About 12 deliberately wrong assertions are sent: below the default block threshold
// (INTEGRATION_AUTH_FAIL_LIMIT = 50 per 5 minutes per IP).
import crypto from 'node:crypto';
import fs from 'node:fs';

const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, value, index, list) => {
  if (value.startsWith('--')) pairs.push([value.slice(2), list[index + 1] && !list[index + 1].startsWith('--') ? list[index + 1] : 'true']);
  return pairs;
}, []));
for (const required of ['server', 'client', 'key', 'kid']) {
  if (!args[required]) { console.error(`Thiếu --${required}. Xem hướng dẫn ở đầu file.`); process.exit(2); }
}
const server = args.server.replace(/\/+$/, '');
const alg = args.alg || 'RS256';
const privateKey = crypto.createPrivateKey(fs.readFileSync(args.key));
const sub = args.sub || 'conformance-user';
const dataScope = args['scope-data'] ? JSON.parse(args['scope-data']) : {};
const originHeader = args.origin ? { Origin: args.origin } : {};
const JWT_BEARER = 'urn:ietf:params:oauth:grant-type:jwt-bearer';

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? 'ĐẠT ' : 'LỖI '} ${name}${ok || !detail ? '' : ` — ${detail}`}`);
}

const b64 = value => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');
function sign(claims, { header = {}, key = privateKey, algorithm = alg } = {}) {
  const input = `${b64({ alg: algorithm, typ: 'JWT', kid: args.kid, ...header })}.${b64(claims)}`;
  const signature = algorithm === 'ES256'
    ? crypto.sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' })
    : crypto.sign('sha256', Buffer.from(input), key);
  return `${input}.${signature.toString('base64url')}`;
}

async function json(response) { try { return await response.json(); } catch { return null; } }
async function token(fields, headers = originHeader) {
  const response = await fetch(metadata.token_endpoint, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(fields) });
  return { status: response.status, headers: response.headers, body: await json(response) };
}

// 1. Discovery (RFC 8414 §3: issuer with path /integrations).
const metadataResponse = await fetch(`${server}/.well-known/oauth-authorization-server/integrations`);
const metadata = await json(metadataResponse) || {};
check('Metadata RFC 8414 trả 200', metadataResponse.status === 200, `HTTP ${metadataResponse.status}`);
check('issuer = <server>/integrations', metadata.issuer === `${server}/integrations`, metadata.issuer);
check('Hỗ trợ grant jwt-bearer', (metadata.grant_types_supported || []).includes(JWT_BEARER));
check(`Hỗ trợ thuật toán ${alg}`, (metadata.kh_assertion_signing_alg_values_supported || []).includes(alg));
if (!metadata.token_endpoint) { console.error('Không có token_endpoint, dừng.'); process.exit(1); }

const jwksResponse = await fetch(metadata.jwks_uri);
const jwks = await json(jwksResponse) || { keys: [] };
check('JWKS của ai-project đọc được', jwksResponse.status === 200 && Array.isArray(jwks.keys) && jwks.keys.length > 0);

const now = () => Math.floor(Date.now() / 1000);
const claims = (extra = {}) => ({ iss: args.client, sub, aud: metadata.token_endpoint, iat: now(), exp: now() + 120,
  jti: crypto.randomBytes(16).toString('hex'), kh_data_scope: dataScope, entitlements: [], name: 'Conformance', ...extra });

// 2. A correct assertion → access token (RFC 6749 §5.1, RFC 9068).
const good = sign(claims());
const issued = await token({ grant_type: JWT_BEARER, assertion: good });
check('Thẻ xác nhận đúng → 200 + access_token', issued.status === 200 && typeof issued.body?.access_token === 'string', JSON.stringify(issued.body));
check('token_type = Bearer, có expires_in', issued.body?.token_type === 'Bearer' && Number.isInteger(issued.body?.expires_in));
check('Cache-Control: no-store', issued.headers.get('cache-control') === 'no-store');
const accessToken = issued.body?.access_token;
if (accessToken) {
  const [h, p, s] = accessToken.split('.');
  const header = JSON.parse(Buffer.from(h, 'base64url'));
  const payload = JSON.parse(Buffer.from(p, 'base64url'));
  check('Thẻ truy cập có typ at+jwt (RFC 9068)', header.typ === 'at+jwt', header.typ);
  const jwk = jwks.keys.find(item => item.kid === header.kid);
  const verified = jwk && crypto.verify('sha256', Buffer.from(`${h}.${p}`), crypto.createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(s, 'base64url'));
  check('Chữ ký thẻ truy cập khớp JWKS của ai-project', verified);
  check('Thẻ truy cập: sub, client_id, kh_data_scope đúng', payload.sub === sub && payload.client_id === args.client && JSON.stringify(payload.kh_data_scope) === JSON.stringify(dataScope));
}

// 3. Errors of the token endpoint (RFC 6749 §5.2).
const cases = [
  ['Dùng lại thẻ xác nhận (jti) → invalid_grant', { grant_type: JWT_BEARER, assertion: good }, 400, 'invalid_grant'],
  ['grant_type khác → unsupported_grant_type', { grant_type: 'password', assertion: sign(claims()) }, 400, 'unsupported_grant_type'],
  ['Client lạ → invalid_client', { grant_type: JWT_BEARER, assertion: sign(claims({ iss: 'no-such-client-x' })) }, 401, 'invalid_client'],
  ['Sai aud → invalid_grant', { grant_type: JWT_BEARER, assertion: sign(claims({ aud: `${server}/elsewhere` })) }, 400, 'invalid_grant'],
  ['exp − iat > 300 giây → invalid_grant', { grant_type: JWT_BEARER, assertion: sign(claims({ exp: now() + 900 })) }, 400, 'invalid_grant'],
  ['Thẻ hết hạn → invalid_grant', { grant_type: JWT_BEARER, assertion: sign(claims({ iat: now() - 400, exp: now() - 200 })) }, 400, 'invalid_grant'],
  ['Thiếu kh_data_scope → invalid_grant', { grant_type: JWT_BEARER, assertion: sign(claims({ kh_data_scope: undefined })) }, 400, 'invalid_grant'],
  ['jti quá ngắn → invalid_grant', { grant_type: JWT_BEARER, assertion: sign(claims({ jti: 'short' })) }, 400, 'invalid_grant'],
  ['kid lạ → invalid_grant', { grant_type: JWT_BEARER, assertion: sign(claims(), { header: { kid: 'unknown-kid-x' } }) }, 400, 'invalid_grant'],
  ['Chữ ký bằng khóa khác → invalid_grant', { grant_type: JWT_BEARER, assertion: sign(claims(), { key: alg === 'ES256' ? crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey : crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey }) }, 400, 'invalid_grant'],
  ['alg none → bị từ chối', { grant_type: JWT_BEARER, assertion: `${b64({ alg: 'none', kid: args.kid })}.${b64(claims())}.` }, 400, null],
  ['Scope không tồn tại → invalid_scope', { grant_type: JWT_BEARER, assertion: sign(claims()), scope: 'chat admin' }, 400, 'invalid_scope']
];
for (const [name, fields, status, error] of cases) {
  const result = await token(fields);
  const ok = result.status === status && (error ? result.body?.error === error : ['invalid_request', 'invalid_grant'].includes(result.body?.error));
  check(name, ok && result.headers.get('cache-control') === 'no-store', `HTTP ${result.status} ${JSON.stringify(result.body)}`);
}
if (args.origin) {
  const wrongOrigin = await token({ grant_type: JWT_BEARER, assertion: sign(claims()) }, { Origin: 'https://not-registered.example' });
  check('Origin không đăng ký → unauthorized_client', wrongOrigin.status === 400 && wrongOrigin.body?.error === 'unauthorized_client', JSON.stringify(wrongOrigin.body));
}

// 4. Bearer API (RFC 6750, RFC 9457) — no AI call.
const api = (path, init = {}) => fetch(`${metadata.kh_api_base}/${path}`, { method: 'POST', ...init, headers: { 'Content-Type': 'application/json', ...originHeader, ...(init.headers || {}) } });
const noBearer = await api('feedback', { body: '{}' });
check('API không có thẻ → 401 + WWW-Authenticate: Bearer', noBearer.status === 401 && /^Bearer /.test(noBearer.headers.get('www-authenticate') || ''));
check('Lỗi API dạng application/problem+json', /^application\/problem\+json/.test(noBearer.headers.get('content-type') || ''));
const badBearer = await api('feedback', { body: '{}', headers: { Authorization: 'Bearer abc.def.ghi' } });
check('Thẻ sai → error="invalid_token"', badBearer.status === 401 && /error="invalid_token"/.test(badBearer.headers.get('www-authenticate') || ''));
if (accessToken) {
  const scopes = String(issued.body.scope).split(' ');
  const feedback = await api('feedback', { body: JSON.stringify({ auditId: 'not-an-audit-id', rating: 'like' }), headers: { Authorization: `Bearer ${accessToken}` } });
  check(scopes.includes('feedback') ? 'feedback với auditId lạ → 404 problem' : 'Thiếu scope feedback → 403 insufficient_scope',
    scopes.includes('feedback') ? feedback.status === 404 : feedback.status === 403 && /insufficient_scope/.test(feedback.headers.get('www-authenticate') || ''), `HTTP ${feedback.status}`);
}
const openapi = await fetch(`${server}/api/v1/integrations/openapi.json`);
const openapiBody = await json(openapi);
check('OpenAPI 3.1 đọc được', openapi.status === 200 && String(openapiBody?.openapi || '').startsWith('3.1'));

const failed = results.filter(item => !item.ok);
console.log(`\n${results.length - failed.length}/${results.length} mục đạt.`);
process.exit(failed.length ? 1 : 0);
