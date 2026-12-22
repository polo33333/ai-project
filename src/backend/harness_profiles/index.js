'use strict';

// Prompt packs (checklist 5.5, 04 §C). A pack holds the fixed instructions of the harness
// steps; "default" holds every key. A model family may name its own pack in its profile
// (llm/profiles/families.json, promptPack): such a pack overrides only the keys it has and
// takes the rest from "default". Only "default" exists today, so every model gets the same
// prompts as before.

const crypto = require('node:crypto');

const PACKS = { default: require('./default/prompts') };

// HARNESS_PROMPT_OVERRIDES=<file.json> ({ key: text }): the offline prompt lab
// (scripts/harness_lab) runs a variant of the pack in its own benchmark process. Only keys the
// default pack has are taken; unset (always, outside the lab) nothing changes.
const OVERRIDES = (() => {
  const file = process.env.HARNESS_PROMPT_OVERRIDES;
  if (!file) return {};
  const data = JSON.parse(require('node:fs').readFileSync(file, 'utf8'));
  return Object.fromEntries(Object.entries(data).filter(([key, text]) => key in PACKS.default && typeof text === 'string'));
})();

function prompt(key, pack = 'default') {
  const value = OVERRIDES[key] ?? PACKS[pack]?.[key] ?? PACKS.default[key];
  if (typeof value !== 'string') throw Object.assign(new Error(`Unknown prompt: ${key}`), { code: 'PROMPT_UNKNOWN' });
  return value;
}

// The pack a provider's model uses: its profile's promptPack when that pack exists.
function packFor(provider) {
  try {
    const name = require('../llm/profiles/registry').profileOf(provider).promptPack;
    return PACKS[name] ? name : 'default';
  } catch { return 'default'; }
}

const hash = text => crypto.createHash('sha256').update(String(text)).digest('hex');
const hashes = (pack = 'default') => Object.fromEntries(Object.keys(PACKS.default).map(key => [key, hash(prompt(key, pack))]));

module.exports = { prompt, packFor, hash, hashes, packs: () => Object.keys(PACKS), overridden: () => Object.keys(OVERRIDES) };
