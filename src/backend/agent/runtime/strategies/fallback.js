'use strict';

// What happens when the contract still fails after its repair round (04 §C.4). Before Phase 7
// every failure went to the tool loop, which answered about 7.5% of those questions with 6–11
// model calls. Now:
//   1. stronger_model  the contract failed (a model ability problem) and the router allows a
//                      model of a better tier under the same data policy: plan once more there
//   2. clarify         the contract failed and no stronger model may take over: say plainly what
//                      could not be understood and suggest a narrower question — never a quiet
//                      wrong answer. Until 22/12/2026 a T1 model went to the tool loop instead;
//                      3 of the 44 questions that reached it in December were answered, for 40 %
//                      of all input tokens. The tier depends on the configured context window, so
//                      raising that setting switched the branch.
//   3. unavailable     the SQL source does not answer: say so and stop (pipeline/sql_outage.js)
//   4. tool_loop       failures that are not about the contract: no catalog, external tools, a
//                      query the source refused
// A model that cannot be reached (key, quota, rate limit, network) ends the request with its own
// error: the tool loop would ask the same providers again.
// Each branch is written to the trace as fallbackReason.

const TIER_RANK = { T1: 1, T2: 2, T3: 3 };

function remainingCalls(budget) {
  if (!budget || !Number.isFinite(budget.maxModelCalls)) return Infinity;
  return budget.maxModelCalls - (budget.modelCalls || 0);
}

// failure: { failedAt: 'contract' | other, code }; current: provider record; candidates: the
// request's providers; route: (primary, candidates) → router decision (llm/router).
function decide({ failure, current, candidates = [], budget, tried = new Set(), route = defaultRoute }) {
  const profileOf = require('../../../llm/profiles/registry').profileOf;
  const tier = profileOf(current || {}).tier;
  if (failure?.failedAt === 'contract') {
    if (!tried.has('stronger_model') && remainingCalls(budget) >= 2) {
      const decision = route(current, candidates);
      const allowed = new Set((decision?.candidates || []).filter(item => !item.excluded).map(item => item.id));
      const stronger = candidates.filter(item => item.id !== current?.id && allowed.has(item.id))
        .map(provider => ({ provider, rank: TIER_RANK[profileOf(provider).tier] || 9 }))
        .filter(item => item.rank < (TIER_RANK[tier] || 9))
        .sort((a, b) => a.rank - b.rank)[0];
      if (stronger) return { branch: 'stronger_model', provider: stronger.provider, fromTier: tier, toTier: profileOf(stronger.provider).tier };
    }
    return { branch: 'clarify', tier };
  }
  if (failure?.failedAt === 'sql') return { branch: 'unavailable', tier };
  return { branch: 'tool_loop', tier };
}

// Classes of llm/errors.js that mean no configured model answered; dispatch has already retried
// and tried the other providers the class allows.
const PROVIDER_DOWN = new Set(['auth', 'quota', 'rate_limit', 'overloaded', 'network', 'timeout']);
const providerDown = error => PROVIDER_DOWN.has(error?.class);

function defaultRoute(primary, providers) {
  return require('../../../llm/router/router').decide({ purpose: 'contract', primary, providers, locked: false, needs: { tools: true } });
}

// The honest answer when the question could not be turned into a query. The failed
// contract's table is not named: it may be one the catalog does not have.
function clarifyReply({ contract }) {
  const understood = [];
  if (contract?.operation === 'aggregate') understood.push('bạn cần số tổng hợp');
  else if (contract?.operation === 'list') understood.push('bạn cần danh sách bản ghi');
  const head = understood.length ? `Mình hiểu là ${understood.join(' và ')}, nhưng chưa chuyển được câu hỏi thành truy vấn chắc chắn đúng.`
    : 'Mình chưa chuyển được câu hỏi này thành truy vấn chắc chắn đúng.';
  return `${head} Bạn có thể nói rõ hơn chỉ tiêu cần xem (đếm, tổng, danh sách), đối tượng, kỳ thời gian và điều kiện lọc không? `
    + `Ví dụ: “Có bao nhiêu … đang hoạt động trong tháng 11/2026?”`;
}

module.exports = { decide, clarifyReply, providerDown, remainingCalls, TIER_RANK };
