'use strict';

// Why the harness calls a model, as data (04 §B.3). The router (Phase 4) reads the needs of a
// purpose; until an administrator assigns another model, every purpose uses the model the user
// chose, so this table changes no behaviour.
//
// STAGES maps the stage names the harness records today (MODEL_USAGE.stage) to a purpose. The
// list was taken on 19/12/2026 from the chat log and the live evaluations (23 stage names seen)
// and the code that sends them; a stage not listed here is reported by unmappedStages().
//
// output:   'contract'   forced plan_query call checked by Ajv
//           'tool'       a forced decision tool (function definition)
//           'json_text'  JSON asked for in the prompt, no tool definition
//           'text'       an answer shown to the user (may stream)
//           'tool_loop'  the open tool loop (v1 agent)

/** @typedef {{output:'contract'|'tool'|'json_text'|'text'|'tool_loop', stream:boolean, weight:'heavy'|'light', userFacing:boolean, note:string}} Purpose */

/** @type {Record<string, Purpose>} */
const PURPOSES = Object.freeze({
  contract: { output: 'contract', stream: false, weight: 'heavy', userFacing: false, note: 'v2 query contract for the question' },
  contract_repair: { output: 'contract', stream: false, weight: 'heavy', userFacing: false, note: 'contract after a validator rejection' },
  resolve_conversation: { output: 'tool', stream: false, weight: 'light', userFacing: false, note: 'what a follow-up refers to (memory resolution)' },
  intent_review: { output: 'json_text', stream: false, weight: 'light', userFacing: false, note: 'v1 semantic review of the question against the schema' },
  schema_scope: { output: 'json_text', stream: false, weight: 'light', userFacing: false, note: 'v1 choice of tables' },
  workflow_assessment: { output: 'tool', stream: false, weight: 'light', userFacing: false, note: 'whether a workflow fits, and the user preference' },
  calculation_scope: { output: 'tool', stream: false, weight: 'light', userFacing: false, note: 'what a calculation covers' },
  result_binding: { output: 'json_text', stream: false, weight: 'light', userFacing: false, note: 'fields of a grouping or analysis task' },
  answer_feedback: { output: 'json_text', stream: false, weight: 'light', userFacing: false, note: 'a complaint about the previous answer' },
  chart: { output: 'tool', stream: false, weight: 'light', userFacing: false, note: 'chart specification' },
  schema_description: { output: 'text', stream: false, weight: 'light', userFacing: true, note: 'describing tables to the user' },
  narration: { output: 'text', stream: true, weight: 'light', userFacing: true, note: 'comment on checked numbers (v2)' },
  chat: { output: 'text', stream: true, weight: 'light', userFacing: true, note: 'conversation answer (v2 chat)' },
  document_answer: { output: 'text', stream: true, weight: 'heavy', userFacing: true, note: 'answer from library documents, with citations' },
  document_repair: { output: 'text', stream: true, weight: 'heavy', userFacing: true, note: 'rewrite of a document answer whose claims were not in the source' },
  final_synthesis: { output: 'text', stream: true, weight: 'heavy', userFacing: true, note: 'v1 final answer after tools' },
  web_answer: { output: 'text', stream: true, weight: 'light', userFacing: true, note: 'answer from web search results' },
  tool_loop: { output: 'tool_loop', stream: true, weight: 'heavy', userFacing: true, note: 'v1 open tool loop; T1 models only in v3' },
  // Purposes of the direct callers (DIRECT_CALLERS), named now so Phase 4 has a home for them.
  workflow_authoring: { output: 'tool', stream: false, weight: 'heavy', userFacing: false, note: 'drafting and interpreting workflows' },
  integration_actions: { output: 'tool', stream: false, weight: 'light', userFacing: false, note: 'actions planned for an integration client' },
  attachment_extract: { output: 'text', stream: false, weight: 'heavy', userFacing: false, note: 'reading an attached image or PDF' },
  page_chat_summary: { output: 'text', stream: false, weight: 'light', userFacing: false, note: 'summaries for the page chat history' },
  document_summary: { output: 'text', stream: false, weight: 'light', userFacing: false, note: 'one summary per library document revision, for the document map (knowledge/rag/document_map.js)' },
  sheet_analysis: { output: 'tool_loop', stream: false, weight: 'heavy', userFacing: true, note: 'spreadsheet agent' },
  text_to_sql: { output: 'json_text', stream: false, weight: 'heavy', userFacing: false, note: 'legacy text-to-SQL agent' },
});

