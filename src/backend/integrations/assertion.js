'use strict';
// Verifies a host system's user assertion (RFC 7523 JWT Bearer grant) with the
// rules of RFC 8725. Errors carry the RFC 6749 §5.2 error code.
const config = require('./config');
const jwt = require('./jwt');
const jwks = require('./jwks');

const SCOPE_KEY = /^[a-z][a-z0-9_]{0,63}$/;
const MAX_JTI_ENTRIES = 200000;
const usedJti = new Map(); // `${client}:${jti}` → exp (seconds)

class OAuthError extends Error {
  constructor(error, description, reason, status = 400) {
    super(description);
    this.error = error;
    this.reason = reason || error;
    this.status = status;
  }
}
const grant = (reason, description = 'Thẻ xác nhận không hợp lệ.') => new OAuthError('invalid_grant', description, reason);

function boundedString(value, max) {
  return typeof value === 'string' && value.trim() && value.length <= max;
}

// kh_data_scope: {} = no restriction inside the client's ceiling;
// { dimension: [values] } = restricted. Missing claim = rejected.
function checkDataScope(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw grant('data_scope', 'Thiếu hoặc sai "kh_data_scope".');
  const entries = Object.entries(value);
  if (entries.length > 10) throw grant('data_scope', '"kh_data_scope" quá nhiều chiều.');
  for (const [key, values] of entries) {
    if (!SCOPE_KEY.test(key) || !Array.isArray(values) || !values.length || values.length > 100
      || values.some(item => !(typeof item === 'number' && Number.isFinite(item)) && !boundedString(item, 200))) {
      throw grant('data_scope', `"kh_data_scope.${key}" phải là mảng 1–100 giá trị.`);
    }
  }
  return value;
}

function checkEntitlements(value) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 1000 || value.some(item => !boundedString(item, 200))) throw grant('entitlements', '"entitlements" phải là mảng chuỗi.');
  return [...new Set(value)];
}

function rememberJti(key, exp, now) {
  if (usedJti.size >= MAX_JTI_ENTRIES) {
    for (const [id, expiry] of usedJti) if (expiry + config.CLOCK_SKEW < now) usedJti.delete(id);
    if (usedJti.size >= MAX_JTI_ENTRIES) throw new OAuthError('temporarily_unavailable', 'Máy chủ đang bận, thử lại sau.', 'jti_store_full', 503);
  }
  usedJti.set(key, exp);
}

// Returns { client, claims } or throws OAuthError.
async function verify(raw, { clients, now = Math.floor(Date.now() / 1000), fetch } = {}) {
  const tokenEndpoint = config.tokenEndpoint();
  if (!tokenEndpoint) throw new OAuthError('temporarily_unavailable', 'Máy chủ chưa cấu hình INTEGRATION_ISSUER.', 'no_issuer', 503);
  let decoded;
  try { decoded = jwt.decode(raw); } catch { throw new OAuthError('invalid_request', 'Thiếu hoặc sai định dạng "assertion".', 'malformed'); }
  const { header, payload: claims } = decoded;
  if (typeof claims.iss !== 'string') throw grant('no_issuer');
  const client = clients.usable(claims.iss);
  if (!client) throw new OAuthError('invalid_client', 'Client không tồn tại hoặc đã tắt.', 'unknown_client', 401);
  if (!config.ASSERTION_ALGS.includes(header.alg)) throw grant('alg_not_allowed');
  if (header.crit !== undefined) throw grant('crit');
  // A token of another type (e.g. one of our access tokens) is never an assertion.
  if (header.typ !== undefined && String(header.typ).toUpperCase() !== 'JWT') throw grant('wrong_type');
  if (!boundedString(header.kid, 200)) throw grant('no_kid');
  const found = await jwks.findKey(client, header.kid, { now: now * 1000, fetch });
  if (!found) throw grant('unknown_kid');
  if (found.alg && found.alg !== header.alg) throw grant('alg_mismatch');
  try { jwt.verifySignature(decoded, found.key); } catch (error) { throw grant(error.reason || 'bad_signature'); }

  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.includes(tokenEndpoint)) throw grant('wrong_audience');
  for (const field of ['exp', 'iat']) if (typeof claims[field] !== 'number' || !Number.isFinite(claims[field])) throw grant(`no_${field}`);
  if (claims.exp - claims.iat > config.MAX_ASSERTION_LIFETIME || claims.exp <= claims.iat) throw grant('lifetime');
  if (claims.exp <= now - config.CLOCK_SKEW) throw grant('expired');
  if (claims.iat > now + config.CLOCK_SKEW) throw grant('issued_in_future');
  if (claims.nbf !== undefined && (typeof claims.nbf !== 'number' || claims.nbf > now + config.CLOCK_SKEW)) throw grant('not_yet_valid');
  if (!boundedString(claims.sub, 200)) throw grant('no_subject');
  if (!boundedString(claims.jti, 200) || claims.jti.length < 16) throw grant('no_jti');
  const dataScope = checkDataScope(claims.kh_data_scope);
  const entitlements = checkEntitlements(claims.entitlements);
  const jtiKey = `${client.client_id}:${claims.jti}`;
  if (usedJti.has(jtiKey)) throw grant('replay', 'Thẻ xác nhận đã được dùng.');
  rememberJti(jtiKey, claims.exp, now);
  return {
    client,
    claims: {
      sub: claims.sub,
      kh_data_scope: dataScope,
      ...(entitlements ? { entitlements } : {}),
      ...(boundedString(claims.name, 1000) ? { name: claims.name.slice(0, 200) } : {}),
      ...(boundedString(claims.preferred_username, 1000) ? { preferred_username: claims.preferred_username.slice(0, 200) } : {}),
      jti: claims.jti
    }
  };
}

function resetForTests() { usedJti.clear(); }

module.exports = { OAuthError, verify, resetForTests };
