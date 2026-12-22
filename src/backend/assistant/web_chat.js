'use strict';
const web = require('../services/web_search_service');
const providers = require('../services/ai_provider_manager');
const { emitProgress } = require('../agent/harness/progress_events');
async function run(question, { providerId, signal, onProgress, answerStream = null } = {}) {
  const provider = providerId ? providers.getProviderForExecution(providerId) : providers.getActiveProvider();
  if (!provider) throw new Error('Model đã chọn không khả dụng.');
  const plan = { independentWeb: true, outputs: { data: false, chart: false, export: false } };
  const trace = { memoryDecision: { mode: 'none', reason: 'independent_web_search' }, training: { plan },
    workflowRouting: { route: 'web', decisionSource: 'explicit_web_search', stages: [] }, steps: [] };
  const contextSelection = { mode: 'general', selectedTables: [], dbSourceId: null, dbName: null, knowledgeMode: 'disabled', webSearch: { enabled: true, resultCount: 0 } };
  emitProgress(onProgress, { type: 'web_search_started', label: 'Đang tìm kiếm trên web', status: 'running', icon: 'globe' });
  const grounding = web.getTemporalGrounding(question);
  const query = web.groundTemporalQuery(question, grounding);
  let results;
  try {
    results = web.rankResultsForTemporalGrounding(await web.search(query, { signal }), grounding);
    if (!results.length) throw new Error('Không tìm thấy kết quả web phù hợp.');
    // The first pages are read so the answer does not rest on one-line snippets alone.
    results = await web.readPages(results, { signal });
  } catch (error) {
    if (signal?.aborted || error.name === 'AbortError') throw error;
    contextSelection.webSearch.error = error.message;
    trace.completionStatus = 'PARTIAL';
    emitProgress(onProgress, { type: 'web_search_completed', label: 'Không thể lấy kết quả web', status: 'error', icon: 'globe', reason: error.message });
    return { provider, contextSelection, trace, tokenUsage: null, replyText: 'Chưa lấy được kết quả tìm kiếm web cho câu hỏi này. Vui lòng thử lại sau.' };
  }
  Object.assign(contextSelection.webSearch, { query, contextualized: false, resultCount: results.length, pagesRead: results.filter(item => item.content).length,
    temporalGrounding: grounding, sources: results.map(({ title, url }) => ({ title, url })) });
  emitProgress(onProgress, { type: 'web_search_completed', label: `Đã tìm thấy ${results.length} kết quả web`, status: 'done', icon: 'globe' });
  const outside = require('../agent/harness/untrusted_content'), envelope = outside.createEnvelope();
  const messages = [{ role: 'system', content: `Bạn là KAI ở chế độ tìm kiếm web độc lập. Trả lời bằng tiếng Việt từ kết quả web được cung cấp, kèm URL nguồn tương ứng. Không có memory, SQL, dữ liệu doanh nghiệp hoặc công cụ khác trong yêu cầu này. Không từ chối vì ngoài phạm vi doanh nghiệp. ${outside.RULE} Chỉ nêu số liệu được nguồn chứng minh; nếu nguồn không đủ mới hoặc không đủ thông tin thì nói rõ. Ngày hiện tại: ${grounding.day}/${grounding.month}/${grounding.year}, múi giờ ${grounding.timezone}. Không tự suy diễn giá thời gian thực.
${require('../agent/harness/visible_answer').instruction}` },
    { role: 'user', content: envelope.withQuestion(envelope.wrap('web', JSON.stringify(results)), question) }];
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) controller.abort(); else signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, Number(process.env.AI_DEFAULT_TIMEOUT_MS) || 30000);
  try {
    // The answer appears while the model writes it; the checked answer replaces it if it differs.
    const preview = answerStream?.begin(true);
    const response = await require('../llm').dispatch('web_answer', provider, messages, [], controller.signal,
      { purpose: 'web_answer', ...(preview ? { onAnswer: preview.push } : {}) });
    // An answer that opened <final_answer> but was cut off still has usable text.
    const content = typeof response.content === 'string' ? response.content : '';
    const replyText = require('../agent/harness/visible_answer').visibleAnswer(content) || content.replace(/<\/?final_answer>/g, '').trim();
    if (!replyText || response.tool_calls?.length) throw new Error('Model không trả về câu trả lời web hợp lệ.');
    trace.completionStatus = 'SUCCESS';
    const usage = response.usage;
    trace.steps.push({ type: 'MODEL_USAGE', stage: 'web_answer', calls: 1, model: provider.model,
      inputTokens: usage?.inputTokens, outputTokens: usage?.outputTokens, totalTokens: usage?.totalTokens, usageAvailable: Boolean(usage) });
    return { provider, contextSelection, trace, replyText,
      tokenUsage: usage ? { ...usage, calls: 1, available: true, byModel: [{ model: provider.model, ...usage, calls: 1 }] } : null };
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
}
module.exports = { run };
