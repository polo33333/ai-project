'use strict';
// Minimal JWS/JWT helpers (RFC 7515, RFC 7519) on node:crypto. Only the
// algorithms listed here are ever accepted (RFC 8725 §3.1).
const crypto = require('node:crypto');

const ALGORITHMS = {
  RS256: { hash: 'sha256', keyType: 'rsa', options: {} },
  ES256: { hash: 'sha256', keyType: 'ec', options: { dsaEncoding: 'ieee-p1363' } }
};
const SEGMENT = /^[A-Za-z0-9_-]+$/;
const MAX_TOKEN_LENGTH = 16384;

class JwtError extends Error {
  constructor(reason) { super(reason); this.reason = reason; }
}

function encodeJson(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function parseJson(segment) {
  const value = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new JwtError('malformed');
  return value;
}

// Splits and decodes without trusting anything; signature checked by verify().
function decode(token) {
  if (typeof token !== 'string' || !token || token.length > MAX_TOKEN_LENGTH) throw new JwtError('malformed');
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some(part => !SEGMENT.test(part))) throw new JwtError('malformed');
  let header, payload;
  try { header = parseJson(parts[0]); payload = parseJson(parts[1]); } catch { throw new JwtError('malformed'); }
  return { header, payload, signingInput: `${parts[0]}.${parts[1]}`, signature: Buffer.from(parts[2], 'base64url') };
}

function verifySignature(decoded, key) {
  const algorithm = ALGORITHMS[decoded.header.alg];
  if (!algorithm) throw new JwtError('alg_not_allowed');
  if (key.asymmetricKeyType !== algorithm.keyType) throw new JwtError('key_mismatch');
  const ok = crypto.verify(algorithm.hash, Buffer.from(decoded.signingInput), { key, ...algorithm.options }, decoded.signature);
  if (!ok) throw new JwtError('bad_signature');
}

function sign(header, payload, privateKey) {
  const algorithm = ALGORITHMS[header.alg];
  if (!algorithm) throw new Error(`Unsupported algorithm ${header.alg}`);
  const signingInput = `${encodeJson(header)}.${encodeJson(payload)}`;
  const signature = crypto.sign(algorithm.hash, Buffer.from(signingInput), { key: privateKey, ...algorithm.options });
  return `${signingInput}.${signature.toString('base64url')}`;
}

// JWK (public) → KeyObject, rejecting private material and weak keys.
const PRIVATE_MEMBERS = ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k'];
function publicKeyFromJwk(jwk) {
  if (!jwk || typeof jwk !== 'object' || Array.isArray(jwk)) throw new Error('JWK không hợp lệ.');
  if (PRIVATE_MEMBERS.some(member => member in jwk)) throw new Error('JWK chứa khóa riêng — chỉ được nhập khóa công khai.');
  if (typeof jwk.kid !== 'string' || !jwk.kid.trim() || jwk.kid.length > 200) throw new Error('Mỗi khóa cần "kid".');
  if (jwk.use !== undefined && jwk.use !== 'sig') throw new Error(`Khóa ${jwk.kid}: "use" phải là "sig".`);
  if (jwk.alg !== undefined && !ALGORITHMS[jwk.alg]) throw new Error(`Khóa ${jwk.kid}: thuật toán ${jwk.alg} không được hỗ trợ.`);
  let key;
  if (jwk.kty === 'RSA' && typeof jwk.n === 'string' && typeof jwk.e === 'string') key = crypto.createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e }, format: 'jwk' });
  else if (jwk.kty === 'EC' && jwk.crv === 'P-256' && typeof jwk.x === 'string' && typeof jwk.y === 'string') key = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y }, format: 'jwk' });
  else throw new Error(`Khóa ${jwk.kid}: chỉ hỗ trợ RSA hoặc EC P-256.`);
  if (key.asymmetricKeyType === 'rsa' && key.asymmetricKeyDetails.modulusLength < 2048) throw new Error(`Khóa ${jwk.kid}: RSA phải từ 2048 bit.`);
  return key;
}

// RFC 7638 thumbprint, used as kid for keys this server generates.
function thumbprint(publicKey) {
  const jwk = publicKey.export({ format: 'jwk' });
  const members = jwk.kty === 'RSA' ? { e: jwk.e, kty: 'RSA', n: jwk.n } : { crv: jwk.crv, kty: 'EC', x: jwk.x, y: jwk.y };
  return crypto.createHash('sha256').update(JSON.stringify(members)).digest('base64url');
}

module.exports = { ALGORITHMS, JwtError, decode, verifySignature, sign, publicKeyFromJwk, thumbprint, encodeJson };
