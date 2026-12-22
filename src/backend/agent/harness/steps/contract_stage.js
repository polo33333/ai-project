'use strict';

// The contract-first pipeline (HARNESS_PIPELINE=v2). Returns the run result
// when it answered; otherwise records the attempt and the agent loop continues.
const {
  providers, security, trainingService, isLocalProvider, RequestExecutionBudget, normalizeAssistantResponse, validateToolCall, getRequestPolicy, compactToolResult,
  validateCallAgainstPolicy, buildSqlRowsFallbackReply, ensureDownloadLink, resolvePlan, blockingSqlViolation, qualifiedSql,
  evaluateCompletion, stableFingerprint, validateOutputData, estimateTokens, emitProgress, toolLabel, createRequestContract,
  assessRequestContract, createMetricContract, decodeIntent, buildEnrichedListSql, contextualLookupQuestion,
  isSimpleEntityListRequest, positive, aborted, withToolProgress, createProviderBudget, boundedCall, wireMessages
} = require('./common');

async function runContractStage(s) {
  const { harness, userMessage, provider, enabledToolNames, resourceSnapshot, question, messages, context, onProgress, budget, candidates, plan, requestTime, resultStore, toolContext, toolDefs,
    cachedCatalog, pendingInput, policy, instruction, conversation, trace, toolCalls, providerFallbacks, seen, check, dispatch } = s;
  let { reply, finishReason, stopReason } = s;
  try {
    // HARNESS_PIPELINE=v2: contract-first data path (pipeline/contract_pipeline).
    // It answers what it can compile; everything else continues in the agent
    // loop below, which starts clean.
    // Pending workflow inputs, workflow-result follow-ups and one-file-per-group
    // exports stay on the agent loop.
    if (process.env.HARNESS_PIPELINE === 'v2' && context.governedController && !plan.codeOnly && !context.webSearch && !toolContext.workflowReference) {
      // A failed contract is planned once more on a stronger model, or answered with an honest
      // clarification, instead of always going to the tool loop (runtime/strategies/fallback.js).
      const fallbackPolicy = require('../../runtime/strategies/fallback');
      const triedBranches = new Set();
      for (let round = 0; round < 2; round++) {
      let failure = null;
      try {
        // Documents already retrieved: grounded answer. No data tools: conversation.
        // Otherwise the contract pipeline (data, workflows, pending inputs, chat).
        const dataTools = ['search_schema', 'execute_sql_query'].every(name => toolContext.allowedToolNames.includes(name));
        const v2 = context.knowledgeGrounding?.required
          ? await require('../../pipeline/conversation_answer').documents({ conversation, dispatch, plan, context })
          : !dataTools ? (toolContext.allowedToolNames.some(name => name.startsWith('mcp_')) ? { fallback: 'V2_EXTERNAL_TOOLS' }
            : await require('../../pipeline/contract_pipeline').answerWithoutCatalog({ question, conversation, dispatch, plan, context, toolContext,
              toolManager: withToolProgress(harness.toolManager, onProgress), toolCalls, trace, gate: 'no_catalog' }))
          : await require('../../pipeline/contract_pipeline').run({ question, plan, context, toolContext, dispatch,
            toolManager: withToolProgress(harness.toolManager, onProgress), trace, toolCalls, requestTime, conversation, pendingInput, onProgress });
        if (v2.handoff) {
          const state = v2.handoff;
          trace.pipeline = 'v2';
          trace.completionStatus = state.status === 'SUCCEEDED' ? 'SUCCESS' : state.status === 'CANCELLED' ? 'CANCELLED' : 'PARTIAL';
          trace.training.responseEvaluation = { valid: state.status === 'SUCCEEDED', failures: state.status === 'SUCCEEDED' ? [] : ['WORKFLOW_HANDOFF'], score: state.status === 'SUCCEEDED' ? 1 : 0 };
          trace.steps.push({ type: 'WORKFLOW_TOOL_HANDOFF', toolName: 'run_workflow', runId: state.id, status: state.status });
          trace.executionBudget = budget.snapshot(); trace.durationMs = Date.now() - trace.startTime;
          const text = require('../workflow_reply').reply(state);
          emitProgress(onProgress, { type: 'request_completed', label: text, status: 'done', icon: 'check' });
          return { replyText: text, toolCalls, usedProvider: s.activeProvider, providerFallbacks, tokenUsage: trace.tokenUsage, trace, conversation };
        }
        if (v2.reply) {
          // The schema lookup at the start only decides whether the question needs data. When the
          // answer used no data it is not a tool the answer came from, so it is not listed as one.
          if (!v2.compiled && v2.contract?.kind !== 'data') for (const call of toolCalls) if (call.toolName === 'search_schema') call.routingOnly = true;
          // ask: a question this answer puts to the user; question: the request a reply to such a question stands for.
          plan.v2 = { contract: v2.contract, question: v2.question || question, ...(v2.ask ? { ask: v2.ask } : {}), dbSourceId: v2.dbSourceId || toolContext.dbSourceId || null };
          if (v2.compiled) {
            plan.requestFilters = v2.compiled.requestFilters;
            plan.table = v2.compiled.root;
            plan.conversationState = { ...plan.conversationState, operation: v2.compiled.operation };
          }
          const succeeded = v2.status === 'SUCCESS';
          trace.pipeline = 'v2';
          trace.completionStatus = succeeded ? 'SUCCESS' : 'PARTIAL';
          trace.training.responseEvaluation = { valid: succeeded, score: succeeded ? 1 : 0, failures: succeeded ? [] : [`V2_${v2.status}`] };
          trace.executionBudget = budget.snapshot(); trace.durationMs = Date.now() - trace.startTime;
          emitProgress(onProgress, { type: 'request_completed', label: 'Đã hoàn thành câu trả lời', status: 'done', icon: 'check', durationMs: trace.durationMs });
          // A question back to the user is marked as such, so channels keep it in the conversation.
          return { replyText: security.maskSensitiveData(v2.reply), toolCalls, citationEvidence: v2.citationEvidence || [], suggestions: v2.suggestions || [],
            ...(v2.status === 'CLARIFY' ? { disposition: 'clarify' } : {}), usedProvider: s.activeProvider,
            providerFallbacks, tokenUsage: trace.tokenUsage, trace, conversation };
        }
        trace.steps.push({ type: 'V2_FALLBACK', code: v2.fallback || 'V2_NO_ANSWER' });
        failure = { failedAt: v2.failedAt || null, code: v2.fallback || 'V2_NO_ANSWER', contract: v2.contract || null };
      } catch (error) {
        if (context.signal?.aborted) throw aborted();
        trace.steps.push({ type: 'V2_FALLBACK', code: error.code || 'V2_ERROR', detail: String(error.message).slice(0, 200) });
        if (fallbackPolicy.providerDown(error)) {
          trace.steps.push({ type: 'V2_FALLBACK_BRANCH', fallbackReason: 'provider_unavailable', code: error.code || 'V2_ERROR', failedAt: 'model', tier: null, errorClass: error.class });
          throw error;
        }
        failure = { failedAt: null, code: error.code || 'V2_ERROR' };
      }
      const decision = fallbackPolicy.decide({ failure, current: s.activeProvider, candidates, budget, tried: triedBranches });
      triedBranches.add(decision.branch);
      trace.steps.push({ type: 'V2_FALLBACK_BRANCH', fallbackReason: decision.branch, code: failure.code, failedAt: failure.failedAt, tier: decision.tier || decision.fromTier || null,
        ...(decision.provider ? { toProviderId: decision.provider.id, toTier: decision.toTier } : {}) });
      if (decision.branch === 'stronger_model' && round === 0) emitProgress(onProgress, { type: 'fallback_started', status: 'warning', icon: 'shuffle',
        label: `Kế hoạch chưa dùng được (${failure.code}) · lập lại bằng mô hình mạnh hơn`, providerName: decision.provider.name, stage: 'stronger_model' });
      if (decision.branch === 'clarify') emitProgress(onProgress, { type: 'fallback_started', status: 'warning', icon: 'shuffle',
        label: `Kế hoạch chưa dùng được (${failure.code}) · hỏi lại người dùng`, stage: 'clarify' });
      if (decision.branch === 'stronger_model' && round === 0) {
        providerFallbacks.push({ fromProviderId: s.activeProvider?.id, toProviderId: decision.provider.id, toProviderName: decision.provider.name, reason: `contract failed: ${failure.code}` });
        s.activeProvider = decision.provider;
        toolContext.modelDestination = { id: decision.provider.id, local: isLocalProvider(decision.provider) };
        continue;
      }
      if (decision.branch === 'unavailable') {
        trace.pipeline = 'v2';
        trace.completionStatus = 'PARTIAL';
        trace.training.responseEvaluation = { valid: false, score: 0, failures: ['V2_SQL_UNAVAILABLE'] };
        trace.v2Attempt = { fallbackCode: failure.code, fallbackReason: 'unavailable', contract: failure.contract };
        trace.executionBudget = budget.snapshot(); trace.durationMs = Date.now() - trace.startTime;
        emitProgress(onProgress, { type: 'request_completed', label: 'Nguồn SQL không phản hồi', status: 'warning', icon: 'plug', durationMs: trace.durationMs });
        return { replyText: require('../../pipeline/sql_outage').reply(), toolCalls, usedProvider: s.activeProvider, providerFallbacks, tokenUsage: trace.tokenUsage, trace, conversation };
      }
      if (decision.branch === 'clarify') {
        const text = fallbackPolicy.clarifyReply({ question, contract: failure.contract });
        trace.pipeline = 'v2';
        trace.completionStatus = 'PARTIAL';
        trace.training.responseEvaluation = { valid: false, score: 0, failures: ['V2_CLARIFY'] };
        trace.v2Attempt = { fallbackCode: failure.code, fallbackReason: 'clarify', contract: failure.contract };
        trace.executionBudget = budget.snapshot(); trace.durationMs = Date.now() - trace.startTime;
        emitProgress(onProgress, { type: 'request_completed', label: 'Cần làm rõ câu hỏi', status: 'done', icon: 'check', durationMs: trace.durationMs });
        return { replyText: text, toolCalls, disposition: 'clarify', usedProvider: s.activeProvider, providerFallbacks, tokenUsage: trace.tokenUsage, trace, conversation };
      }
      break;
      }
      emitProgress(onProgress, { type: 'fallback_started', status: 'warning', icon: 'shuffle', label: 'Chuyển sang vòng tác tử gọi công cụ', stage: 'tool_loop' });
      // The agent loop starts clean, but the v2 attempt stays as evidence: its
      // contract, decisions and tool calls are kept in the trace and audit.
      const fallback = [...trace.steps].reverse().find(step => step.type === 'V2_FALLBACK');
      trace.v2Attempt = { fallbackCode: fallback?.code || null,
        fallbackReason: [...trace.steps].reverse().find(step => step.type === 'V2_FALLBACK_BRANCH')?.fallbackReason || null,
        contract: [...trace.steps].reverse().find(step => step.type === 'V2_CONTRACT')?.contract || null,
        steps: trace.steps.filter(step => /^V2_/.test(step.type)).map(({ contract, ...step }) => step),
        toolCalls: toolCalls.splice(0).map(call => ({ toolName: call.toolName, success: call.success, code: call.code || null,
          error: call.error ? String(call.error).slice(0, 300) : null, sql: call.args?.sql || null, rowCount: call.result?.rows?.length ?? null })) };
    }
  } finally { Object.assign(s, { reply, finishReason, stopReason }); }
}

module.exports = { runContractStage };
