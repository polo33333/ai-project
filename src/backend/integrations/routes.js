'use strict';
// HTTP endpoints of the integration platform.
//  Public (called before session handling), issuer <base>/integrations:
//    GET  /.well-known/oauth-authorization-server/integrations   RFC 8414
//    GET  /integrations/oauth/jwks.json                           RFC 7517
//    POST /integrations/oauth/token                               RFC 6749 + RFC 7523
//  Admin (called after the admin gate):
//    /api/integrations/status, /api/integrations/clients[...], /api/integrations/signing-key/rotate,
//    /api/integrations/skills[...] (skill_routes.js)
const config = require('./config');
const clients = require('./clients');
const jwks = require('./jwks');
const tokens = require('./tokens');
const assertion = require('./assertion');
const discovery = require('./discovery');
const limits = require('./limits');
const problem = require('./problem');

const TOKEN_BODY_LIMIT = 16 * 1024;
const counter = new limits.Counter();
const failures = new Map(); // ip → { count, windowStart, blockedUntil }
const stats = new Map();    // client_id → { issued, lastIssuedAt, rejected: { reason: n } }
const FAILURE_WINDOW_MS = 5 * 60 * 1000;

function statsOf(clientId) {
  if (!stats.has(clientId)) stats.set(clientId, { issued: 0, lastIssuedAt: null, rejected: {} });
  return stats.get(clientId);
}

function blockedFor(ip, now = Date.now()) {
  const entry = failures.get(ip);
  return entry && entry.blockedUntil > now ? Math.ceil((entry.blockedUntil - now) / 1000) : 0;
}

function recordFailure(ip, now = Date.now()) {
  let entry = failures.get(ip);
  if (!entry || now - entry.windowStart > FAILURE_WINDOW_MS) entry = { count: 0, windowStart: now, blockedUntil: 0 };
  entry.count += 1;
  const limit = limits.global('auth_fail_limit');
  if (limit && entry.count >= limit) {
    entry.blockedUntil = now + limits.global('auth_fail_block_minutes') * 60000;
    require('../services/logger_service').addLog('WARN', 'Integration', `Tạm chặn IP ${ip} sau ${entry.count} lần gửi thẻ sai.`, { ip, minutes: limits.global('auth_fail_block_minutes') });
    entry.count = 0;
    entry.windowStart = now;
  }
  failures.set(ip, entry);
  if (failures.size > 20000) for (const [key, value] of failures) if (value.blockedUntil < now && now - value.windowStart > FAILURE_WINDOW_MS) failures.delete(key);
}

function corsFor(req, res) {
  const origin = req.headers.origin;
  if (origin && clients.allowsOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    return true;
  }
  return false;
}

