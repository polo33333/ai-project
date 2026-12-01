'use strict';
// Access tokens issued by this server (RFC 9068, "at+jwt"), signed with this
// server's own RSA key. The key set is kept in a file outside the stores
// (mode 0600); losing it only invalidates tokens younger than their TTL.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const StorageHelper = require('../utils/storage_helper');
const config = require('./config');
const jwt = require('./jwt');

const ACCESS_TOKEN_TYPE = 'at+jwt';
const MAX_SIGNING_KEYS = 2;
let loaded = null; // { file, keys: [{ kid, privateKey, publicKey, createdAt }] }

class TokenError extends Error {
  constructor(reason) { super(reason); this.reason = reason; }
}

function keyFile() {
  return process.env.INTEGRATION_SIGNING_KEY_FILE
    || path.join(StorageHelper.getDataDirectory(), 'secrets', 'integration_signing_keys.json');
}

function generate() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { kid: jwt.thumbprint(publicKey), privateKey, publicKey, createdAt: new Date().toISOString() };
}

function save(file, keys) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const payload = JSON.stringify({ keys: keys.map(key => ({ kid: key.kid, alg: 'RS256', createdAt: key.createdAt,
    privateKeyPem: key.privateKey.export({ type: 'pkcs8', format: 'pem' }) })) }, null, 2);
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, payload, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temp, file);
}

function signingKeys() {
  const file = keyFile();
  if (loaded && loaded.file === file) return loaded.keys;
  let keys = [];
  if (fs.existsSync(file)) {
    const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
    keys = (stored.keys || []).map(item => {
      const privateKey = crypto.createPrivateKey(item.privateKeyPem);
      return { kid: item.kid, privateKey, publicKey: crypto.createPublicKey(privateKey), createdAt: item.createdAt };
    });
  }
  if (!keys.length) { keys = [generate()]; save(file, keys); }
  loaded = { file, keys };
  return keys;
}

// Adds a new signing key; the previous one stays for verification.
function rotate() {
  const keys = [generate(), ...signingKeys()].slice(0, MAX_SIGNING_KEYS);
  save(keyFile(), keys);
  loaded = { file: keyFile(), keys };
  return keys[0].kid;
}

function publicJwks() {
  return { keys: signingKeys().map(key => ({ ...key.publicKey.export({ format: 'jwk' }), kid: key.kid, use: 'sig', alg: 'RS256' })) };
}

function issue({ client, assertion, scope, ttl, now = Math.floor(Date.now() / 1000) }) {
  const [current] = signingKeys();
  const claims = {
    iss: config.issuer(),
    aud: config.apiAudience(),
    sub: assertion.sub,
    client_id: client.client_id,
    scope,
    iat: now,
    exp: now + ttl,
    jti: crypto.randomBytes(16).toString('base64url'),
    kh_data_scope: assertion.kh_data_scope
  };
  if (Array.isArray(assertion.entitlements)) claims.entitlements = assertion.entitlements;
  if (assertion.name) claims.name = assertion.name;
  if (assertion.preferred_username) claims.preferred_username = assertion.preferred_username;
  return { token: jwt.sign({ alg: 'RS256', typ: ACCESS_TOKEN_TYPE, kid: current.kid }, claims, current.privateKey), claims };
}

// Verifies a Bearer token; the client must still be usable (switching a client
// off stops its tokens at once).
function verify(raw, { clients, now = Math.floor(Date.now() / 1000) } = {}) {
  let decoded;
  try { decoded = jwt.decode(raw); } catch { throw new TokenError('malformed'); }
  const { header, payload } = decoded;
  if (String(header.typ || '').toLowerCase() !== ACCESS_TOKEN_TYPE || header.alg !== 'RS256' || header.crit) throw new TokenError('wrong_type');
  const key = signingKeys().find(item => item.kid === header.kid);
  if (!key) throw new TokenError('unknown_key');
  try { jwt.verifySignature(decoded, key.publicKey); } catch { throw new TokenError('bad_signature'); }
  if (payload.iss !== config.issuer() || payload.aud !== config.apiAudience()) throw new TokenError('wrong_audience');
  if (typeof payload.exp !== 'number' || payload.exp <= now - config.CLOCK_SKEW) throw new TokenError('expired');
  const client = clients.usable(payload.client_id);
  if (!client) throw new TokenError('client_disabled');
  return { claims: payload, client };
}

function resetForTests() { loaded = null; }

module.exports = { ACCESS_TOKEN_TYPE, TokenError, issue, verify, publicJwks, rotate, resetForTests };
