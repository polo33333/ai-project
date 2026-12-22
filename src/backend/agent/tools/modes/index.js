'use strict';

// Three ways to let a model call tools (04 §E.4), for remote models (local ones keep
// local_stage_prompt.js). All three end as tool_calls on the response.
//   native       provider.supportsToolCalling and the profile says native tools
//   constrained  no native tools; the server holds JSON schemas and the adapter can send one
//   emulated     neither
const MODES = { native: require('./native'), constrained: require('./constrained'), emulated: require('./emulated') };

function chooseMode(provider, profile) {
  if (provider.supportsToolCalling && profile?.tools?.native !== false) return 'native';
  const constrained = ['json_schema', 'grammar'].includes(profile?.structured?.constrained)
    && require('../../../llm/strategies/structured_output').nativeSupported(profile.protocol);
  return constrained ? 'constrained' : 'emulated';
}

module.exports = { MODES, chooseMode, get: mode => MODES[mode] };
