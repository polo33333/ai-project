'use strict';
// Server-wide settings of the integration platform (OAuth 2.0 authorization
// server for host systems such as RFTPMS). Every value comes from the
// environment so it can be changed without code edits.

const JWT_BEARER = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
const SCOPES = ['chat', 'chat:data', 'actions', 'feedback', 'history:read'];
const ASSERTION_ALGS = ['RS256', 'ES256'];
const MAX_ASSERTION_LIFETIME = 300; // seconds; a security invariant, not a usage limit
const CLOCK_SKEW = 60;

function devMode() {
  return process.env.INTEGRATION_DEV_MODE === 'true';
}

// Public base address of this server: configured, never derived from the Host header.
function publicBase() {
  const configured = String(process.env.INTEGRATION_ISSUER || '').trim().replace(/\/+$/, '');
  if (configured) return configured;
  return devMode() ? `http://localhost:${Number(process.env.PORT || 3000)}` : null;
}

// The integration authorization server has its own issuer with a path, so it
// never collides with the hosted-MCP authorization server at the root
// (RFC 8414 §3: metadata at /.well-known/oauth-authorization-server/integrations).
const ISSUER_PATH = '/integrations';
const METADATA_PATH = `/.well-known/oauth-authorization-server${ISSUER_PATH}`;
const TOKEN_PATH = `${ISSUER_PATH}/oauth/token`;
const JWKS_PATH = `${ISSUER_PATH}/oauth/jwks.json`;

function issuer() {
  const base = publicBase();
  return base ? `${base}${ISSUER_PATH}` : null;
}

function tokenEndpoint() {
  const base = publicBase();
  return base ? `${base}${TOKEN_PATH}` : null;
}

function apiAudience() {
  const base = publicBase();
  return base ? `${base}/api/v1/integrations` : null;
}

// X-Forwarded-For is read only behind a proxy the operator trusts (TRUST_PROXY,
// the existing server setting). The proxy appends the address it saw last, so
// the last entry is the one a client cannot forge.
// Without TRUST_PROXY, a server behind a proxy on the same machine records 127.0.0.1 for everyone.
function clientIp(req) {
  if (process.env.TRUST_PROXY === 'true') {
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',').map(value => value.trim()).filter(Boolean);
    if (forwarded.length) return normalizeIp(forwarded[forwarded.length - 1]);
  }
  return normalizeIp(req.socket?.remoteAddress) || 'unknown';
}

// One spelling per address, for logs and per-IP limits: IIS ARR adds the client port by default
// ("203.0.113.5:51234", "[2001:db8::1]:51234") and Node reports IPv4 clients as "::ffff:203.0.113.5".
function normalizeIp(value) {
  let ip = String(value || '').trim();
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(ip);
  if (bracketed) ip = bracketed[1];
  else if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(ip)) ip = ip.slice(0, ip.lastIndexOf(':'));
  if (/^::ffff:\d{1,3}(\.\d{1,3}){3}$/i.test(ip)) ip = ip.slice(7);
  return ip;
}

module.exports = { JWT_BEARER, SCOPES, ASSERTION_ALGS, MAX_ASSERTION_LIFETIME, CLOCK_SKEW, METADATA_PATH, TOKEN_PATH, JWKS_PATH,
  devMode, publicBase, issuer, tokenEndpoint, apiAudience, clientIp, normalizeIp };
