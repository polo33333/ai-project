'use strict';

function decodeHtml(value = '') {
  return String(value).replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code))).replace(/\s+/g, ' ').trim();
}

function unwrapUrl(value = '') {
  try {
    const parsed = new URL(value.startsWith('//') ? `https:${value}` : value, 'https://duckduckgo.com');
    return parsed.searchParams.get('uddg') || parsed.href;
  } catch (_) { return value; }
}

function buildContextualQuery(query, history = [], contextualize = false) {
  const current = String(query || '').trim();
  if (!contextualize) return current;
  const previousUserMessage = [...(Array.isArray(history) ? history : [])]
    .reverse()
    .find(item => item?.role === 'user' && String(item.content || '').trim())?.content;
  const previous = String(previousUserMessage || '').trim();
  return previous && previous !== current ? `${previous}\n${current}` : current;
}

function getVietnamDateContext(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(now);
  const value = type => parts.find(part => part.type === type)?.value || '';
  return { year: Number(value('year')), month: Number(value('month')), day: Number(value('day')), timezone: 'Asia/Ho_Chi_Minh' };
}

function getTemporalGrounding(query, now = new Date()) {
  const current = getVietnamDateContext(now);
  const text = String(query || '');
  const normalized = text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').toLowerCase();
  const relativeYear = /\bnam nay\b/.test(normalized);
  const relativeMonth = /\bthang nay\b/.test(normalized);
  const relativeDay = /\b(?:hom nay|h nay|hnay)\b/.test(normalized);
  return { ...current, relativeYear, relativeMonth, relativeDay, required: relativeYear || relativeMonth || relativeDay };
}

function groundTemporalQuery(query, grounding) {
  if (!grounding?.required) return String(query || '').trim();
  let result = String(query || '').trim();
  if (grounding.relativeYear) result = result.replace(/năm nay/giu, `năm ${grounding.year}`);
  if (grounding.relativeMonth) result = result.replace(/tháng này/giu, `tháng ${grounding.month} năm ${grounding.year}`);
  if (grounding.relativeDay) {
    const date = `${String(grounding.day).padStart(2, '0')}/${String(grounding.month).padStart(2, '0')}/${grounding.year}`;
    result = result.replace(/(?:hôm nay|h nay|hnay)/giu, `ngày ${date}`);
  }
  return result;
}

function rankResultsForTemporalGrounding(results = [], grounding = {}) {
  if (!grounding?.required || !grounding.year) return results;
  const target = String(grounding.year);
  const score = item => {
    const text = `${item?.title || ''} ${item?.snippet || ''}`;
    if (new RegExp(`\\b${target}\\b`).test(text)) return 2;
    if (/\b20\d{2}\b/.test(text)) return 0;
    return 1;
  };
  return results.map((item, index) => ({ item, index, score: score(item) }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map(entry => entry.item);
}

function parseResults(html = '', limit = 5) {
  return String(html).split(/class="result\s+results_links[^\"]*"/i).slice(1).map(block => {
    const link = block.match(/class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i)
      || block.match(/href="([^"]+)"[^>]*class="result__a"[^>]*>([\s\S]*?)<\/a>/i);
    if (!link) return null;
    const snippet = block.match(/class="result__snippet"[^>]*>([\s\S]*?)<\/(?:a|div)>/i);
    return { title: decodeHtml(link[2]), url: unwrapUrl(decodeHtml(link[1])), snippet: decodeHtml(snippet?.[1] || '') };
  }).filter(item => item?.title && /^https?:\/\//i.test(item.url)).slice(0, limit);
}

async function search(query, { signal = null } = {}) {
  const endpoint = process.env.WEB_SEARCH_ENDPOINT;
  const timeoutMs = Number(process.env.WEB_SEARCH_TIMEOUT_MS || process.env.AI_DEFAULT_TIMEOUT_MS);
  const limit = Math.max(1, Math.min(10, Number(process.env.WEB_SEARCH_MAX_RESULTS) || 5));
  if (!endpoint) throw new Error('WEB_SEARCH_ENDPOINT chưa được cấu hình.');
  await require('../governance/context').refresh(`web:${new URL(endpoint).origin}`);
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) controller.abort(); else signal?.addEventListener('abort', abort, { once: true });
  const timer = Number.isFinite(timeoutMs) && timeoutMs > 0 ? setTimeout(abort, timeoutMs) : null;
  try {
    const separator = endpoint.includes('?') ? '&' : '?';
    const response = await fetch(`${endpoint}${separator}q=${encodeURIComponent(query)}`, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; KnowledgeHub/1.0)' }, signal: controller.signal
    });
    if (!response.ok) throw new Error(`Web search HTTP ${response.status}`);
    return parseResults(await response.text(), limit);
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

// ── Reading result pages ────────────────────────────────────────────────────────────
// A search snippet is one or two sentences; the answer is usually in the page. The first
// results are fetched and reduced to text. The address comes from the search engine, so it
// is checked before every request and after every redirect: only public http(s) hosts, never
// this machine or the internal network.
function privateAddress(address) {
  const value = String(address || '').toLowerCase().replace(/^\[|\]$/g, '');
  const mapped = value.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)?.[1];
  const v4 = (mapped || value).match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) {
    const [a, b] = v4.slice(1).map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19));
  }
  if (!value.includes(':')) return true; // not an address at all
  return value === '::' || value === '::1' || /^f[cd]/.test(value) || /^fe[89ab]/.test(value) || /^ff/.test(value) || value.startsWith('::ffff:') || value.startsWith('64:ff9b:');
}

