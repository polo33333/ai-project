'use strict';

// Recorded model answers ("cassette"), keyed by the request, for replaying a run without
// calling the model again. Entries are raw HTTP answers, so any protocol (OpenAI-compatible,
// Gemini, Ollama) replays through the same server. Never stored: request headers, query
// strings (API keys travel there), or anything that looks like a phone, citizen ID or email.
//
// A cassette only replays the harness that recorded it: a changed prompt is a different key.
// Comparing an old and a new harness for quality needs live runs (06 §2.2).

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]));
  return value;
}

// Streaming is how the answer travels, not what was asked: it is left out of the key.
function keyOf(method, urlPath, body) {
  let parsed = body;
  if (typeof body === 'string') { try { parsed = JSON.parse(body); } catch { parsed = body; } }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const { stream, stream_options: streamOptions, ...rest } = parsed; // eslint-disable-line no-unused-vars
    parsed = rest;
  }
  const route = `${String(method || 'POST').toUpperCase()} ${String(urlPath || '').split('?')[0]}`;
  return crypto.createHash('sha256').update(route).update('\n').update(JSON.stringify(stable(parsed))).digest('hex');
}

const SENSITIVE = [
  { name: 'phone', pattern: /(?<![\d.])0\d{9}(?![\d.])/g },
  { name: 'citizen_id', pattern: /(?<![\d.])\d{12}(?![\d.])/g },
  { name: 'email', pattern: /[\w.+-]+@[\w-]+\.[\w.-]+/g },
];
function scanSensitive(text) {
  const found = [];
  for (const { name, pattern } of SENSITIVE) for (const match of String(text || '').matchAll(pattern)) found.push({ name, value: match[0] });
  return found;
}

class Cassette {
  constructor(entries = {}, meta = {}) { this.entries = { ...entries }; this.meta = { ...meta }; }
  static load(file) {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return new Cassette(data.entries || {}, data.meta || {});
  }
  get size() { return Object.keys(this.entries).length; }
  get(key) { return this.entries[key] || null; }
  // entry: { status, contentType, body (string), ttftMs, totalMs }
  put(key, entry) { this.entries[key] = { status: entry.status, contentType: entry.contentType || 'application/json', body: String(entry.body ?? ''),
    ttftMs: entry.ttftMs ?? null, totalMs: entry.totalMs ?? null, recordedAt: new Date().toISOString() }; }
  save(file, { allowSensitive = false } = {}) {
    const text = JSON.stringify({ meta: { ...this.meta, savedAt: new Date().toISOString(), entries: this.size }, entries: this.entries }, null, 2);
    // Keys are request hashes (hex), which can hold 12 digits in a row: only what was recorded is scanned.
    const found = scanSensitive(JSON.stringify({ meta: this.meta, answers: Object.values(this.entries) }));
    if (found.length && !allowSensitive) {
      const error = new Error(`Cassette not saved: ${found.length} value(s) look like personal data (${[...new Set(found.map(item => item.name))].join(', ')}).`);
      error.code = 'CASSETTE_SENSITIVE';
      throw error;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  }
}

module.exports = { Cassette, keyOf, scanSensitive, stable };
