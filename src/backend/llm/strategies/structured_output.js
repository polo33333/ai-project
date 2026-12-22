'use strict';

// One way to ask a model for JSON (04 §A.5). Modes:
//   native    the schema goes to the server (response_format / responseJsonSchema / Ollama
//             format), transformed for its dialect (profiles/schema_dialect.js)
//   tool      one tool whose parameters are the schema; the answer is its arguments
//   prompted  the schema is written into the prompt; the answer is found in the text
// 'auto' picks by the model's profile and what the adapter in use can send. After the answer:
// extract (json_extract.js, with syntax repair) → check with Ajv against the ORIGINAL schema →
// when it fails, ask again with the short list of errors, at most `repairs` times. A server that
// refuses the schema itself (invalid_request) moves native → tool → prompted.
//
// dispatch(provider, messages, tools, signal, options) is the caller's model call (the
// harness's dispatch or llm.dispatch), so governance, PII masking and budgets stay where they are.

const Ajv = require('ajv');
const { extract, DEFAULT_TAGS } = require('./json_extract');
const { transform } = require('../profiles/schema_dialect');
const { classOf } = require('../errors');

const ajv = new Ajv({ allErrors: true, strict: false });
const compiled = new Map();
function validatorFor(schema) {
  const key = JSON.stringify(schema);
  if (!compiled.has(key)) {
    if (compiled.size > 200) compiled.delete(compiled.keys().next().value);
    compiled.set(key, ajv.compile(schema));
  }
  return compiled.get(key);
}

const MODES = ['native', 'tool', 'prompted'];

// A server that refused a mode's request as built (invalid_request) refuses it again: later calls
// to the same model start at the next mode for an hour instead of paying the refusal every time.
const REFUSED_FOR_MS = 60 * 60 * 1000;
const refused = new Map();
const refusalKey = (provider, mode) => `${provider?.id || ''}|${provider?.model || ''}|${mode}`;
const wasRefused = (provider, mode, now = Date.now()) => {
  const at = refused.get(refusalKey(provider, mode));
  if (at && now - at < REFUSED_FOR_MS) return true;
  if (at) refused.delete(refusalKey(provider, mode));
  return false;
};

// The adapters (llm/adapters) send provider.responseFormat for every protocol but Anthropic.
const nativeSupported = protocol => ['gemini', 'ollama', 'openai_responses', 'openai_chat'].includes(protocol);

function chooseMode(provider, profile) {
  if (['json_schema', 'grammar'].includes(profile.structured?.constrained) && nativeSupported(profile.protocol)) return 'native';
  if (profile.tools?.native && provider.supportsToolCalling !== false) return 'tool';
  return 'prompted';
}

// Ajv errors as a short list a model can act on.
function errorList(errors = []) {
  return errors.slice(0, 8).map(error => `${error.instancePath || '/'} ${error.message}${error.params?.allowedValues ? ` (${error.params.allowedValues.slice(0, 10).join(', ')})` : ''}${error.params?.additionalProperty ? ` (${error.params.additionalProperty})` : ''}`);
}

function promptFor(schema, name) {
  return `Return exactly one JSON object for "${name}" and nothing else (no prose, no code fence). It must match this JSON Schema:\n${JSON.stringify(schema)}`;
}

function requestFor(mode, { provider, messages, schema, name, description, dialect }) {
  const sent = transform(schema, dialect).schema;
  if (mode === 'native') return { provider: { ...provider, responseFormat: sent }, messages, tools: [] };
  if (mode === 'tool') return { provider, messages, tools: [{ type: 'function', function: { name, description: description || `Return the ${name}.`, parameters: sent } }] };
  const { responseFormat, ...rest } = provider;   // eslint-disable-line no-unused-vars
  return { provider: rest, messages: [...messages, { role: 'system', content: promptFor(schema, name) }], tools: [] };
}

async function generate({ dispatch, provider, messages, schema, name = 'answer', description = '', mode = 'auto', repairs = 1, signal, options = {},
  reasoning = 'default', profile = null, want = 'object' }) {
  if (typeof dispatch !== 'function') throw new Error('structured_output: dispatch is required');
  const merged = profile || require('../profiles/registry').profileOf(provider);
  let order = mode === 'auto' ? MODES.slice(MODES.indexOf(chooseMode(provider, merged))) : [mode];
  const remembered = order.filter((item, index) => index === order.length - 1 || !wasRefused(provider, item));
  const skipped = order.filter(item => !remembered.includes(item));
  order = remembered;
  const tuned = require('./reasoning').apply(provider, options, reasoning, { protocol: merged.protocol, control: merged.reasoning?.control || 'none' });
  const validate = validatorFor(schema);
  const tags = merged.reasoning?.tags?.length === 2 ? [merged.reasoning.tags, ...DEFAULT_TAGS] : DEFAULT_TAGS;
  const strategy = { mode: null, tried: [], repairs: 0, calls: 0, source: null, repaired: false, fallbackReason: null, reasoning: tuned.applied,
    ...(skipped.length ? { skipped: skipped.map(item => `${item}_refused_before`) } : {}) };
  let lastErrors = null, response = null;
  for (const current of order) {
    strategy.mode = current;
    strategy.tried.push(current);
    let conversation = [...messages];
    for (let round = 0; round <= repairs; round++) {
      const request = requestFor(current, { provider: tuned.provider, messages: conversation, schema, name, description, dialect: merged.structured?.dialect || 'default' });
      try {
        strategy.calls++;
        response = await dispatch(request.provider, request.messages, request.tools, signal, tuned.options);
      } catch (error) {
        // The server refused the request as built (schema not accepted): try the next mode.
        if (classOf(error) === 'invalid_request' && round === 0 && current !== order.at(-1)) {
          refused.set(refusalKey(provider, current), Date.now());
          // What the server said, so a trace shows why the mode was refused.
          Object.assign(strategy, { fallbackReason: `${current}_refused`, refusal: String(error?.message || '').slice(0, 300) });
          break;
        }
        throw error;
      }
      const found = extract(response, { want, tags, toolName: current === 'tool' ? name : null });
      if (found.ok && validate(found.value)) {
        Object.assign(strategy, { source: found.source, repaired: found.repaired });
        return { ok: true, value: found.value, strategy, response };
      }
      lastErrors = found.ok ? errorList(validate.errors) : [found.error];
      if (round === repairs) break;
      strategy.repairs++;
      const said = found.ok ? JSON.stringify(found.value) : String(response?.content || '').slice(0, 4000);
      conversation = [...conversation, { role: 'assistant', content: said },
        { role: 'user', content: `That ${name} does not match the schema:\n- ${lastErrors.join('\n- ')}\nReturn the corrected JSON object only.` }];
    }
    if (!strategy.fallbackReason?.startsWith(current)) break;   // a wrong answer is not a reason to change mode
  }
  return { ok: false, errors: lastErrors, strategy, response };
}

module.exports = { generate, chooseMode, nativeSupported, errorList, promptFor, MODES, forgetRefusals: () => refused.clear() };
