'use strict';

// What the harness knows about each tool beyond its schema (04 §E.1): what running it does
// (effect), whether running it twice gives the same result (idempotent), how calls may run
// together (concurrency) and a short description for small models. The tools themselves stay
// where they are (builtins/index.js, assistant/tool_registry.js, memory/tools.js,
// services/sheets, MCP); this table is read by registry.js and executor.js.
//
//   effect       read: reads governed data or computes; write: changes app state or creates a
//                file; external: starts something outside this request (workflow, third party)
//   concurrency  parallel | serial | sql (goes through the SQL queue)
//   retry        only read + idempotent tools may be retried, at most once (executor.js)

const read = (extra = {}) => ({ effect: 'read', idempotent: true, concurrency: 'parallel', ...extra });
const write = (extra = {}) => ({ effect: 'write', idempotent: false, concurrency: 'serial', ...extra });
const external = (extra = {}) => ({ effect: 'external', idempotent: false, concurrency: 'serial', ...extra });

// independent: a lookup whose arguments never depend on another call's result in the same
// round, so a round made only of such calls can run them together (executor.js).
const lookup = (extra = {}) => read({ independent: true, ...extra });

const SPECS = {
  get_current_datetime: lookup(),
  resolve_date_range: lookup(),
  plan_data_query: read(),
  execute_sql_query: read({ concurrency: 'sql' }),
  query_sql_metric: read({ concurrency: 'sql' }),
  list_sql_metrics: lookup(),
  get_join_path: lookup(),
  search_schema: lookup(),
  get_glossary_term: lookup(),
  search_knowledge_base: lookup(),
  read_context_result: read(),
  get_workflow_dataset: read(),
  calculate_stats: read(),
  calculate_expression: read(),
  render_chart: read(),
  list_workflows: read(),
  get_workflow_status: read(),
  recall_memory: lookup(),
  export_data: write(),                 // creates a file the user downloads
  remember_preference: write(),
  forget_memory: write(),
  run_workflow: external(),
  resume_workflow: external(),
  cancel_workflow: external(),
  host_action: external(),             // proposes a button of the host system (integrations)
  // Spreadsheet analysis (services/sheets)
  inspect_range: read(), profile_column: read(), run_query: read(), check_join: read(),
  match_key_name: read(), match_codes: read(), load_system_data: read({ concurrency: 'sql' }),
  define_table: write(), create_output_file: write(), fill_workbook: write(), ask_user: external(),
};

const COMPACT_MAX = 160;
// The first sentence of the full description, at most 160 characters.
function compactOf(description) {
  const text = String(description || '').replace(/\s+/g, ' ').trim();
  const sentence = text.match(/^.*?[.!?](?=\s|$)/)?.[0] || text;
  return sentence.length <= COMPACT_MAX ? sentence : `${sentence.slice(0, COMPACT_MAX - 1).replace(/\s+\S*$/, '')}…`;
}

// The spec of a tool by name; unknown tools (MCP, ones added later) are treated as external:
// never retried, run one at a time. An MCP tool an admin reviewed as read-only reads.
function specOf(name, tool = {}) {
  const known = SPECS[name];
  const base = known || (String(name).startsWith('mcp_') && tool.reviewedReadOnly === true ? read({ idempotent: false }) : external());
  const description = tool.description || tool.function?.description || '';
  return { name, independent: false, ...base, known: Boolean(known), compact: base.compact || compactOf(description),
    retry: { maxAttempts: base.effect === 'read' && base.idempotent ? 2 : 1 } };
}

module.exports = { SPECS, specOf, compactOf, COMPACT_MAX };
