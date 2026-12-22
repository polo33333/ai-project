'use strict';

// What to do when a stage's prompt does not fit the model (04 §F.2).
// Stops at the first rung that fits:
//   1. identical tool results merged (context_lifecycle.compact, already done before this)
//   2. older history shortened without a model call (summarizer.js), keeping 8, then 4, then
//      2 recent turns as they are; then the list of older turns cut to the latest 10, then 3,
//      then none (only their number), with 1 recent turn
//   3. the next candidate model (dispatch.js goes on to it; models with a larger window first)
//   4. CONTEXT_TOO_LARGE with a hint to narrow the question — never a silent skip

const { summarize } = require('./summarizer');

const KEEP_STEPS = [{ keep: 8 }, { keep: 4 }, { keep: 2 }, { keep: 2, maxLines: 10 }, { keep: 1, maxLines: 3 }, { keep: 1, maxLines: 0 }];

// messages: what would be sent; fits(messages) → boolean. Returns { messages, fitted, steps }.
function fit(messages, fits) {
  const steps = [];
  if (fits(messages)) return { messages, fitted: true, steps };
  const systemCount = messages.findIndex(message => message.role !== 'system');
  const head = systemCount < 0 ? messages : messages.slice(0, systemCount);
  const body = systemCount < 0 ? [] : messages.slice(systemCount);
  const lastUser = body.findLastIndex(message => message.role === 'user');
  if (lastUser > 0) {
    const history = body.slice(0, lastUser), current = body.slice(lastUser);
    for (const option of KEEP_STEPS) {
      const shortened = summarize(history, option);
      if (!shortened.summarized) continue;
      const candidate = [...head, ...shortened.messages, ...current];
      steps.push({ rung: 'history_summary', ...option, summarized: shortened.summarized });
      if (fits(candidate)) return { messages: candidate, fitted: true, steps };
    }
  }
  return { messages, fitted: false, steps };
}

const HINT = 'Câu hỏi và dữ liệu kèm theo quá dài so với giới hạn của model. Hãy thu hẹp câu hỏi (ít kỳ, ít chỉ tiêu hoặc một nhóm đối tượng), '
  + 'hoặc bắt đầu cuộc trò chuyện mới để bỏ lịch sử dài.';

function tooLarge({ providerId, neededTokens, contextWindow, steps }) {
  return Object.assign(new Error(HINT), { code: 'CONTEXT_TOO_LARGE', hint: HINT, providerId, neededTokens, contextWindow, steps });
}

// Remaining candidates with a larger window first (rung 3), the order kept among equals.
function largerFirst(candidates, windowOf) {
  return candidates.map((item, index) => ({ item, index, size: windowOf(item) }))
    .sort((a, b) => b.size - a.size || a.index - b.index).map(entry => entry.item);
}

module.exports = { fit, tooLarge, largerFirst, HINT, KEEP_STEPS };
