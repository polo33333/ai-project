'use strict';
// Personal identifiers never leave the server for a remote model. Before a call to a provider
// that is not local, phone numbers, citizen ID numbers (CCCD/CMND) and coordinates in every message (the
// question, previous results, rows for the commentary, tool results of the agent loop) become
// stable placeholders such as [PHONE_1] or [IDNO_2]. The placeholders in the answer, its streamed
// text and its tool calls (an SQL filter on a phone number) are turned back into the real values,
// so the user and the database see the originals and the provider never does.
//
// One vault per request (the governance scope): the same value gets the same placeholder in
// every call of that request, so a repair round or a follow-up call can still name it.
const { isLocalProvider } = require('../agent/harness/provider_classifier');

const KINDS = { PHONE: 'PHONE', IDNO: 'IDNO', COORD: 'COORD' };
const SEP = '[ .-]?';
const EDGE_BEFORE = '(?<![\\p{L}\\p{N}_.,/+])';
const EDGE_AFTER = '(?![\\p{L}\\p{N}_])';
// Mobile 0[35789]x xxx xxxx and landline 02xx xxxx xxx, with +84 / 84 instead of the leading 0;
// digits may be grouped by spaces, dots or dashes.
const PHONE = new RegExp(`${EDGE_BEFORE}(?:\\+84${SEP}|84${SEP}|0)(?:[35789](?:${SEP}\\d){8}|2(?:${SEP}\\d){9})${EDGE_AFTER}`, 'gu');
// CCCD: 12 digits, always starting with a province code 0xx.
const CCCD = new RegExp(`${EDGE_BEFORE}0\\d{11}${EDGE_AFTER}`, 'gu');
// CMND (9 digits) or a CCCD without its leading 0 is told from an amount by its context: named
// right before it, or a whole quoted text value (a JSON cell; amounts are JSON numbers).
const NAMED_ID = /((?:cmnd|cccd|cmt|ch[ứu]ng minh(?: nh[âa]n d[âa]n)?|c[ăa]n c[ưu][ớo]c(?: c[ôo]ng d[âa]n)?|s[ốo] (?:cmnd|cccd|gi[ấa]y t[ờo])|id\s?no)[^\p{N}\n]{0,24}?)(\d{9}|\d{12})(?![\p{L}\p{N}_])/giu;
const QUOTED_ID = /(["'])(\d{9})\1/g;
// Coordinates (sites of BTS stations, cables, offices): a decimal with at least 4 decimals inside
// the latitude (8–23.x) or longitude (102–109.x) range of Viet Nam, or any decimal stored under a
// coordinate key ("Lat", "Longitude", "KinhDo", "ViDo"...) of a JSON object.
const COORD = /(?<![\p{L}\p{N}_.])(?:(?:[89]|1\d|2[0-3])|10[2-9])\.\d{4,}(?![\p{L}\p{N}_])/gu;
const KEYED_NUMBER = /("([^"\\]{1,60})"\s*:\s*"?)(-?\d{1,3}\.\d+)/g;
const COORD_KEY = /latitude|longitude|v[iĩ]\s?đ[oộ]|kinh\s?đ[oộ]|vi_?do|kinh_?do|to[aạ]_?đ[oộ]|toa_?do|(?:^|[_\s])(?:lat|lng|lon|long)(?:$|[_\s])/i;
const CAMEL_COORD_KEY = /^(?:lat|lng|lon)(?:[A-Z_]|$)|^(?:Lat|Lng|Lon)(?:[A-Z_]|$)|[a-z0-9](?:Lat|Lng|Lon)$/;
const TOKEN = /\[?(PHONE|IDNO|COORD)_(\d{1,5})\]?/g;
// A placeholder may be cut between two streamed chunks: the tail that could still become one is held.
const PARTIAL_TAIL = /\[?(?:P|PH|PHO|PHON|PHONE|PHONE_\d{0,5}|I|ID|IDN|IDNO|IDNO_\d{0,5}|C|CO|COO|COOR|COORD|COORD_\d{0,5})$|\[$/;
const NOTE = 'Các giá trị dạng [PHONE_n] (số điện thoại), [IDNO_n] (số CCCD/CMND) và [COORD_n] (tọa độ) là mã thay cho dữ liệu nhạy cảm: '
  + 'giữ nguyên đúng mã đó khi cần nhắc tới hoặc lọc theo giá trị, không đoán, không tính toán và không viết lại giá trị gốc.';

function enabled() { return process.env.AI_PII_PSEUDONYMIZE !== 'false'; }

// Remote = anything that is not a local model on this machine.
function remote(provider = {}) {
  if (isLocalProvider(provider)) return false;
  return !/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::|\/|$)/i.test(provider.baseUrl || '');
}

function createVault() {
  const byValue = new Map(), byToken = new Map(), counters = { PHONE: 0, IDNO: 0, COORD: 0 };
  return {
    token(kind, value) {
      const key = `${kind}:${value}`;
      if (byValue.has(key)) return byValue.get(key);
      const token = `[${kind}_${++counters[kind]}]`;
      byValue.set(key, token); byToken.set(`${kind}_${counters[kind]}`, value);
      return token;
    },
    value(kind, number) { return byToken.get(`${kind}_${number}`); },
    get counts() { return { ...counters }; },
    get size() { return byToken.size; }
  };
}

function vaultForRequest() {
  const scope = require('../governance/context').current();
  if (!scope) return createVault();
  return (scope.piiVault ||= createVault());
}

function maskText(text, vault) {
  if (typeof text !== 'string' || !text || text.startsWith('data:')) return text;
  return text
    .replace(NAMED_ID, (match, label, value) => `${label}${vault.token(KINDS.IDNO, value)}`)
    .replace(CCCD, value => vault.token(KINDS.IDNO, value))
    .replace(PHONE, value => vault.token(KINDS.PHONE, value))
    .replace(QUOTED_ID, (match, quote, value) => `${quote}${vault.token(KINDS.IDNO, value)}${quote}`)
    .replace(KEYED_NUMBER, (match, head, key, value) => coordinateKey(key) ? `${head}${vault.token(KINDS.COORD, value)}` : match)
    .replace(COORD, value => vault.token(KINDS.COORD, value));
}

function coordinateKey(key) {
  return COORD_KEY.test(key) || CAMEL_COORD_KEY.test(key);
}

function restoreText(text, vault) {
  if (typeof text !== 'string' || !text || !vault.size) return text;
  return text.replace(TOKEN, (match, kind, number) => vault.value(kind, number) ?? match);
}

// Keys that hold identifiers or binary, never business text.
const KEEP = new Set(['role', 'id', 'tool_call_id', 'type', 'name', 'mimeType', 'mime_type']);
function walk(value, change, key = '') {
  if (typeof value === 'string') return KEEP.has(key) ? value : change(value);
  if (Array.isArray(value)) return value.map(item => walk(item, change, key));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, name === 'usage' ? item : walk(item, change, name)]));
}

