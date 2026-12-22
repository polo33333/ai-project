'use strict';

// Types of the single model gateway (docs/harness-upgrade/04-proposed-architecture.md §A).
// Phase 2 only: shapes and constructors, used by llm/messages.js and the tests. Nothing in the
// server calls this yet; the gateway itself (llm/index.js) came in Phase 3.
//
// A message is a role and an ordered list of parts. Provider-specific data that must go back
// to the same provider unchanged (Gemini thoughtSignature, Responses API items) is an "opaque"
// part, so no adapter has to know another adapter's fields.

/**
 * @typedef {'system'|'user'|'assistant'|'tool'} Role
 *
 * @typedef {{type:'text', text:string}} TextPart
 * @typedef {{type:'image', mime:string, data:string}} ImagePart            data: base64
 * @typedef {{type:'tool_call', id:string, name:string, args:object, argsText?:string}} ToolCallPart
 *   argsText: the arguments exactly as the model wrote them, when they are not valid JSON
 * @typedef {{type:'tool_result', callId:string, name:string, content:any, isError?:boolean}} ToolResultPart
 * @typedef {{type:'reasoning', text?:string, signature?:string, source?:string}} ReasoningPart
 *   source: the field it came from ('reasoning_content', 'thinking'), to send it back the same way
 * @typedef {{type:'opaque', provider:string, kind:string, data:any}} OpaquePart
 *   kind: 'gemini_parts' | 'responses_items' | ...; only the adapter named by provider reads it
 * @typedef {TextPart|ImagePart|ToolCallPart|ToolResultPart|ReasoningPart|OpaquePart} Part
 *
 * @typedef {Object} Message
 * @property {Role} role
 * @property {Part[]} parts
 * @property {object} [meta]   harness data that is not sent to a model (e.g. backendGenerated)
 * @property {object} [legacy] what llm/messages.js needs to rebuild the old message exactly
 *
 * @typedef {Object} ToolSpecLite
 * @property {string} name
 * @property {string} [description]
 * @property {object} parameters   JSON schema
 *
 * @typedef {Object} LlmRequest
 * @property {string} purpose      a key of llm/purposes.js PURPOSES
 * @property {Message[]} messages
 * @property {Array<{id:string, text:string, stable?:boolean}>} [system]   stable = cacheable prefix
 * @property {ToolSpecLite[]} [tools]
 * @property {'auto'|'none'|'required'|{name:string}} [toolChoice]
 * @property {{name:string, schema:object, mode?:'auto'|'native'|'tool'|'prompted', strict?:boolean}} [output]
 * @property {'off'|'low'|'medium'|'high'|'auto'} [reasoning]
 * @property {number} [maxOutputTokens]
 * @property {number} [temperature]
 * @property {RouteRequest} [route]
 *
 * @typedef {Object} Usage
 * @property {number} input
 * @property {number} output
 * @property {number} reasoning
 * @property {number} cachedInput
 * @property {boolean} reported    false when the provider sent no usage and the numbers are estimates
 *
 * @typedef {Object} LlmResponse
 * @property {Part[]} parts
 * @property {string} text
 * @property {Array<{id:string, name:string, args:object}>} toolCalls
 * @property {any} [output]        the object validated against request.output.schema
 * @property {FinishReason} finishReason
 * @property {Usage} usage
 * @property {{queueMs:number, ttftMs:number|null, totalMs:number}} timings
 * @property {{providerId:string, model:string, profileFingerprint:string, tier:'T1'|'T2'|'T3'}} model
 * @property {{outputMode?:string, toolMode?:string, repairs:number}} strategy
 * @property {Array<{providerId:string, model:string, errorClass?:ErrorClass, ms:number}>} attempts
 *
 * @typedef {{type:'start', model:string}
 *   | {type:'text_delta', text:string}
 *   | {type:'reasoning_delta', text:string}
 *   | {type:'tool_call_start', id:string, name:string}
 *   | {type:'tool_call_delta', id:string, argsText:string}
 *   | {type:'tool_call_end', id:string, args:object}
 *   | {type:'usage', usage:Usage}
 *   | {type:'finish', finishReason:FinishReason}
 *   | {type:'error', error:ProviderError}} LlmEvent
 *
 * @typedef {'stop'|'length'|'tool_calls'|'content_filter'|'error'} FinishReason
 *
 * @typedef {Object} ProviderError   (thrown as an Error carrying these fields; llm/errors.js, Phase 3)
 * @property {ErrorClass} class
 * @property {number|null} status
 * @property {string|null} code
 * @property {number|null} retryAfterMs
 * @property {boolean} responseStarted  text already reached the user: never retried or rerouted
 * @property {boolean} replaySafe
 * @property {string} providerId
 * @property {string} model
 *
 * @typedef {Object} ModelProfile
 * @property {string} id                       `${providerId}:${model}`
 * @property {string} family
 * @property {'local'|'private'|'cloud'} deployment   where it runs, set apart from its protocol
 * @property {'openai_chat'|'openai_responses'|'gemini'|'anthropic'|'ollama'} protocol
 * @property {number} contextWindow
 * @property {number} maxOutputTokens
 * @property {{native:boolean, parallel:boolean, forcedChoice:boolean, reliability:number|null}} tools
 * @property {{constrained:'none'|'json_object'|'json_schema'|'grammar', reliability:number|null}} structured
 * @property {{supported:boolean, control:'none'|'toggle'|'effort'|'budget', tags:[string,string]|null}} reasoning
 * @property {{text:boolean, toolCalls:boolean}} streaming
 * @property {boolean} vision
 * @property {{charsPerToken:number, samples:number}} tokenizer
 * @property {{concurrency:number}} limits
 * @property {'T1'|'T2'|'T3'} tier
 * @property {Record<string,'default'|'family'|'detected'|'measured'|'admin'>} sources
 * @property {string} fingerprint
 *
 * @typedef {Object} RouteRequest
 * @property {string} purpose
 * @property {{output?:boolean, tools?:boolean, vision?:boolean, minContext:number, minTier?:'T1'|'T2'|'T3'}} needs
 * @property {{allowed:Array<'local'|'private'|'cloud'>}} dataPolicy
 * @property {{providerId:string, model?:string, locked:boolean}|null} userChoice
 * @property {'quality'|'balanced'|'economy'} profile
 * @property {{remainingMs:number, remainingCost:number|null}} limits
 *
 * @typedef {Object} RouteDecision
 * @property {Array<{providerId:string, model:string}>} chain   first = primary, then fallbacks
 * @property {Array<{providerId:string, model:string, excludedBy:string}>} excluded
 * @property {string} reason
 */