async function publicUrl(value, lookup = require('node:dns').promises.lookup) {
  let url;
  try { url = new URL(value); } catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
  if (url.port && !['80', '443'].includes(url.port)) return null;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || /\.(?:localhost|local|internal|lan|home|corp)$/i.test(host)) return null;
  if (require('node:net').isIP(host)) return privateAddress(host) ? null : url;
  try {
    const addresses = await lookup(host, { all: true });
    if (!addresses.length || addresses.some(item => privateAddress(item.address))) return null;
  } catch { return null; }
  return url;
}

function pageText(html = '', maxChars = 3000) {
  const body = String(html).replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|nav|header|footer|form|iframe|template)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<\/(?:p|div|li|tr|h[1-6]|section|article|br)\s*>|<br\s*\/?>/gi, '\n')
    // Inline markup sits inside words and sentences: removing it must not add spaces.
    .replace(/<\/?(?:b|i|em|strong|span|a|u|small|sup|sub|mark|code|font)\b[^>]*>/gi, '');
  const text = body.split('\n').map(line => decodeHtml(line)).filter(line => line.length > 1).join('\n');
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
}

async function readPage(address, { signal = null, maxChars = 3000, maxBytes = 400000, fetchImpl = fetch, lookup } = {}) {
  let url = await publicUrl(address, lookup);
  for (let hop = 0; url && hop < 4; hop++) {
    const response = await fetchImpl(url.href, { redirect: 'manual', signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; KnowledgeHub/1.0)', Accept: 'text/html,text/plain;q=0.9' } });
    if (response.status >= 300 && response.status < 400) {
      const next = response.headers.get('location');
      url = next ? await publicUrl(new URL(next, url).href, lookup) : null;
      continue;
    }
    if (!response.ok || !/^text\/(?:html|plain)\b/i.test(response.headers.get('content-type') || '')) return '';
    // Stop reading once the size limit is reached; a page can be arbitrarily large.
    const reader = response.body?.getReader?.();
    if (!reader) return pageText((await response.text()).slice(0, maxBytes), maxChars);
    const chunks = []; let size = 0;
    while (size < maxBytes) { const { done, value } = await reader.read(); if (done) break; chunks.push(value); size += value.length; }
    reader.cancel().catch(() => {});
    return pageText(new TextDecoder('utf-8').decode(Buffer.concat(chunks).subarray(0, maxBytes)), maxChars);
  }
  return '';
}

// Adds `content` (page text) to the first results. A page that cannot be read keeps its snippet.
async function readPages(results = [], { signal = null, fetchImpl, lookup } = {}) {
  const count = Math.max(0, Math.min(5, Number(process.env.WEB_SEARCH_READ_PAGES ?? 2) || 0));
  if (!count) return results;
  const maxChars = Math.max(500, Math.min(12000, Number(process.env.WEB_SEARCH_PAGE_CHARS) || 3000));
  const timeoutMs = Math.max(1000, Math.min(15000, Number(process.env.WEB_SEARCH_PAGE_TIMEOUT_MS) || 6000));
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) controller.abort(); else signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, timeoutMs);
  try {
    const pages = await Promise.all(results.slice(0, count).map(item =>
      readPage(item.url, { signal: controller.signal, maxChars, ...(fetchImpl ? { fetchImpl } : {}), lookup }).catch(() => '')));
    return results.map((item, index) => pages[index] ? { ...item, content: pages[index] } : item);
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
}

module.exports = {
  readPages, readPage, publicUrl, privateAddress, pageText,
  search, parseResults, buildContextualQuery, getVietnamDateContext,
  getTemporalGrounding, groundTemporalQuery, rankResultsForTemporalGrounding
};
