'use strict';

// Model tiers from a merged profile (ADR 0002, docs/harness-upgrade/04 §A.4). The thresholds are
// a starting hypothesis, to be tuned by benchmark B4. A tier reached on declared capabilities
// without measured reliability is provisional (`provisional: true`), and reports keep it apart.

const THRESHOLDS = Object.freeze({
  t1: { tools: 0.95, structured: 0.98, contextWindow: 32768 },
  t2: { structured: 0.95, contextWindow: 8192 }
});

function tierOf(profile) {
  const tools = profile.tools || {}, structured = profile.structured || {};
  const constrained = ['json_schema', 'grammar'].includes(structured.constrained);
  const unmeasured = [];
  // T1: native tools that are reliable (unmeasured: a cloud model that declares them),
  // reliable JSON (or native json_schema), a 32k window.
  const toolsOk = tools.native && (tools.reliability != null ? tools.reliability >= THRESHOLDS.t1.tools
    : profile.deployment === 'cloud' && (unmeasured.push('tools'), true));
  const jsonOk = structured.reliability != null ? structured.reliability >= THRESHOLDS.t1.structured
    : structured.constrained === 'json_schema' && (unmeasured.push('structured'), true);
  if (toolsOk && jsonOk && profile.contextWindow >= THRESHOLDS.t1.contextWindow) return { tier: 'T1', provisional: unmeasured.length > 0, unmeasured };
  unmeasured.length = 0;
  // T2: schema-constrained JSON that is reliable (or unmeasured), an 8k window.
  const t2Json = constrained && (structured.reliability != null ? structured.reliability >= THRESHOLDS.t2.structured : (unmeasured.push('structured'), true));
  if (t2Json && profile.contextWindow >= THRESHOLDS.t2.contextWindow) return { tier: 'T2', provisional: unmeasured.length > 0, unmeasured };
  return { tier: 'T3', provisional: false, unmeasured: [] };
}

module.exports = { THRESHOLDS, tierOf };