const ROLES = Object.freeze(['system', 'user', 'assistant', 'tool']);
const PART_TYPES = Object.freeze(['text', 'image', 'tool_call', 'tool_result', 'reasoning', 'opaque']);
const FINISH_REASONS = Object.freeze(['stop', 'length', 'tool_calls', 'content_filter', 'error']);
// 04 §H.1. What each class allows (retry, reroute, breaker) lives in llm/errors.js (Phase 3).
const ERROR_CLASSES = Object.freeze(['rate_limit', 'overloaded', 'timeout', 'network', 'auth', 'quota',
  'invalid_request', 'context_overflow', 'content_filter', 'output_invalid', 'cancelled']);
/** @typedef {'rate_limit'|'overloaded'|'timeout'|'network'|'auth'|'quota'|'invalid_request'|'context_overflow'|'content_filter'|'output_invalid'|'cancelled'} ErrorClass */

const invalid = (message, value) => Object.assign(new TypeError(`LLM_TYPE_INVALID: ${message}`), { code: 'LLM_TYPE_INVALID', value });
const text = value => ({ type: 'text', text: String(value ?? '') });
function image(mime, data) {
  if (!mime || typeof data !== 'string') throw invalid('image needs a mime type and base64 data');
  return { type: 'image', mime: String(mime), data };
}
function toolCall(id, name, args = {}, argsText) {
  if (!id || !name) throw invalid('tool_call needs an id and a name', { id, name });
  return { type: 'tool_call', id: String(id), name: String(name), args: args && typeof args === 'object' ? args : {}, ...(argsText !== undefined ? { argsText: String(argsText) } : {}) };
}
function toolResult(callId, name, content, isError) {
  if (!callId) throw invalid('tool_result needs the id of its call', { name });
  return { type: 'tool_result', callId: String(callId), name: String(name || ''), content, ...(isError ? { isError: true } : {}) };
}
const reasoning = ({ text: value, signature, source } = {}) => ({ type: 'reasoning',
  ...(value !== undefined ? { text: String(value) } : {}), ...(signature ? { signature: String(signature) } : {}), ...(source ? { source: String(source) } : {}) });
function opaque(provider, kind, data) {
  if (!provider || !kind) throw invalid('opaque part needs a provider and a kind');
  return { type: 'opaque', provider: String(provider), kind: String(kind), data };
}

function assertPart(part) {
  if (!part || !PART_TYPES.includes(part.type)) throw invalid(`unknown part type ${part?.type}`, part);
  if (part.type === 'text' && typeof part.text !== 'string') throw invalid('text part without text', part);
  if (part.type === 'tool_call' && (!part.id || !part.name || typeof part.args !== 'object' || part.args === null)) throw invalid('tool_call part incomplete', part);
  if (part.type === 'tool_result' && !part.callId) throw invalid('tool_result part without callId', part);
  if (part.type === 'image' && (!part.mime || typeof part.data !== 'string')) throw invalid('image part incomplete', part);
  if (part.type === 'opaque' && (!part.provider || !part.kind)) throw invalid('opaque part incomplete', part);
  return part;
}

function message(role, parts = [], extra = {}) {
  if (!ROLES.includes(role)) throw invalid(`unknown role ${role}`);
  if (!Array.isArray(parts)) throw invalid('parts must be an array');
  parts.forEach(assertPart);
  // Only tool messages carry results; only assistant messages carry calls.
  if (role !== 'tool' && parts.some(part => part.type === 'tool_result')) throw invalid(`${role} message with a tool_result`);
  if (role !== 'assistant' && parts.some(part => part.type === 'tool_call')) throw invalid(`${role} message with a tool_call`);
  return { role, parts, ...(extra.meta && Object.keys(extra.meta).length ? { meta: extra.meta } : {}),
    ...(extra.legacy && Object.keys(extra.legacy).length ? { legacy: extra.legacy } : {}) };
}

const textOf = msg => (msg?.parts || []).filter(part => part.type === 'text').map(part => part.text).join('');
const toolCallsOf = msg => (msg?.parts || []).filter(part => part.type === 'tool_call').map(({ id, name, args }) => ({ id, name, args }));

module.exports = { ROLES, PART_TYPES, FINISH_REASONS, ERROR_CLASSES, parts: { text, image, toolCall, toolResult, reasoning, opaque },
  message, assertPart, textOf, toolCallsOf };