function readForm(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > TOKEN_BODY_LIMIT) { reject(Object.assign(new Error('too_large'), { tooLarge: true })); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function token(req, res) {
  const ip = config.clientIp(req);
  const reject = (status, error, description, reason, headers) => {
    problem.oauthError(res, status, error, description, headers);
    return reason;
  };
  const wait = blockedFor(ip);
  if (wait) return reject(429, 'temporarily_unavailable', 'Quá nhiều yêu cầu sai, thử lại sau.', 'ip_blocked', { 'Retry-After': String(wait) });
  const ipLimit = counter.hit(`ip:${ip}`, limits.get(null, 'per_ip_per_minute'), 60000);
  if (!ipLimit.ok) return reject(429, 'temporarily_unavailable', 'Quá nhiều yêu cầu.', 'ip_rate', { 'Retry-After': String(ipLimit.retryAfter) });
  if (!/^application\/x-www-form-urlencoded(\s*;|$)/i.test(String(req.headers['content-type'] || ''))) {
    return reject(400, 'invalid_request', 'Content-Type phải là application/x-www-form-urlencoded.', 'content_type');
  }
  let body;
  try { body = await readForm(req); } catch (error) {
    return reject(error.tooLarge ? 413 : 400, 'invalid_request', error.tooLarge ? 'Yêu cầu quá lớn.' : 'Không đọc được yêu cầu.', 'body');
  }
  const params = new URLSearchParams(body);
  const names = [...params.keys()];
  if (new Set(names).size !== names.length) return reject(400, 'invalid_request', 'Mỗi tham số chỉ được gửi một lần.', 'duplicate_param');
  if (params.get('grant_type') !== config.JWT_BEARER) {
    return reject(400, params.get('grant_type') ? 'unsupported_grant_type' : 'invalid_request', `grant_type phải là ${config.JWT_BEARER}.`, 'grant_type');
  }
  let verified;
  try {
    verified = await assertion.verify(params.get('assertion'), { clients });
  } catch (error) {
    if (!(error instanceof assertion.OAuthError)) throw error;
    if (['invalid_grant', 'invalid_client', 'invalid_request'].includes(error.error)) recordFailure(ip);
    const clientId = (() => { try { return require('./jwt').decode(params.get('assertion')).payload.iss; } catch { return null; } })();
    if (typeof clientId === 'string' && clients.get(clientId)) { const own = statsOf(clientId); own.rejected[error.reason] = (own.rejected[error.reason] || 0) + 1; }
    return reject(error.status, error.error, error.message, error.reason);
  }
  const { client, claims } = verified;
  const own = statsOf(client.client_id);
  const origin = String(req.headers.origin || '').toLowerCase();
  if (origin && !client.kh_allowed_origins.includes(origin)) {
    own.rejected.origin = (own.rejected.origin || 0) + 1;
    return reject(400, 'unauthorized_client', 'Domain này không được phép dùng client.', 'origin');
  }
  const registered = client.scope.split(' ');
  const requested = params.has('scope') ? [...new Set(String(params.get('scope')).split(/\s+/).filter(Boolean))] : registered;
  if (!requested.length || requested.some(scope => !registered.includes(scope))) {
    own.rejected.scope = (own.rejected.scope || 0) + 1;
    return reject(400, 'invalid_scope', 'Scope vượt quá phần đã đăng ký.', 'scope');
  }
  for (const [key, limit] of [[`client:${client.client_id}`, limits.get(client, 'per_client_per_minute')],
    [`token:${client.client_id}:${claims.sub}`, limits.get(client, 'token_per_user_per_minute')]]) {
    const result = counter.hit(key, limit, 60000);
    if (!result.ok) {
      own.rejected.rate = (own.rejected.rate || 0) + 1;
      return reject(429, 'temporarily_unavailable', 'Quá nhiều yêu cầu.', 'rate', { 'Retry-After': String(result.retryAfter) });
    }
  }
  const ttl = limits.get(client, 'access_token_ttl_seconds');
  const scope = requested.join(' ');
  const issued = tokens.issue({ client, assertion: claims, scope, ttl });
  own.issued += 1;
  own.lastIssuedAt = new Date().toISOString();
  problem.json(res, 200, { access_token: issued.token, token_type: 'Bearer', expires_in: ttl, scope });
  return 'issued';
}

async function handlePublic(req, res) {
  if (req.khPrefixed) return false;
  const pathname = new URL(req.url, 'http://localhost').pathname;
  if (pathname === config.METADATA_PATH) {
    if (!['GET', 'HEAD'].includes(req.method)) { res.writeHead(405, { Allow: 'GET, HEAD' }); res.end(); return true; }
    const metadata = discovery.metadata();
    if (!metadata) { problem.problem(res, 503, { title: 'Máy chủ chưa cấu hình INTEGRATION_ISSUER.' }); return true; }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=UTF-8', 'Cache-Control': 'public, max-age=3600', 'Access-Control-Allow-Origin': '*' });
    res.end(req.method === 'HEAD' ? undefined : JSON.stringify(metadata));
    return true;
  }
  if (pathname === config.JWKS_PATH) {
    if (!['GET', 'HEAD'].includes(req.method)) { res.writeHead(405, { Allow: 'GET, HEAD' }); res.end(); return true; }
    res.writeHead(200, { 'Content-Type': 'application/jwk-set+json', 'Cache-Control': 'public, max-age=3600', 'Access-Control-Allow-Origin': '*' });
    res.end(req.method === 'HEAD' ? undefined : JSON.stringify(tokens.publicJwks()));
    return true;
  }
  if (pathname === config.TOKEN_PATH) {
    const allowed = corsFor(req, res);
    if (req.method === 'OPTIONS') {
      if (!allowed) { res.writeHead(403); res.end(); return true; }
      res.writeHead(204, { 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, traceparent', 'Access-Control-Max-Age': '600' });
      res.end();
      return true;
    }
    if (req.method !== 'POST') { problem.oauthError(res, 405, 'invalid_request', 'Chỉ nhận POST.', { Allow: 'POST, OPTIONS' }); return true; }
    await token(req, res);
    return true;
  }
  return false;
}

// ---------- admin ----------

function view(client) {
  return { ...client, jwks_status: jwks.status(client), effective_limits: limits.effective(client), stats: statsOf(client.client_id) };
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=UTF-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function handleAdmin(req, res, pathname, currentAccount, readJsonBody) {
  if (pathname !== '/api/integrations' && !pathname.startsWith('/api/integrations/')) return false;
  if (currentAccount?.role !== 'admin') { sendJson(res, 403, { status: 'error', message: 'FORBIDDEN' }); return true; }
  const logger = require('../services/logger_service');
  const audit = (message, details) => logger.addLog('INFO', 'Integration', message, { actorId: currentAccount.id, ...details });
  try {
    if (pathname === '/api/integrations/status' && req.method === 'GET') {
      sendJson(res, 200, { status: 'success', issuer: config.issuer(), token_endpoint: config.tokenEndpoint(), dev_mode: config.devMode(),
        metadata_url: config.publicBase() ? `${config.publicBase()}${config.METADATA_PATH}` : null,
        default_limits: limits.effective(null), auth_fail_limit: limits.global('auth_fail_limit'), auth_fail_block_minutes: limits.global('auth_fail_block_minutes') });
      return true;
    }
    // The skill page: shared skill library, every client's skills, trial (skill_routes.js).
    if (await require('./skill_routes').handle(req, res, pathname, { readJsonBody, sendJson, audit })) return true;
    if (pathname === '/api/integrations/signing-key/rotate' && req.method === 'POST') {
      const kid = tokens.rotate();
      audit('Xoay khóa ký thẻ truy cập.', { kid });
      sendJson(res, 200, { status: 'success', kid });
      return true;
    }
    if (pathname === '/api/integrations/clients') {
      if (req.method === 'GET') { sendJson(res, 200, { status: 'success', clients: clients.list().map(view) }); return true; }
      if (req.method === 'POST') {
        const client = clients.create(await readJsonBody(req));
        audit(`Tạo client tích hợp ${client.client_id}.`, { clientId: client.client_id });
        sendJson(res, 201, { status: 'success', client: view(client) });
        return true;
      }
    }
    const match = /^\/api\/integrations\/clients\/([^/]+)(\/active|\/jwks\/refresh|\/events|\/skills)?$/.exec(pathname);
    if (match) {
      const clientId = decodeURIComponent(match[1]);
      const action = match[2] || '';
      if (!action && req.method === 'GET') {
        const client = clients.get(clientId);
        if (!client) { sendJson(res, 404, { status: 'error', message: 'Không tìm thấy client.' }); return true; }
        sendJson(res, 200, { status: 'success', client: view(client) });
        return true;
      }
      if (!action && req.method === 'PUT') {
        const client = clients.update(clientId, await readJsonBody(req));
        jwks.forget(clientId);
        audit(`Cập nhật client tích hợp ${clientId}.`, { clientId });
        sendJson(res, 200, { status: 'success', client: view(client) });
        return true;
      }
      if (!action && req.method === 'DELETE') {
        clients.remove(clientId);
        jwks.forget(clientId);
        audit(`Xóa client tích hợp ${clientId}.`, { clientId });
        sendJson(res, 200, { status: 'success' });
        return true;
      }
      // Skills only, from the admin's skill editor; the host's metadata is not resent.
      if (action === '/skills' && req.method === 'PUT') {
        const body = await readJsonBody(req);
        const client = clients.setSkills(clientId, body?.kh_skills);
        audit(`Cập nhật skill của client tích hợp ${clientId}.`, { clientId, skills: (client.kh_skills || []).length });
        sendJson(res, 200, { status: 'success', client: view(client) });
        return true;
      }
      if (action === '/active' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const client = clients.setActive(clientId, body.is_active === true);
        audit(`${client.is_active ? 'Bật' : 'Tắt'} client tích hợp ${clientId}.`, { clientId });
        sendJson(res, 200, { status: 'success', client: view(client) });
        return true;
      }
      if (action === '/events' && req.method === 'GET') {
        sendJson(res, 200, { status: 'success', events: require('./events').list(clientId, 200) });
        return true;
      }
      if (action === '/jwks/refresh' && req.method === 'POST') {
        const client = clients.get(clientId);
        if (!client) { sendJson(res, 404, { status: 'error', message: 'Không tìm thấy client.' }); return true; }
        if (client.jwks_uri) await jwks.refresh(client);
        sendJson(res, 200, { status: 'success', jwks_status: jwks.status(client) });
        return true;
      }
    }
    sendJson(res, 404, { status: 'error', message: 'Không tìm thấy.' });
  } catch (error) {
    sendJson(res, error.statusCode || 400, { status: 'error', message: error.message });
  }
  return true;
}

function resetForTests() { counter.reset(); failures.clear(); stats.clear(); }

module.exports = { handlePublic, handleAdmin, resetForTests };
