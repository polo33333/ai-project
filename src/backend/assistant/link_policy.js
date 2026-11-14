'use strict';

// Web links in an answer are clickable only when the same address appears in what the
// request was given: the question, web results, cited passages, tool results. Text read
// from a document, file or tool can ask the model to write a link that carries data in
// its address; such a link is new, so it is shown as plain code instead of a link.
// Download paths of this application (/api/exports/...) are relative and not affected.
const ADDRESS = /https?:\/\/[^\s<>()`"'\]\\]+/gi;
const bare = url => url.replace(/[.,!?;:]+$/, '');
const keyOf = url => bare(url).replace(/\/$/, '');

function addresses(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  return (text.match(ADDRESS) || []).map(keyOf);
}

// sources: strings, objects, or functions returning them (evaluated only when the answer has a link).
function restrictLinks(text, sources = []) {
  const reply = String(text || '');
  if (!/https?:\/\//i.test(reply)) return { text: reply, blocked: [] };
  const known = new Set();
  for (const source of sources) {
    let value;
    try { value = typeof source === 'function' ? source() : source; } catch { continue; }
    for (const address of addresses(value)) known.add(address);
  }
  const blocked = [];
  const plain = url => { blocked.push(url); return `\`${url}\``; };
  const result = reply
    .replace(/\[([^\]]+)\]\(\s*(https?:\/\/[^)\s]+)\s*\)/gi, (whole, label, url) => known.has(keyOf(url)) ? whole : `${label} (${plain(url)})`)
    .replace(/(```[\s\S]*?```|`[^`\n]*`)|https?:\/\/[^\s<>()`"'\]\\]+/gi, (whole, code) => {
      if (code) return code;
      const url = bare(whole);
      return known.has(keyOf(url)) ? whole : `${plain(url)}${whole.slice(url.length)}`;
    });
  return { text: result, blocked };
}

module.exports = { restrictLinks, addresses };
