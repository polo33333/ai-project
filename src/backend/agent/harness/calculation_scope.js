'use strict';
const { normalizeAssistantResponse, parseJsonContent } = require('./tool_call_normalizer');
const schema = { type: 'object', additionalProperties: false, required: ['allowed', 'answer'], properties: {
  allowed: { type: 'boolean' }, answer: { type: 'string', maxLength: 3000 }
} };
const validate = new (require('ajv'))().compile(schema);
const pack = require('../../harness_profiles');
async function assessCalculation(dispatch, question, args, evidence = []) {
  const response = await dispatch([{ type: 'function', function: { name: 'assess_calculation',
    description: 'Check whether the requested arithmetic represents the user business question without double-counting conflicting sources.', parameters: schema } }], [
    { role: 'system', content: pack.prompt('calculation_rules') },
    { role: 'system', content: pack.prompt('calculation_evidence') },
    { role: 'user', content: JSON.stringify({ question, expression: args.expression, evidence }) }
  ], 'calculation_scope_assessment');
  let result = normalizeAssistantResponse(response).calls.find(call => call.name === 'assess_calculation')?.arguments;
  if (!result) result = parseJsonContent(response.content);
  if (!validate(result) || (!result.allowed && !result.answer.trim())) throw Object.assign(new Error('Calculation scope assessment invalid'), { code: 'CALCULATION_ASSESSMENT_INVALID' });
  return result;
}
module.exports = { assessCalculation };
