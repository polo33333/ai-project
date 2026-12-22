'use strict';

// One model call for a stage: provider fallback, context compaction, the
// request clock, usage accounting and answer streaming.
const {
  providers, security, trainingService, isLocalProvider, RequestExecutionBudget, normalizeAssistantResponse, validateToolCall, getRequestPolicy, compactToolResult,
  validateCallAgainstPolicy, buildSqlRowsFallbackReply, ensureDownloadLink, resolvePlan, blockingSqlViolation, qualifiedSql,
  evaluateCompletion, stableFingerprint, validateOutputData, estimateTokens, emitProgress, toolLabel, createRequestContract,
  assessRequestContract, createMetricContract, decodeIntent, buildEnrichedListSql, contextualLookupQuestion,
  isSimpleEntityListRequest, positive, aborted, withToolProgress, createProviderBudget, boundedCall, wireMessages
} = require('./common');
const localStage = require('../local_stage_prompt');
// Stages whose answer is short and checked afterwards (numbers against the rows) or carries
// no business data: they run with the lowest reasoning effort the provider offers.
const LIGHT_STAGES = new Set(['v2_chat', 'v2_chat_retry', 'v2_narration']);
// What the progress stream says while a v2 stage calls the model (the agent loop reports its own rounds).
const STAGE_LABELS = { v2_contract: 'Đang phân tích câu hỏi và lập kế hoạch truy vấn', v2_contract_repair: 'Đang điều chỉnh kế hoạch truy vấn',
  v2_chat: 'Đang soạn câu trả lời', v2_chat_retry: 'Đang soạn lại câu trả lời', v2_narration: 'Đang diễn giải kết quả',
  v2_document: 'Đang trả lời từ tài liệu', v2_document_repair: 'Đang sửa câu trả lời từ tài liệu', v2_document_claim_repair: 'Đang sửa trích dẫn tài liệu' };

// Tier and profile fingerprint of a model (llm/profiles), for spans; nothing when unknown.
function profileTags(provider) {
  try { const profile = require('../../../llm/profiles/registry').profileOf(provider); return { tier: profile.tier || null, profileFingerprint: profile.fingerprint || null }; }
  catch { return {}; }
}

