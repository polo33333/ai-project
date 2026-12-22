'use strict';

// GuardedAgentHarness runs one request through named steps (./steps) on the runtime executor
// (agent/runtime/strategies/contract.js): prepare -> contract pipeline (v2) -> direct list ->
// memory resolution -> agent loop -> outputs -> finalize. Each step reads and updates the shared
// request state built by prepare.
const { createProviderBudget, boundedCall, wireMessages } = require('./steps/common');
const { prepare } = require('./steps/prepare');
const { createDispatch } = require('./steps/dispatch');
const { installWorkflowAssessment } = require('./steps/workflow_assessment');

class GuardedAgentHarness {
  constructor({ toolManager, maxIterations = 10, dispatch, maxRepairs } = {}) {
    this.toolManager = toolManager;
    this.maxIterations = maxIterations;
    this.dispatch = dispatch;
    this.maxRepairs = Math.max(0, Number(maxRepairs ?? process.env.AI_PROVIDER_MAX_REPAIRS ?? 2) || 0);
  }

  async run(input = {}) {
    const s = await prepare(this, input);
    try { return await this.runPrepared(s); }
    finally {
      // OTEL_EXPORTER=otlp: the request's spans go to the collector (observability/exporters/otlp.js);
      // off by default, and then the exporter is not even loaded.
      if (process.env.OTEL_EXPORTER === 'otlp') require('../../observability/exporters/otlp').exportTrace(s.trace, { requestId: require('../../governance/context').current()?.requestId || null });
    }
  }

  async runPrepared(s) {
    s.dispatch = createDispatch(s);
    installWorkflowAssessment(s);
    return (await require('../runtime/strategies/contract').runContract(s)).result;
  }
}

module.exports = GuardedAgentHarness;
module.exports.createProviderBudget = createProviderBudget;
module.exports.boundedCall = boundedCall;
module.exports.wireMessages = wireMessages;