// stage (as recorded today) -> purpose, with where it is sent from.
const STAGES = Object.freeze({
  agent: { purpose: 'tool_loop', from: 'agent/harness/steps/dispatch.js' },
  v2_contract: { purpose: 'contract', from: 'agent/pipeline/contract_pipeline.js' },
  v2_contract_repair: { purpose: 'contract_repair', from: 'agent/pipeline/contract_pipeline.js' },
  memory_resolution: { purpose: 'resolve_conversation', from: 'memory/conversation_resolver.js' },
  memory_resolution_repair: { purpose: 'resolve_conversation', from: 'memory/conversation_resolver.js' },
  semantic_intent_review: { purpose: 'intent_review', from: 'agent/harness/steps/schema_review.js' },
  schema_scope_resolution: { purpose: 'schema_scope', from: 'agent/harness/steps/schema_review.js' },
  workflow_suitability: { purpose: 'workflow_assessment', from: 'memory/workflow_suitability.js' },
  workflow_preference: { purpose: 'workflow_assessment', from: 'memory/workflow_preference.js' },
  calculation_scope_assessment: { purpose: 'calculation_scope', from: 'agent/harness/calculation_scope.js' },
  result_grouping_binding: { purpose: 'result_binding', from: 'agent/harness/result_grouping.js' },
  analysis_task_resolution: { purpose: 'result_binding', from: 'agent/harness/analysis_response.js' },
  answer_feedback: { purpose: 'answer_feedback', from: 'agent/harness/steps/memory_resolution.js' },
  chart_output: { purpose: 'chart', from: 'agent/harness/steps/outputs.js' },
  schema_description_synthesis: { purpose: 'schema_description', from: 'agent/harness/steps/loop/round_end.js' },
  v2_narration: { purpose: 'narration', from: 'agent/pipeline/narration.js' },
  v2_chat: { purpose: 'chat', from: 'agent/pipeline/conversation_answer.js' },
  v2_chat_retry: { purpose: 'chat', from: 'agent/pipeline/conversation_answer.js' },
  v2_document: { purpose: 'document_answer', from: 'agent/pipeline/conversation_answer.js' },
  v2_document_repair: { purpose: 'document_repair', from: 'agent/pipeline/conversation_answer.js' },
  v2_document_claim_repair: { purpose: 'document_repair', from: 'agent/pipeline/conversation_answer.js' },
  knowledge_answer: { purpose: 'document_answer', from: 'agent/harness/steps/dispatch.js' },
  final_synthesis: { purpose: 'final_synthesis', from: 'agent/harness/steps/outputs.js' },
  web_answer: { purpose: 'web_answer', from: 'assistant/web_chat.js' },
});

// Model calls that do not go through the harness dispatch (audit P6). Phase 4 moved each onto
// llm.dispatch(purpose, ...): they reach the gateway under this purpose. "calls" records what
// they used before the move.
const DIRECT_CALLERS = Object.freeze([
  { file: 'assistant/web_chat.js', calls: 'dispatchToProvider', purpose: 'web_answer', phase: 'P4' },
  { file: 'automation/authoring_assist.js', calls: 'dispatchToProvider', purpose: 'workflow_authoring', phase: 'P4' },
  { file: 'automation/workflow_interpreter.js', calls: 'dispatchToProvider', purpose: 'workflow_authoring', phase: 'P4' },
  { file: 'integrations/action_planner.js', calls: 'dispatchToProvider', purpose: 'integration_actions', phase: 'P4' },
  { file: 'services/attachment_processing.js', calls: 'callModel, dispatchToProvider, fetch', purpose: 'attachment_extract', phase: 'P4' },
  { file: 'services/page_chat_history_service.js', calls: 'dispatchToProvider', purpose: 'page_chat_summary', phase: 'P4' },
  { file: 'services/sheets/sheet_agent.js', calls: 'callModel', purpose: 'sheet_analysis', phase: 'P4' },
  // Its own HTTP calls skipped the PII filter and the admission queue; they stay the default path until the gateway path is confirmed on the host.
  { file: 'services/text2sql_agent.js', calls: 'dispatchToProvider, fetch', purpose: 'text_to_sql', phase: 'P4', first: true },
]);

const purposeOfStage = stage => STAGES[stage]?.purpose || null;
const unmappedStages = stages => [...new Set(stages)].filter(stage => stage && !STAGES[stage]);

module.exports = { PURPOSES, STAGES, DIRECT_CALLERS, purposeOfStage, unmappedStages };
