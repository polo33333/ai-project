'use strict';

// The harness generation that this code runs. Phase 8 (21/12/2026) removed the switches that
// chose between the old and new parts, so there is one value: v3 runs unconditionally.
// HARNESS_PIPELINE (v1/v2) is a separate choice: how a data question is answered.
const HARNESS_VERSION = Object.freeze({
  version: 'v3',
  since: '2026-12-21',
  parts: ['bộ thực thi agent/runtime', 'cổng gọi model llm/', 'thử lại theo loại lỗi', 'cầu dao', 'hàng đợi theo model', 'rút gọn ngữ cảnh']
});

// What the running process uses, for the settings page and health checks.
function describe(env = process.env) {
  const pipeline = env.HARNESS_PIPELINE === 'v2' ? 'v2' : 'v1';
  return { ...HARNESS_VERSION, pipeline, text: `${HARNESS_VERSION.version} · pipeline dữ liệu ${pipeline}` };
}

module.exports = { HARNESS_VERSION, describe };
