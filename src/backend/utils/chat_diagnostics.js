'use strict';

// Persist decisions, not prompts, SQL literals, tool rows or provider credentials.
function buildChatDiagnostics(trace) {
  if (!trace) return null;
  const plan = trace.training?.plan || {};
  const routing = trace.workflowRouting;
  return {
    iterations: trace.iterations,
    completionStatus: trace.completionStatus,
    streaming:trace.streaming?{...trace.streaming}:null,
    requestTime: plan.requestTime ? { today: plan.requestTime.today, timezone: plan.requestTime.timezone,
      resolvedAt: plan.requestTime.resolvedAt, relative: plan.requestTime.relative,
      horizonDays: plan.requestTime.horizonDays, horizonSource: plan.requestTime.horizonSource,
      needsHorizon: plan.requestTime.needsHorizon } : null,
    contractAssessment: trace.contractAssessment ? {
      complete: trace.contractAssessment.complete,
      fields: (trace.contractAssessment.fields || []).map(field => ({ name: field.name, status: field.status })),
      failures: trace.contractAssessment.failures || []
    } : null,
    requestContract: trace.requestContract ? {
      operation: trace.requestContract.operation,
      criteriaCount: trace.requestContract.attributes?.length || 0,
      unresolvedCount: trace.requestContract.completeness?.unresolved?.length || 0,
      unresolvedReasons: [...new Set((trace.requestContract.completeness?.unresolved || []).map(item => item.reason))],
      metadataAvailable: trace.requestContract.completeness?.metadataAvailable
    } : null,
    harness: trace.harness,
    pipeline: trace.pipeline || null,
    v2Attempt: trace.v2Attempt || null,
    v2Contract: plan.v2?.contract || null,
    executionBudget: trace.executionBudget,
    stopReason: trace.stopReason,
    workflowRouting: routing ? {
      requestId: routing.requestId, routingMode: routing.routingMode, decisionSource: routing.decisionSource,
      routingModel: routing.routingModel, chatModel: routing.chatModel, escalated: routing.escalated,
      escalationReason: routing.escalationReason, route: routing.route, workflowId: routing.workflowId,
      inputDisposition: routing.inputDisposition, skippedReason: routing.skippedReason, errorCode: routing.errorCode,
      latencyMs: routing.latencyMs, chatFallbackReason: routing.chatFallbackReason, quickReplyKind: routing.quickReplyKind,
      retrieval: routing.retrieval || null, flow: routing.flow,
      stages: (routing.stages || []).map(stage => ({ decisionSource: stage.decisionSource, model: stage.model,
        status: stage.status, stage: stage.stage, flow: stage.flow, calls: stage.calls, httpRequests: stage.httpRequests, decisionEvaluations: stage.decisionEvaluations,
        inputTokens: stage.inputTokens, outputTokens: stage.outputTokens, totalTokens: stage.totalTokens,
        latencyMs: stage.latencyMs, errorCode: stage.errorCode, decisionScores: stage.decisionScores }))
    } : null,
    plan: { table: plan.table, intent: plan.intent, unfilteredList: plan.unfilteredList,
      requiredColumns: plan.requiredColumns, schemaColumns: plan.schemaColumns, outputs: plan.outputs,
      operation: plan.conversationState?.operation, requestedAttributes: plan.conversationState?.requestedAttributes },
    sqlEvaluations: (trace.training?.sqlEvaluations || []).slice(-20).map(item => ({ valid: item.valid, violations: item.violations })),
    sqlEvidence: (trace.sqlEvidence || []).slice(-20).map(item => ({ index: item.index, toolName: item.toolName,
      accepted: item.assessment.accepted, failures: item.assessment.failures })),
    responseEvaluation: trace.training?.responseEvaluation,
    skill: trace.skill ? {
      enabled: trace.skill.enabled, fewShotEnabled: trace.skill.fewShotEnabled,
      matched: trace.skill.matched, status: trace.skill.status,
      skillId: trace.skill.skillId, skillVersion: trace.skill.skillVersion,
      reason: trace.skill.reason, missingInputs: trace.skill.missingInputs,
      exampleCount: trace.skill.exampleCount, injected: trace.skill.injected
    } : null,
    steps: (trace.steps || []).slice(-50).map(step => ({ type: step.type, iteration: step.iteration, toolName: step.toolName, success: step.success,
      ...(step.type === 'PROVIDER_ERROR' ? { status: step.status, error: step.error } : {}),
      ...(step.type === 'CHART_OUTPUT_FAILED' ? { code: step.code } : {}),
      // Why a v2 contract was refused or the pipeline fell back: the code and a short reason.
      ...(['V2_CONTRACT_REJECTED', 'V2_FALLBACK'].includes(step.type) ? { code: step.code, detail: step.detail, ...(step.details ? { details: step.details } : {}), ...(step.received ? { received: step.received } : {}), ...(step.roots ? { roots: step.roots } : {}) } : {}),
      // What a follow-up kept of the last request, and a plan that was kept when only one point of it was sent back.
      ...(step.type === 'V2_CONTEXT' ? { uses: (step.uses || []).map(({ n, use, applied, unplaced }) => ({ n, use, applied, ...(unplaced ? { unplaced } : {}) })) } : {}),
      ...(step.type === 'V2_PLAN_KEPT' ? { roots: step.roots } : {}),
      ...(['WORKFLOW_PREFERENCE_REVIEWED','WORKFLOW_PREFERENCE_UNAVAILABLE'].includes(step.type)
        ? { selectedTemplateId: step.selectedTemplateId, code: step.code } : {}),
      ...(step.type === 'CONTEXT_COMPACTED' ? { stage: step.stage, beforeTokensEstimated: step.beforeTokensEstimated,
        afterTokensEstimated: step.afterTokensEstimated, changes: step.changes } : {}),
      ...(step.type==='INVALID_ARGUMENTS'?{validationErrors:step.validationErrors}:{}),
      ...(step.type==='ANSWER_STREAM_POLICY'?{eligible:step.eligible,reason:step.reason,toolCount:step.toolCount}:{}),
      ...(step.type==='SEMANTIC_INTENT_REVIEWED'?{operation:step.operation,attributes:step.attributes}:{}),
      ...(step.type==='SQL_EVIDENCE_ASSESSED'?{accepted:step.accepted}:{}),
      ...(step.type==='V2_COMPILED'?{operation:step.operation,metrics:(step.metrics||[]).map(metric=>metric.id)}:{}),
      ...(step.type==='V2_EXAMPLES'?{ids:step.ids}:{}),
      ...(step.type==='V2_DOCUMENTS'?{found:step.found,retrieval:step.retrieval||null}:{}),
      ...(step.type==='RAG_CLAIMS_CHECKED'?{checkedFacts:step.checkedFacts,unsupported:step.unsupported}:{}),
      ...(step.type==='RAG_DOCUMENT_BLOCKED'?{documentIds:step.documentIds,score:step.score,answered:step.answered}:{}),
      ...(step.type==='ROUTING_DECISION'?{gate:step.gate,signal:step.signal,modelKind:step.modelKind,final:step.final,override:step.override,conflict:step.conflict}:{}),
      ...(step.type==='V2_ROOT_FROM_METRIC'?{root:step.root}:{}),
      ...(step.type==='TEMPORAL_SQL_ASSESSED'?{accepted:step.accepted}:{}),
      ...(step.type==='FOLLOWUP_SCOPE_PROJECTED'?{count:step.count}:{}),
      ...(step.type==='FOLLOWUP_SCOPE_REJECTED'?{code:step.code}:{}),
      ...(step.type==='GROUP_EXPORT_COMPLETED'?{count:step.count}:{}),
      ...(step.type==='RESULT_GROUPING_BOUND'?{fields:step.fields}:{}),
      ...(['MEMORY_RESOLVED', 'MEMORY_RESOLUTION_REJECTED', 'MEMORY_RESOLUTION_UNAVAILABLE'].includes(step.type)
        ? { code: step.code, relation: step.relation, operation: step.operation, cardinality: step.cardinality, dataUse: step.dataUse,
          selectedIds: step.selectedIds, repairAttempt: step.repairAttempt, validationErrors: step.validationErrors,
          ...(step.scopeAction !== undefined ? { scopeAction: step.scopeAction, scopePreserved: step.scopePreserved } : {}) } : {}),
      ...(step.failures ? { failures: step.failures } : {}),
      ...(step.type === 'MODEL_USAGE' ? { stage: step.stage, repairAttempt: step.repairAttempt, providerId: step.providerId,
        model: step.model, durationMs: step.durationMs, calls: step.calls, inputTokens: step.inputTokens,
        outputTokens: step.outputTokens, cachedInputTokens: step.cachedInputTokens, reasoningTokens: step.reasoningTokens, totalTokens: step.totalTokens, inputTokensEstimated: step.inputTokensEstimated,
        usageAvailable: step.usageAvailable, messageTokensEstimated: step.messageTokensEstimated,
        toolDefinitionsTokensEstimated: step.toolDefinitionsTokensEstimated, toolResultTokensEstimated: step.toolResultTokensEstimated,
        contextFootprint: step.contextFootprint, ttftMs: step.ttftMs, queueMs: step.queueMs, tier: step.tier, profileFingerprint: step.profileFingerprint } : {}),
      // Phase 6: retries, model changes, the fallback chain and the output/tool mode of a call.
      ...(['PROVIDER_RETRY', 'PROVIDER_GAVE_UP'].includes(step.type) ? { stage: step.stage, providerId: step.providerId, errorClass: step.errorClass, status: step.status,
        attempt: step.attempt, waitMs: step.waitMs, reason: step.reason, code: step.code, policy: step.policy } : {}),
      ...(step.type === 'ROUTE_CHAIN' ? { mode: step.mode, chain: step.chain, group: step.group } : {}),
      ...(['STRUCTURED_OUTPUT', 'TOOL_MODE'].includes(step.type) ? { stage: step.stage, providerId: step.providerId, mode: step.mode } : {}),
      ...(step.type === 'V2_CONTRACT_CACHE' ? { hit: step.hit } : {}) }))
  };
}

module.exports = { buildChatDiagnostics };