function createDispatch(s) {
  const { harness, userMessage, provider, enabledToolNames, resourceSnapshot, question, messages, context, onProgress, budget, candidates, plan, requestTime, resultStore, toolContext, toolDefs,
    cachedCatalog, pendingInput, policy, instruction, conversation, trace, toolCalls, providerFallbacks, seen, check } = s;
  const call = async (definitions, inputMessages, stage) => {
    let lastError;
    const retryCounts = new Map();        // retries made per model in this call (llm/reliability/retry.js)
    const pause = waitMs => new Promise((resolve, reject) => {
      const timer = setTimeout(done, waitMs);
      function done() { context.signal?.removeEventListener('abort', stop); resolve(); }
      function stop() { clearTimeout(timer); reject(aborted()); }
      if (context.signal?.aborted) stop(); else context.signal?.addEventListener('abort', stop, { once: true });
    });
    const queue = [s.activeProvider, ...candidates.filter(item => item.id !== s.activeProvider?.id)];
    for (let index = 0; index < queue.length; index++) {
      const candidate = queue[index];
      check();
      const toolsRequired = Boolean(plan.outputs?.data || plan.outputs?.chart || plan.outputs?.export);
      // A remote model without native tools gets them in its prompt (agent/tools/modes).
      const toolModes = require('../../tools/modes');
      if (definitions.length && toolsRequired && !candidate.supportsToolCalling && !candidate.supportsJsonToolCalling
        && isLocalProvider(candidate)) {
        lastError = Object.assign(new Error('Provider does not support the required tool calling capability.'), { code: 'TOOL_CAPABILITY_UNAVAILABLE' });
        trace.steps.push({ type: 'TOOL_CAPABILITY_UNAVAILABLE', providerId: candidate.id });
        continue;
      }
      const local = isLocalProvider(candidate);
      const providerTimeout = positive(local ? process.env.AI_LOCAL_TIMEOUT_MS : process.env.AI_DEFAULT_TIMEOUT_MS, 30000);
      // Local: the same window and output limit the Ollama adapter sends.
      const { contextWindow, outputReserve: reserve } = require('../context_budget').limits(candidate);
      const structured = local && !s.structuredOutputFailed?.has(candidate.id)
        ? localStage.structuredRequest(candidate, inputMessages, definitions, stage) : null;
      const stageMessages = structured ? structured.messages : inputMessages;
      const stageDefinitions = structured ? [] : definitions;
      // Remote providers cache the unchanged beginning of a prompt, so the
      // per-request clock is a separate system message after the stage
      // rules. Local chat templates may require a single leading system
      // message, so it joins that message there.
      const clock = require('../../../services/request_time').stageInstruction(requestTime, stage);
      const contextBuilder = require('../../context/builder');
      const built = contextBuilder.build(require('../../context/sections').fromStage(stageMessages, { clock, conversation }), { local });
      let groundedMessages = stageMessages === conversation ? stageMessages : built.messages;
      if (local && stage === 'agent' && definitions.length) {
        s.localGuidance ||= localStage.selectGuidance(plan, question);
        trace.skill = s.localGuidance.trace;
        trace.skill.injected ||= Boolean(s.localGuidance.skill);
        groundedMessages = localStage.agentMessages(groundedMessages, definitions, policy, s.localGuidance);
      }
      const lifecycle = require('../context_lifecycle').compact(groundedMessages, {
        targetTokens: Math.max(0, (contextWindow - reserve - estimateTokens(stageDefinitions) - 256) * 0.75)
      });
      let outgoing = wireMessages(lifecycle.messages, candidate);
      if (lifecycle.changes.length) trace.steps.push({ type: 'CONTEXT_COMPACTED', stage,
        beforeTokensEstimated: lifecycle.beforeTokens, afterTokensEstimated: lifecycle.afterTokens,
        changes: lifecycle.changes });
      let toolMode = null;
      if (!local && !structured && stageDefinitions.length && !candidate.supportsToolCalling
        && !require('../structured_stage').applies(stage, stageDefinitions, local)) {
        const profile = require('../../../llm/profiles/registry').profileOf(candidate);
        const mode = toolModes.chooseMode(candidate, profile);
        if (mode !== 'native') {
          const built = toolModes.get(mode).request({ provider: candidate, messages: outgoing, definitions: stageDefinitions });
          toolMode = { mode, module: toolModes.get(mode), provider: built.provider, tags: profile.reasoning?.tags?.length === 2 ? [profile.reasoning.tags] : undefined };
          outgoing = built.messages;
        }
      }
      if (!toolMode && stageDefinitions.length && candidate.supportsJsonToolCalling && !candidate.supportsToolCalling) {
        outgoing = outgoing.map((item, index) => index ? item : { ...item, content: `${item.content}\nFor a tool action return only JSON {"tool":"name","arguments":{...}}. Available tools: ${JSON.stringify(stageDefinitions)}` });
      }
      const fits = list => require('../../../llm').calibratedEstimate(candidate, estimateTokens(list) + estimateTokens(stageDefinitions)) + reserve + 256 <= contextWindow;
      const overflow = require('../../context/overflow');
      if (!fits(outgoing)) {
        // Shorten older history; if it still does not fit, models with a
        // larger window are tried first and the request ends with CONTEXT_TOO_LARGE and a hint.
        const fitted = overflow.fit(outgoing, fits);
        trace.steps.push({ type: fitted.fitted ? 'CONTEXT_FITTED' : 'CONTEXT_TOO_LARGE', stage, providerId: candidate.id, contextWindow, steps: fitted.steps,
          neededTokensEstimated: estimateTokens(outgoing) + estimateTokens(stageDefinitions) + reserve + 256 });
        if (fitted.fitted) outgoing = fitted.messages;
        else {
          lastError = overflow.tooLarge({ providerId: candidate.id, neededTokens: estimateTokens(outgoing) + estimateTokens(stageDefinitions) + reserve + 256, contextWindow, steps: fitted.steps });
          queue.splice(index + 1, Infinity, ...overflow.largerFirst(queue.slice(index + 1), item => require('../context_budget').limits(item).contextWindow));
          continue;
        }
      }
      budget.consumeModelCall();
      try {
        const callStartedAt = Date.now();
        const resolution=toolContext.conversationResolution;
        const resolvedGeneral=resolution?.relation==='independent'&&resolution.operation==='conversation'&&resolution.dataUse==='none'&&resolution.sourceScope==='general';
        const previewEligible=(definitions.length===0||resolvedGeneral)&&context.mode==='general'&&!context.webSearch&&!context.knowledgeGrounding?.required
          &&!plan.outputs?.data&&!plan.outputs?.chart&&!plan.outputs?.export&&!plan.workflowReference&&!toolContext.workflowReference&&!toolCalls.length&&stage==='agent';
        // v2 answers written by the model in one call: conversation, and answers from documents
        // the user and this model may read. The text appears while it is written; the checked
        // answer replaces it if the checks change anything (citation markers, unsupported claims).
        const v2Preview=definitions.length===0&&!context.webSearch&&(stage==='v2_chat'
          ||(stage==='v2_document'&&process.env.CHAT_DOCUMENT_STREAMING_ENABLED!=='false'));
        const answerPreview=context.answerStream?.begin(previewEligible||v2Preview);
        if(context.answerStream?.metrics.enabled&&stage==='agent')trace.steps.push({type:'ANSWER_STREAM_POLICY',eligible:previewEligible,toolCount:definitions.length,
          reason:previewEligible?'general_answer':definitions.length&&!resolvedGeneral?'tools_without_general_resolution':'verified_result_required'});
        const callOptions = { executionBudget: budget,
          onAnswer:answerPreview?.push,
          onToolCall:()=>answerPreview?.cancel(),
          stage, ...(LIGHT_STAGES.has(stage) ? { reasoningEffort: 'low' } : {}),
          onReasoning: delta => emitProgress(onProgress, { type: 'reasoning_delta', delta, iteration: trace.iterations, label: 'Reasoning', icon: 'brain' }) };
        const structuredStage = require('../structured_stage');
        const response = await boundedCall(signal => (!structured && structuredStage.applies(stage, stageDefinitions, local)
          ? structuredStage.call({ dispatch: (...args) => harness.dispatch(...args), provider: candidate, messages: outgoing, definition: stageDefinitions[0], stage, signal, options: callOptions })
          : toolMode ? harness.dispatch(toolMode.provider, outgoing, [], signal, callOptions)
            .then(answer => toolMode.module.normalize(answer, stageDefinitions, { tags: toolMode.tags && [...toolMode.tags, ...require('../../../llm/strategies/json_extract').DEFAULT_TAGS] }))
          : harness.dispatch(structured ? structured.provider : candidate, outgoing, stageDefinitions, signal, callOptions)), context.signal, Math.min(providerTimeout, budget.remainingMs()));
        if (toolMode) trace.steps.push({ type: 'TOOL_MODE', stage, providerId: candidate.id, mode: toolMode.mode,
          called: Boolean(response?.tool_calls?.length), repaired: Boolean(response?.toolJsonRepaired) });
        if (response?.structuredStrategy) trace.steps.push({ type: 'STRUCTURED_OUTPUT', stage, providerId: candidate.id, ...response.structuredStrategy });
        const usage = response.usage;
        trace.steps.push({ type: 'MODEL_USAGE', stage: stage === 'agent' && context.mode === 'knowledge' ? 'knowledge_answer' : stage,
          iteration: trace.iterations, repairAttempt: s.repairs, providerId: candidate.id, model: candidate.model,
          durationMs: Date.now() - callStartedAt, calls: Math.max(1, Number(usage?.calls) || 1),
          inputTokens: usage ? Number(usage.inputTokens) || 0 : null,
          outputTokens: usage ? Number(usage.outputTokens) || 0 : null,
          cachedInputTokens: usage ? Number(usage.cachedInputTokens) || 0 : null,
          reasoningTokens: usage ? Number(usage.reasoningTokens) || 0 : null,
          totalTokens: usage ? Number(usage.totalTokens) || (Number(usage.inputTokens) || 0) + (Number(usage.outputTokens) || 0) : null,
          inputTokensEstimated: estimateTokens(outgoing) + estimateTokens(stageDefinitions), usageAvailable: Boolean(usage),
          messageTokensEstimated: estimateTokens(outgoing), toolDefinitionsTokensEstimated: estimateTokens(stageDefinitions),
          toolResultTokensEstimated: estimateTokens(outgoing.filter(message => message.role === 'tool')),
          ...(structured ? { structuredOutput: true } : {}),
          // Phase 6.6: gateway timings and the model's profile tier, for the gen_ai.generate span.
          ...(response?.gatewayTimings ? { ttftMs: response.gatewayTimings.ttftMs, queueMs: response.gatewayTimings.queueMs } : {}),
          ...profileTags(candidate) });
        trace.steps.at(-1).contextFootprint = {
          breakdown: require('../context_lifecycle').footprint(outgoing, stageDefinitions),
          systemTokensEstimated: estimateTokens(outgoing.filter(message => message.role === 'system')),
          toolMessageCount: outgoing.filter(message => message.role === 'tool').length,
          messageCount: outgoing.length,
          definitionCount: stageDefinitions.length,
          instructionChars: stage === 'agent' ? instruction.length : 0,
          // The agent's system message by part (core.js and steps/prepare.js), estimated tokens.
          ...(stage === 'agent' && trace.systemSections ? { systemSections: trace.systemSections } : {}),
          cachedCatalogChars: stage === 'agent' && cachedCatalog ? JSON.stringify(cachedCatalog).length : 0,
          sections: built.footprint
        };
        trace.tokenUsage.calls += Math.max(1, Number(usage?.calls) || 1);
        for (let i = 1; i < (Number(usage?.calls) || 1); i++) budget.consumeModelCall();
        if (usage) {
          trace.tokenUsage.available = true;
          trace.tokenUsage.inputTokens += Number(usage.inputTokens) || 0;
          trace.tokenUsage.outputTokens += Number(usage.outputTokens) || 0;
          trace.tokenUsage.totalTokens += Number(usage.totalTokens) || (Number(usage.inputTokens) || 0) + (Number(usage.outputTokens) || 0);
        }
        if (candidate.id !== s.activeProvider?.id) providerFallbacks.push({ fromProviderId: s.activeProvider?.id, toProviderId: candidate.id,
          toProviderName: candidate.name, reason: lastError?.message || 'Provider unavailable' });
        s.activeProvider = candidate;
        check();
        return response;
      } catch (error) {
        if (context.signal?.aborted) throw aborted();
        lastError = error;
        if (structured && error.code !== 'OPERATION_TIMEOUT') {
          // The schema-constrained call failed: the same provider retries
          // with its native tool call for the rest of the request.
          (s.structuredOutputFailed ||= new Set()).add(candidate.id);
          trace.steps.push({ type: 'LOCAL_STRUCTURED_OUTPUT_FAILED', stage, providerId: candidate.id, error: String(error.message).slice(0, 200) });
          queue.splice(index + 1, 0, candidate);
          continue;
        }
        // 04 §H.2: attempts and waits by error class (llm/reliability/retry.js); a class that may
        // not change model ends the call.
        const decision = require('../../../llm/reliability/retry').decide(error, { attempt: retryCounts.get(candidate.id) || 0, local, remainingMs: budget.remainingMs(), signal: context.signal });
        const healthKey = require('../../../llm/reliability/circuit_breaker').keyOf(candidate);
        if (decision.retry) {
          retryCounts.set(candidate.id, decision.attempt);
          trace.steps.push({ type: 'PROVIDER_RETRY', stage, providerId: candidate.id, policy: 'v3', status: require('../../../llm/errors').statusOf(error), errorClass: decision.class, attempt: decision.attempt, waitMs: decision.waitMs, source: decision.source });
          require('../../../llm/reliability/health').shared.recordEvent(healthKey, 'retry', { provider: candidate, local });
          await pause(decision.waitMs);
          queue.splice(index + 1, 0, candidate);
          continue;
        }
        trace.steps.push({ type: 'PROVIDER_GAVE_UP', stage, providerId: candidate.id, errorClass: decision.class, reason: decision.reason, switchModel: decision.switchModel,
          code: error.code || null, detail: String(error.message || '').slice(0, 160) });
        if (!decision.switchModel) throw error;
        if (index + 1 < queue.length) require('../../../llm/reliability/health').shared.recordEvent(healthKey, 'switch', { provider: candidate, local });
      }
    }
    throw lastError || new Error('Không có AI Provider khả dụng.');
  };
  return async (definitions, inputMessages = conversation, stage = 'agent') => {
    if (stage === 'agent') return call(definitions, inputMessages, stage);
    emitProgress(onProgress, { type: 'model_started', label: STAGE_LABELS[stage] || 'Đang gọi mô hình', status: 'running', icon: 'brain', stage });
    const response = await call(definitions, inputMessages, stage);
    emitProgress(onProgress, { type: 'model_completed', label: 'Đã nhận phản hồi từ model', status: 'done', icon: 'robot', stage });
    return response;
  };
}

module.exports = { createDispatch };