function streamRestorer(push, vault) {
  if (typeof push !== 'function') return { push, flush() {} };
  let held = '';
  return {
    push(delta) {
      const text = held + String(delta ?? '');
      const tail = text.match(PARTIAL_TAIL)?.[0] || '';
      held = tail;
      const ready = text.slice(0, text.length - tail.length);
      if (ready) push(restoreText(ready, vault));
    },
    flush() { if (held) { const rest = held; held = ''; push(restoreText(rest, vault)); } }
  };
}

// The guard of one provider call, or null when nothing has to be hidden from that provider.
function guard(provider, { vault } = {}) {
  if (!enabled() || !remote(provider)) return null;
  const store = vault || vaultForRequest();
  let streams = [];
  return {
    vault: store,
    outgoing(messages) {
      const masked = walk(messages, text => maskText(text, store));
      // A call that carries placeholders says what they are, so the model copies them as they are.
      if (Array.isArray(masked) && /\[(?:PHONE|IDNO|COORD)_\d+\]/.test(JSON.stringify(masked))) {
        const first = masked[0];
        return first?.role === 'system' && typeof first.content === 'string'
          ? [{ ...first, content: `${first.content}\n${NOTE}` }, ...masked.slice(1)]
          : [{ role: 'system', content: NOTE }, ...masked];
      }
      return masked;
    },
    options(options = {}) {
      const answer = streamRestorer(options.onAnswer, store), reasoning = streamRestorer(options.onReasoning, store);
      streams = [answer, reasoning];
      return { ...options, ...(options.onAnswer ? { onAnswer: answer.push } : {}), ...(options.onReasoning ? { onReasoning: reasoning.push } : {}) };
    },
    incoming(response) {
      for (const stream of streams) stream.flush();
      return walk(response, text => restoreText(text, store));
    }
  };
}

// One provider call through the guard: call(messages, options) sends what the provider may see.
// The request's progress hook, when the chat page streams one (assistant/core.js).
function report(provider, vault) {
  try { require('../governance/context').current()?.reportPrivacy?.({ remote: remote(provider), enabled: enabled(), masked: vault?.size || 0, counts: vault?.counts || {} }); } catch (_) {}
}

async function run(provider, messages, options, call) {
  const privacy = guard(provider);
  if (!privacy) { report(provider, null); return call(messages, options); }
  const outgoing = privacy.outgoing(messages);
  report(provider, privacy.vault);
  const response = await call(outgoing, privacy.options(options));
  return privacy.incoming(response);
}

module.exports = { guard, run, maskText, restoreText, createVault, remote, enabled, NOTE };
