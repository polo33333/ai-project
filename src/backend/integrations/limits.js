'use strict';
// Usage limits of the integration platform. Order of precedence: the client's
// kh_limits → environment variable → default below. 0 means "no limit".
// Defaults are loose on purpose for the trial period (plan 5.9).

const DEFINITIONS = {
  per_user_per_minute: { env: 'INTEGRATION_LIMIT_USER_PER_MINUTE', fallback: 120 },
  per_user_per_day: { env: 'INTEGRATION_LIMIT_USER_PER_DAY', fallback: 5000 },
  per_ip_per_minute: { env: 'INTEGRATION_LIMIT_IP_PER_MINUTE', fallback: 600 },
  per_client_per_minute: { env: 'INTEGRATION_LIMIT_CLIENT_PER_MINUTE', fallback: 3000 },
  token_per_user_per_minute: { env: 'INTEGRATION_LIMIT_TOKEN_PER_USER_PER_MINUTE', fallback: 60 },
  max_question_chars: { env: 'INTEGRATION_MAX_QUESTION_CHARS', fallback: 4000 },
  max_history: { env: 'INTEGRATION_MAX_HISTORY', fallback: 20 },
  max_rows: { env: 'INTEGRATION_MAX_ROWS', fallback: 100 },
  access_token_ttl_seconds: { env: 'INTEGRATION_ACCESS_TOKEN_TTL_SECONDS', fallback: 900, min: 60, max: 3600 }
};
// Server-wide only (a client cannot loosen the brute-force guard for itself).
const GLOBAL = {
  auth_fail_limit: { env: 'INTEGRATION_AUTH_FAIL_LIMIT', fallback: 50 },
  auth_fail_block_minutes: { env: 'INTEGRATION_AUTH_FAIL_BLOCK_MINUTES', fallback: 5, min: 1 }
};

function wholeNumber(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 ? number : null;
}

function bounded(definition, value) {
  let result = value;
  if (definition.min !== undefined && result < definition.min) result = definition.min;
  if (definition.max !== undefined && result > definition.max) result = definition.max;
  return result;
}

function fromEnvironment(definition) {
  const configured = wholeNumber(process.env[definition.env]);
  return bounded(definition, configured ?? definition.fallback);
}

function get(client, key) {
  const definition = DEFINITIONS[key];
  if (!definition) throw new Error(`Unknown integration limit: ${key}`);
  const own = wholeNumber(client?.kh_limits?.[key]);
  return own === null ? fromEnvironment(definition) : bounded(definition, own);
}

function global(key) {
  const definition = GLOBAL[key];
  if (!definition) throw new Error(`Unknown integration limit: ${key}`);
  return fromEnvironment(definition);
}

function effective(client) {
  return Object.fromEntries(Object.keys(DEFINITIONS).map(key => [key, get(client, key)]));
}

// Validates a client's kh_limits: known keys, whole numbers ≥ 0.
function normalize(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('kh_limits phải là object.');
  const result = {};
  for (const [key, raw] of Object.entries(value)) {
    if (!DEFINITIONS[key]) throw new Error(`kh_limits có khóa không hỗ trợ: ${key}`);
    const number = wholeNumber(raw);
    if (number === null) throw new Error(`kh_limits.${key} phải là số nguyên ≥ 0.`);
    result[key] = number;
  }
  return result;
}

// Fixed-window counters kept in memory (single server process).
class Counter {
  constructor() { this.windows = new Map(); }

  hit(key, limit, windowMs, now = Date.now()) {
    if (!limit) return { ok: true, retryAfter: 0 };
    const start = Math.floor(now / windowMs) * windowMs;
    const id = `${key}|${windowMs}`;
    let entry = this.windows.get(id);
    if (!entry || entry.start !== start) { entry = { start, count: 0 }; this.windows.set(id, entry); }
    entry.count += 1;
    if (this.windows.size > 50000) this.prune(now);
    if (entry.count > limit) return { ok: false, retryAfter: Math.max(1, Math.ceil((start + windowMs - now) / 1000)) };
    return { ok: true, retryAfter: 0 };
  }

  prune(now = Date.now()) {
    for (const [id, entry] of this.windows) {
      const windowMs = Number(id.slice(id.lastIndexOf('|') + 1));
      if (entry.start + windowMs <= now) this.windows.delete(id);
    }
  }

  reset() { this.windows.clear(); }
}

module.exports = { DEFINITIONS, GLOBAL, get, global, effective, normalize, Counter };
