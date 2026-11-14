'use strict';
// Runs a draft template once against its real sources so an author can check the numbers
// before keeping them as a test case. Nothing is stored: no run record, no catalog change,
// no exported file, and sources that can write are refused.
const { validatePackage, validateInputs, error, ensure, condition, resolve, validateValue } = require('./contract');
const { requireAdmin } = require('./registry');

// A saved test case keeps only the first rows of each source so the catalog stays small.
const FIXTURE_ROWS = 20;
const TIMEOUT_MS = 45000;
const ID = /^[a-zA-Z][a-zA-Z0-9_.-]{0,99}$/;

async function liveCheck(body, context, { registry = require('./index').registry, executeSql = require('./sql').executeBinding, executeSource = require('./data_sources').executeSource } = {}) {
  requireAdmin(context);
  const template = body?.template;
  ensure(template && typeof template === 'object' && !Array.isArray(template), 'Thiếu mẫu để chạy thử.');
  validatePackage({ manifest: { id: ID.test(body.packageId || '') ? body.packageId : 'live_check', name: 'Chạy thử', version: 1, engineContractVersion: 1 }, templates: [template] });
  const checked = validateInputs(template, body.input || {});
  ensure(!checked.missing.length, `Cần nhập: ${checked.missing.map(item => item.label).join(', ')}.`);
  ensure(!checked.invalid.length, `Giá trị chưa hợp lệ: ${checked.invalid.map(item => item.label).join(', ')}.`);
  const input = checked.values, state = { input, steps: {} }, recorded = {}, steps = [];
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    for (const step of template.workflow.steps) {
      if (!condition(step.when, state)) { steps.push({ id: step.id, name: step.name || step.id, type: step.type, skipped: true }); continue; }
      const binding = ['sql', 'source'].includes(step.type) ? template.bindings?.[step.config?.bindingRef] : null;
      const kind = binding ? require('./data_sources').kind(binding) : null;
      let output;
      if (step.type === 'sql' || kind === 'sql') output = recorded[step.id] = await executeSql(binding, input, { ...context, state, signal: controller.signal });
      else if (step.type === 'source' && kind !== 'previous') {
        require('./read_only_policy').assertSourceAllowed(binding);
        ensure(!require('./api_http').hasWriteEffect(binding), 'Nguồn này có thể ghi dữ liệu ra ngoài nên không chạy thử trực tiếp được.');
        output = recorded[step.id] = await executeSource(binding, state, { ...context, signal: controller.signal });
      } else if (step.type === 'source') output = await executeSource(binding, state, { ...context, signal: controller.signal });
      // No file is written during a check; the step reports the same stub a test case uses.
      else if (step.type === 'export') output = { artifactId: 'fixture', filename: 'fixture.csv', empty: false };
      else output = await require('./runtime').executePure(step, state);
      state.steps[step.id] = output;
      steps.push({ id: step.id, name: step.name || step.id, type: step.type, ...(Array.isArray(output?.rows) ? { rowCount: output.rows.length } : {}) });
    }
  } catch (failure) {
    if (controller.signal.aborted) throw error('Nguồn dữ liệu phản hồi quá lâu. Hãy thu hẹp khoảng thời gian hoặc điều kiện lọc.', 504);
    throw failure;
  } finally { clearTimeout(timer); }
  const result = resolve(template.output.mapping, state), failures = validateValue(result, template.output.schema);
  ensure(!failures.length, `Kết quả chưa đúng định dạng đã khai báo: ${failures.join('; ')}`);
  let truncated = false;
  const stepResults = Object.fromEntries(Object.entries(recorded).map(([id, output]) => {
    if (!Array.isArray(output?.rows) || output.rows.length <= FIXTURE_ROWS) return [id, output];
    truncated = true;
    return [id, { ...output, rows: output.rows.slice(0, FIXTURE_ROWS), ...(Object.hasOwn(output, 'rowCount') ? { rowCount: FIXTURE_ROWS } : {}) }];
  }));
  // The expected output is recomputed from the kept rows, so the saved case passes exactly as stored.
  const expected = truncated ? await registry.replay(template, { input, stepResults }) : result;
  return { input, result, steps, truncated, fixtureRows: FIXTURE_ROWS, fixture: { input, stepResults, expected } };
}

module.exports = { liveCheck, FIXTURE_ROWS };
