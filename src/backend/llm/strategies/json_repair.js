'use strict';

// Syntax-only repair of JSON a model wrote (04 §A.5 step 2). It never guesses content: it
// removes comments and trailing commas, turns single quotes and Python literals into JSON,
// quotes bare keys, escapes raw line breaks inside strings, and closes what a cut-off answer
// left open (string, brackets; a key left without a value gets null). Anything else is left
// for JSON.parse to refuse. Returns { text, changes }.

const WORDS = { True: 'true', False: 'false', None: 'null', true: 'true', false: 'false', null: 'null' };

function lastSignificant(out) {
  for (let index = out.length - 1; index >= 0; index--) if (!/\s/.test(out[index])) return { char: out[index], index };
  return { char: '', index: -1 };
}

function dropTrailingComma(out, changes) {
  const last = lastSignificant(out);
  if (last.char === ',') { changes.add('trailing_comma'); return out.slice(0, last.index) + out.slice(last.index + 1); }
  return out;
}

function repair(source) {
  const src = String(source ?? '').replace(/^\uFEFF/, '');
  const changes = new Set();
  const stack = [];
  let out = '', index = 0, quote = null;
  while (index < src.length) {
    const c = src[index];
    if (quote) {
      if (c === '\\') {
        if (index + 1 >= src.length) { index++; continue; }
        const next = src[index + 1];
        // \' is not a JSON escape: inside a single-quoted string it is just a quote.
        out += next === "'" ? "'" : c + next;
        index += 2;
        continue;
      }
      if (c === quote) { out += '"'; quote = null; index++; continue; }
      if (c === '"') { out += '\\"'; index++; continue; }
      if (c === '\n' || c === '\r' || c === '\t') { out += c === '\n' ? '\\n' : c === '\r' ? '\\r' : '\\t'; changes.add('control_in_string'); index++; continue; }
      out += c; index++; continue;
    }
    if (c === '"' || c === "'") { if (c === "'") changes.add('single_quotes'); quote = c; out += '"'; index++; continue; }
    if (c === '/' && src[index + 1] === '/') { const end = src.indexOf('\n', index); index = end < 0 ? src.length : end; changes.add('comment'); continue; }
    if (c === '/' && src[index + 1] === '*') { const end = src.indexOf('*/', index + 2); index = end < 0 ? src.length : end + 2; changes.add('comment'); continue; }
    if (c === '{' || c === '[') { stack.push(c); out += c; index++; continue; }
    if (c === '}' || c === ']') {
      out = dropTrailingComma(out, changes);
      const open = c === '}' ? '{' : '[';
      // A closer for an outer bracket closes the inner ones the model forgot.
      if (stack.includes(open)) {
        while (stack.length && stack.at(-1) !== open) { out += stack.pop() === '{' ? '}' : ']'; changes.add('closed_brackets'); }
        stack.pop();
        out += c;
      } else changes.add('stray_closer');
      index++;
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      const word = src.slice(index).match(/^[A-Za-z_$][\w$-]*/)[0];
      const after = src.slice(index + word.length).match(/^\s*(.)/)?.[1];
      if (stack.at(-1) === '{' && after === ':' && /[{,]$/.test(out.trimEnd())) { out += JSON.stringify(word); changes.add('bare_key'); }
      else if (WORDS[word]) { if (WORDS[word] !== word) changes.add('python_literal'); out += WORDS[word]; }
      else out += word;
      index += word.length;
      continue;
    }
    out += c; index++;
  }
  if (quote) { out += '"'; changes.add('truncated'); }
  if (stack.length) {
    changes.add('truncated');
    let last = lastSignificant(out);
    if (last.char === ',') out = out.slice(0, last.index);
    last = lastSignificant(out);
    if (last.char === ':') out += 'null';
    // A key cut off before its colon: {"a": 1, "b"
    else if (stack.at(-1) === '{' && /[{,]\s*"(?:[^"\\]|\\.)*"\s*$/.test(out)) out += ':null';
    while (stack.length) out += stack.pop() === '{' ? '}' : ']';
  }
  return { text: out, changes: [...changes] };
}

module.exports = { repair };
