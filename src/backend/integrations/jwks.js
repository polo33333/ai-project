'use strict';
// Public keys of integration clients: pasted "jwks" or fetched "jwks_uri"
// (RFC 7517). Fetched sets are cached; an unknown kid triggers at most one
// refetch per client every 5 minutes so attackers cannot use this server to
// flood a host's key endpoint.
const jwt = require('./jwt');

const MAX_BYTES = 64 * 1024;
const FETCH_TIMEOUT_MS = 5000;
const DEFAULT_TTL_MS = 60 * 60 * 1000;
const MAX_TTL_MS = 24 * 60 * 60 * 1000;
const REFETCH_INTERVAL_MS = 5 * 60 * 1000;
const STALE_RETRY_MS = 30 * 1000;
const cache = new Map(); // client_id → { uri, keys: Map<kid, KeyObject>, expiresAt, lastFetch, error }

function keyMap(jwks) {
  const keys = new Map();
  for (const jwk of jwks.keys || []) keys.set(jwk.kid, { key: jwt.publicKeyFromJwk(jwk), alg: jwk.alg || null });
  return keys;
}

function cacheTtl(header) {
  const match = /max-age=(\d+)/i.exec(String(header || ''));
  return match ? Math.min(MAX_TTL_MS, Math.max(60000, Number(match[1]) * 1000)) : DEFAULT_TTL_MS;
}

async function download(uri, fetchImpl = globalThis.fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetchImpl(uri, { redirect: 'error', signal: controller.signal, headers: { Accept: 'application/jwk-set+json, application/json' } });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const declared = Number(response.headers.get('content-length') || 0);
    if (declared > MAX_BYTES) throw new Error('JWKS quá lớn.');
    const body = Buffer.from(await response.arrayBuffer());
    if (body.length > MAX_BYTES) throw new Error('JWKS quá lớn.');
    const jwks = JSON.parse(body.toString('utf8'));
    if (!jwks || !Array.isArray(jwks.keys) || jwks.keys.length > 10) throw new Error('JWKS không đúng định dạng.');
    return { keys: keyMap(jwks), ttl: cacheTtl(response.headers.get('cache-control')) };
  } finally {
    clearTimeout(timer);
  }
}

async function refresh(client, options = {}) {
  const now = options.now ?? Date.now();
  const entry = cache.get(client.client_id) || { uri: client.jwks_uri, keys: new Map(), expiresAt: 0, lastFetch: 0 };
  entry.lastFetch = now;
  cache.set(client.client_id, entry);
  try {
    const result = await download(client.jwks_uri, options.fetch);
    Object.assign(entry, { uri: client.jwks_uri, keys: result.keys, expiresAt: now + result.ttl, error: null });
  } catch (error) {
    entry.error = error.message;
    throw error;
  }
  return entry;
}

// Returns { key, alg } for the kid, or null.
async function findKey(client, kid, options = {}) {
  if (client.jwks) return keyMap(client.jwks).get(kid) || null;
  const now = options.now ?? Date.now();
  let entry = cache.get(client.client_id);
  if (entry && entry.uri !== client.jwks_uri) { cache.delete(client.client_id); entry = null; }
  const fresh = Boolean(entry && entry.expiresAt > now);
  if (fresh && entry.keys.has(kid)) return entry.keys.get(kid);
  // Fresh set but unknown kid (rotation): refetch at most every 5 minutes.
  // Stale set: refetch, but not more than every 30 s while the host fails.
  const sinceLast = entry ? now - entry.lastFetch : Infinity;
  const shouldFetch = !entry || (fresh ? sinceLast >= REFETCH_INTERVAL_MS : sinceLast >= STALE_RETRY_MS);
  if (shouldFetch) {
    try { entry = await refresh(client, options); } catch { entry = cache.get(client.client_id); }
  }
  // A stale set keeps working while the host's key endpoint is down.
  return entry?.keys.get(kid) || null;
}

function status(client) {
  if (client.jwks) return { source: 'jwks', kids: client.jwks.keys.map(key => key.kid) };
  const entry = cache.get(client.client_id);
  return { source: 'jwks_uri', uri: client.jwks_uri, kids: entry ? [...entry.keys.keys()] : [], fetchedAt: entry?.lastFetch ? new Date(entry.lastFetch).toISOString() : null, error: entry?.error || null };
}

function forget(clientId) { cache.delete(clientId); }

module.exports = { findKey, refresh, status, forget, REFETCH_INTERVAL_MS };
