'use strict';

// JSON schema dialects (04 §A.3): what a server accepts in a schema it constrains output with.
// transform() rewrites a schema before it is sent (inlines $ref, drops what the server does not
// accept); the answer is still checked by Ajv against the ORIGINAL schema. Every change only
// loosens the schema, so a value valid under the original is valid under the sent one
// (tests/llm_profiles.test.js checks this with Ajv).

const DIALECTS = Object.freeze({
  default: { refs: true, oneOf: true, anyOf: true, pattern: true, format: true, maxEnum: Infinity, additionalProperties: true, minMax: true },
  openai: { refs: true, oneOf: false, anyOf: true, pattern: true, format: true, maxEnum: 500, additionalProperties: true, minMax: true },
  gemini: { refs: false, oneOf: false, anyOf: true, pattern: false, format: false, maxEnum: Infinity, additionalProperties: false, minMax: true },
  ollama: { refs: false, oneOf: true, anyOf: true, pattern: false, format: false, maxEnum: Infinity, additionalProperties: true, minMax: false }
});

const MIN_MAX = ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'minLength', 'maxLength', 'minItems', 'maxItems', 'multipleOf'];

function resolveRef(ref, root) {
  if (!ref.startsWith('#/')) return null;
  return ref.slice(2).split('/').reduce((node, key) => node?.[key.replace(/~1/g, '/').replace(/~0/g, '~')], root);
}

function transform(schema, dialectName = 'default') {
  const dialect = DIALECTS[dialectName] || DIALECTS.default;
  const changes = new Set();
  const walk = (node, root, seen) => {
    if (Array.isArray(node)) return node.map(item => walk(item, root, seen));
    if (!node || typeof node !== 'object') return node;
    if (node.$ref && !dialect.refs) {
      if (seen.has(node.$ref)) { changes.add('recursive $ref dropped'); return {}; }
      const target = resolveRef(node.$ref, root);
      if (!target) { changes.add('unknown $ref dropped'); return {}; }
      changes.add('$ref inlined');
      const { $ref, ...rest } = node;
      return walk({ ...target, ...rest }, root, new Set([...seen, $ref]));
    }
    const out = {};
    for (const [key, value] of Object.entries(node)) {
      if (!dialect.refs && (key === '$defs' || key === 'definitions')) { changes.add(`${key} removed`); continue; }
      if (key === 'oneOf' && !dialect.oneOf) { out.anyOf = walk(value, root, seen); changes.add('oneOf -> anyOf'); continue; }
      if (key === 'pattern' && !dialect.pattern) { changes.add('pattern dropped'); continue; }
      if (key === 'format' && !dialect.format) { changes.add('format dropped'); continue; }
      if (key === 'additionalProperties' && !dialect.additionalProperties) { changes.add('additionalProperties dropped'); continue; }
      if (MIN_MAX.includes(key) && !dialect.minMax) { changes.add(`${key} dropped`); continue; }
      if (key === 'enum' && Array.isArray(value) && value.length > dialect.maxEnum) { changes.add('long enum dropped'); continue; }
      // properties, $defs, patternProperties hold schemas under names: walk each one.
      if (['properties', 'patternProperties', '$defs', 'definitions'].includes(key) && value && typeof value === 'object') {
        out[key] = Object.fromEntries(Object.entries(value).map(([name, sub]) => [name, walk(sub, root, seen)]));
        continue;
      }
      out[key] = typeof value === 'object' ? walk(value, root, seen) : value;
    }
    return out;
  };
  const result = walk(schema, schema, new Set());
  return { schema: result, changes: [...changes].sort() };
}

module.exports = { DIALECTS, transform };
