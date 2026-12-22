'use strict';

// Orders the candidates that passed the rules. The user's choice weighs most: the router only
// moves away from it in shadow mode's report, or when the purpose needs a tier the choice lacks.
const TIER_RANK = { T1: 3, T2: 2, T3: 1 };
// What each kind of output needs at least (ADR 0002): a free tool loop needs T1.
const MIN_TIER = { tool_loop: 'T1' };

function score(candidate, { primary, purpose }) {
  const profile = candidate.profile;
  const parts = {
    primary: primary && candidate.provider.id === primary.id ? 100 : 0,
    tier: (TIER_RANK[profile.tier] || 0) * 10,
    // Among equals: the cheaper model, then the configured priority.
    cost: profile.cost ? -Math.min(9, (profile.cost.inputPer1M + profile.cost.outputPer1M) / 10) : 0,
    priority: -Math.min(5, (Number(candidate.provider.priority) || 999) / 200)
  };
  const needed = MIN_TIER[purpose?.output];
  if (needed && (TIER_RANK[profile.tier] || 0) < TIER_RANK[needed]) parts.primary = Math.min(parts.primary, 5);
  return { total: Number(Object.values(parts).reduce((sum, value) => sum + value, 0).toFixed(3)), parts };
}

module.exports = { score, TIER_RANK, MIN_TIER };
