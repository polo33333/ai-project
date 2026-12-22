'use strict';

// Checklist 5.4: a stage that offers the model exactly one tool and
// wants its arguments (conversation resolution, workflow assessment and preference,
// calculation scope, chart) goes through llm/strategies/structured_output.js: the mode follows
// the model's profile (native schema, the tool, or the schema in the prompt), the answer is
// checked with Ajv against the tool's own schema and sent back once with the errors. The
// result comes back as that tool call, so the stage code reads it as before and keeps its own
// checks. Local models keep their own structured path (local_stage_prompt.js).

const { STAGES, PURPOSES } = require('../../llm/purposes');

// The contract stages (v2_contract*) stay out: live B6R 20/12 on Gemini, the contract through this
// path lost the grouping of "which X has the most" in 2 of 24 cases (16/24 against 18/24); with
// the contract sent as before, the 4 "most" cases passed 4/4. The contract keeps its own tool call
// and repair round with catalog hints (contract_pipeline.js).
const CONTRACT_STAGE = /^v2_contract/;
const applies = (stage, definitions, local) => !local
  && !CONTRACT_STAGE.test(String(stage || '')) && definitions.length === 1 && Boolean(definitions[0]?.function?.parameters)
  && ['tool', 'contract'].includes(PURPOSES[STAGES[stage]?.purpose]?.output);

// Kept for a caller that sends a contract stage anyway: its own repair round, no second one here.
const repairsFor = stage => (CONTRACT_STAGE.test(stage) ? 0 : 1);

async function call({ dispatch, provider, messages, definition, stage, signal, options }) {
  const fn = definition.function;
  const usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 0, calls: 0 };
  let reported = false;
  const counted = async (...args) => {
    const response = await dispatch(...args);
    usage.calls += Math.max(1, Number(response?.usage?.calls) || 1);
    if (response?.usage) {
      reported = true;
      for (const key of ['inputTokens', 'outputTokens', 'cachedInputTokens', 'reasoningTokens', 'totalTokens']) usage[key] += Number(response.usage[key]) || 0;
    }
    return response;
  };
  const result = await require('../../llm/strategies/structured_output').generate({ dispatch: counted, provider, messages, schema: fn.parameters,
    name: fn.name, description: fn.description, repairs: repairsFor(stage), signal, options });
  const merged = reported ? usage : (usage.calls > 1 ? { calls: usage.calls } : result.response?.usage);
  const strategy = { mode: result.strategy.mode, tried: result.strategy.tried, repairs: result.strategy.repairs, calls: result.strategy.calls,
    source: result.strategy.source, repaired: result.strategy.repaired, fallbackReason: result.strategy.fallbackReason, ok: result.ok,
    ...(result.strategy.refusal ? { refusal: result.strategy.refusal } : {}), ...(result.strategy.skipped ? { skipped: result.strategy.skipped } : {}) };
  // A failed answer goes to the stage as the model gave it: its own checks decide, as today.
  if (!result.ok) return { ...result.response, usage: merged, structuredStrategy: strategy };
  return { ...result.response, content: '', usage: merged, structuredStrategy: strategy,
    tool_calls: [{ id: `structured-${fn.name}`, type: 'function', function: { name: fn.name, arguments: JSON.stringify(result.value) } }] };
}

module.exports = { applies, call, repairsFor };
