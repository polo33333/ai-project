'use strict';
// Action manifest of a host system (plan 4.7): the actions the AI may offer
// as buttons on the host's own pages. Parameters are described with JSON
// Schema 2020-12 (validated with Ajv); every action is read-only and runs only
// when the user presses its button, and the host checks permissions again.
const Ajv2020 = require('ajv/dist/2020');

const ajv = new Ajv2020({ allErrors: true, strict: false, validateFormats: false });
// Proposals: a number copied from a text column ("10.49388") is coerced to the declared type.
const proposalAjv = new Ajv2020({ allErrors: true, strict: false, validateFormats: false, coerceTypes: true });
const SCHEMA_DIALECT = 'https://json-schema.org/draft/2020-12/schema';
const ACTION_ID = /^[a-z][a-zA-Z0-9_.-]{0,63}$/;
const MAX_ACTIONS = 50;
const MAX_STRING = 500;
const MAX_LABEL = 32;
const compiled = new WeakMap(); // action object → validate function

function fail(message) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

// Only flat objects of simple values: the host builds URLs from them.
function checkParams(params, id) {
  if (!params || typeof params !== 'object' || params.type !== 'object') throw fail(`Thao tác ${id}: "params" phải là JSON Schema kiểu object.`);
  if (params.additionalProperties !== false) throw fail(`Thao tác ${id}: "params" cần "additionalProperties": false.`);
  if (params.$schema !== undefined && params.$schema !== SCHEMA_DIALECT) throw fail(`Thao tác ${id}: "$schema" phải là ${SCHEMA_DIALECT}.`);
  const properties = params.properties || {};
  if (typeof properties !== 'object' || Array.isArray(properties) || Object.keys(properties).length > 20) throw fail(`Thao tác ${id}: "properties" không hợp lệ.`);
  for (const [name, schema] of Object.entries(properties)) {
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(name) || !schema || typeof schema !== 'object') throw fail(`Thao tác ${id}: tham số "${name}" không hợp lệ.`);
    const type = schema.type;
    if (Array.isArray(schema.enum)) {
      if (!schema.enum.length || schema.enum.length > 100 || schema.enum.some(value => !['string', 'number'].includes(typeof value))) throw fail(`Thao tác ${id}: enum của "${name}" không hợp lệ.`);
      continue;
    }
    if (!['string', 'integer', 'number', 'boolean'].includes(type)) throw fail(`Thao tác ${id}: tham số "${name}" chỉ được là string, integer, number, boolean hoặc enum.`);
    if (type === 'string' && !(Number.isInteger(schema.maxLength) && schema.maxLength <= MAX_STRING)) throw fail(`Thao tác ${id}: chuỗi "${name}" cần "maxLength" ≤ ${MAX_STRING}.`);
  }
  for (const [name, schema] of Object.entries(properties)) checkSourceTables(schema, name, id);
  for (const name of params.required || []) if (!properties[name]) throw fail(`Thao tác ${id}: "required" có "${name}" không khai trong properties.`);
  try { ajv.compile(params); } catch (error) { throw fail(`Thao tác ${id}: JSON Schema không hợp lệ — ${error.message}`); }
}

// Optional annotation on an enum parameter: which database tables each value shows, e.g. a page
// parameter { "x-kh-source-tables": { "frequencyLicense": ["T_RFLicense"] } }. A record id in a
// button is the primary key of the answer's root table, so the server picks the value whose
// tables include that table instead of letting the model guess from page names.
const SOURCE_TABLES = 'x-kh-source-tables';
const TABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}(\.[A-Za-z_][A-Za-z0-9_]{0,127})?$/;
function checkSourceTables(schema, name, id) {
  const map = schema[SOURCE_TABLES];
  if (map === undefined) return;
  if (!Array.isArray(schema.enum) || !map || typeof map !== 'object' || Array.isArray(map)) throw fail(`Thao tác ${id}: "${SOURCE_TABLES}" của "${name}" chỉ dùng cho enum và là object { giá trị: [bảng] }.`);
  for (const [value, tables] of Object.entries(map)) {
    if (!schema.enum.map(String).includes(value)) throw fail(`Thao tác ${id}: "${SOURCE_TABLES}.${value}" không có trong enum của "${name}".`);
    if (!Array.isArray(tables) || !tables.length || tables.length > 20 || tables.some(table => typeof table !== 'string' || !TABLE_NAME.test(table))) {
      throw fail(`Thao tác ${id}: "${SOURCE_TABLES}.${value}" là mảng 1–20 tên bảng (ví dụ "T_RFLicense" hoặc "dbo.T_RFLicense").`);
    }
  }
}

function checkRequires(requires, params, id) {
  if (requires === undefined || requires === null) return undefined;
  if (typeof requires === 'string') {
    if (!requires.trim() || requires.length > 200) throw fail(`Thao tác ${id}: "requires" không hợp lệ.`);
    return requires;
  }
  if (typeof requires !== 'object' || typeof requires.param !== 'string' || !requires.entitlements || typeof requires.entitlements !== 'object') {
    throw fail(`Thao tác ${id}: "requires" là chuỗi quyền hoặc { "param", "entitlements": { giá trị: quyền } }.`);
  }
  const values = params.properties?.[requires.param]?.enum;
  if (!Array.isArray(values)) throw fail(`Thao tác ${id}: "requires.param" phải là tham số kiểu enum.`);
  for (const [value, entitlement] of Object.entries(requires.entitlements)) {
    if (!values.map(String).includes(value) || typeof entitlement !== 'string' || !entitlement.trim()) throw fail(`Thao tác ${id}: "requires.entitlements.${value}" không hợp lệ.`);
  }
  const missing = values.filter(value => !(String(value) in requires.entitlements));
  if (missing.length) throw fail(`Thao tác ${id}: thiếu quyền cho ${missing.join(', ')} trong "requires.entitlements".`);
  return { param: requires.param, entitlements: { ...requires.entitlements } };
}

function normalizeManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw fail('"kh_action_manifest" phải là object.');
  if (manifest.manifest_version !== '1.0') throw fail('"kh_action_manifest.manifest_version" phải là "1.0".');
  if (!Array.isArray(manifest.actions) || manifest.actions.length > MAX_ACTIONS) throw fail(`"kh_action_manifest.actions" là mảng tối đa ${MAX_ACTIONS} thao tác.`);
  const ids = new Set();
  const actions = manifest.actions.map(action => {
    if (!action || typeof action !== 'object') throw fail('Mỗi thao tác phải là object.');
    const id = action.id;
    if (typeof id !== 'string' || !ACTION_ID.test(id)) throw fail(`Mã thao tác không hợp lệ: ${id}`);
    if (ids.has(id)) throw fail(`Trùng mã thao tác: ${id}`);
    ids.add(id);
    if (typeof action.title !== 'string' || !action.title.trim() || action.title.length > 100) throw fail(`Thao tác ${id}: cần "title" tối đa 100 ký tự.`);
    if (typeof action.description !== 'string' || !action.description.trim() || action.description.length > 1000) throw fail(`Thao tác ${id}: cần "description" tối đa 1000 ký tự.`);
    if (action.confirm !== true) throw fail(`Thao tác ${id}: phiên bản này chỉ hỗ trợ "confirm": true (người dùng bấm mới chạy).`);
    checkParams(action.params, id);
    const requires = checkRequires(action.requires, action.params, id);
    // Optional fixed button label chosen by the host ("Xem bản đồ", "Xem chi tiết"): when set,
    // every button of this action shows it, whatever the model proposes.
    if (action.label !== undefined && (typeof action.label !== 'string' || !action.label.trim() || action.label.trim().length > MAX_LABEL || /[\u0000-\u001f\u007f<>]/.test(action.label))) {
      throw fail(`Thao tác ${id}: "label" là chuỗi tối đa ${MAX_LABEL} ký tự, không chứa < >.`);
    }
    return { id, title: action.title.trim(), ...(action.label !== undefined ? { label: action.label.trim().replace(/\s+/g, ' ') } : {}),
      description: action.description.trim(), params: action.params, ...(requires ? { requires } : {}), confirm: true };
  });
  return { manifest_version: '1.0', actions };
}

function has(entitlements, value) {
  return entitlements.includes('*') || entitlements.includes(value);
}

// The actions this user may be offered: an enum value whose entitlement the
// user lacks is removed; an action left with no value is dropped.
function forUser(manifest, entitlements = []) {
  if (!manifest?.actions?.length) return [];
  const list = Array.isArray(entitlements) ? entitlements : [];
  const result = [];
  for (const action of manifest.actions) {
    if (!action.requires) { result.push(action); continue; }
    if (typeof action.requires === 'string') { if (has(list, action.requires)) result.push(action); continue; }
    const { param, entitlements: map } = action.requires;
    const property = action.params.properties[param];
    const allowed = property.enum.filter(value => has(list, map[String(value)]));
    if (!allowed.length) continue;
    const params = structuredClone(action.params);
    params.properties[param].enum = allowed;
    result.push({ ...action, params });
  }
  return result;
}

function validator(action) {
  if (!compiled.has(action)) compiled.set(action, proposalAjv.compile(action.params));
  return compiled.get(action);
}

// Button labels stay short (2–5 words); details such as filters belong in the answer
// text. A longer label falls back to the host's own action title. MAX_LABEL is declared
// at the top (the manifest's fixed labels use it too).

// Validates a proposal from the model against the user's filtered actions.
function propose(actions, { action: id, params = {}, label } = {}) {
  const action = actions.find(item => item.id === id);
  if (!action) return { ok: false, error: `Thao tác "${id}" không có hoặc người dùng không có quyền. Chỉ dùng: ${actions.map(item => item.id).join(', ') || '(không có)'}.` };
  const validate = validator(action);
  const value = params && typeof params === 'object' && !Array.isArray(params) ? structuredClone(params) : {};
  if (!validate(value)) return { ok: false, error: `Tham số không hợp lệ cho ${id}: ${validate.errors.map(item => `${item.instancePath || '/'} ${item.message}`).join('; ')}` };
  const clean = String(label || '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim();
  const own = clean && clean.length <= MAX_LABEL ? clean : '';
  if (!action.label) return { ok: true, proposal: { id, params: value, label: own || action.title.slice(0, 80) } };
  // The host's fixed label; the proposed one is kept aside only to tell apart two buttons with the same label.
  return { ok: true, proposal: { id, params: value, label: action.label, ...(own && own !== action.label ? { hint: own } : {}) } };
}

// Final labels for one answer: the host's fixed label, except when two buttons would read the same
// (two points on the map): those show their own short label so the user can tell them apart.
function finalLabels(proposals) {
  const count = new Map();
  for (const proposal of proposals) count.set(proposal.label, (count.get(proposal.label) || 0) + 1);
  return proposals.map(({ hint, ...proposal }) => (hint && count.get(proposal.label) > 1 ? { ...proposal, label: hint } : proposal));
}

// Bare table name, case-insensitive: "[dbo].[T_RFLicense]", "dbo.T_RFLicense" and "t_rflicense" match.
const tableKey = value => String(value || '').replace(/[[\]]/g, '').split('.').pop().toLowerCase();

// Aligns proposals with the table(s) the answer's rows came from (see SOURCE_TABLES). Accepts either
// a single table name or an array of active table names. For each enum parameter that declares
// source tables: a value showing any of those tables is kept; otherwise, when there is a single
// candidate showing the table(s) it replaces the model's choice; a value declared for other
// tables with no unique replacement is dropped. Values the host left undeclared stay as proposed.
function alignSourceTables(actions, proposals, table) {
  const keys = (Array.isArray(table) ? table : [table]).map(tableKey).filter(Boolean);
  if (!keys.length) return proposals;
  const result = [];
  for (const proposal of proposals) {
    const action = actions.find(item => item.id === proposal.id);
    let params = proposal.params, keep = true;
    for (const [name, schema] of Object.entries(action?.params?.properties || {})) {
      const map = schema[SOURCE_TABLES];
      if (!map || !(name in (params || {}))) continue;
      const shows = value => (map[String(value)] || []).some(item => keys.includes(tableKey(item)));
      if (shows(params[name])) continue;
      const candidates = schema.enum.filter(shows);
      if (candidates.length === 1) params = { ...params, [name]: candidates[0] };
      else if (map[String(params[name])]) keep = false;
    }
    if (keep) result.push(params === proposal.params ? proposal : { ...proposal, params });
  }
  return result;
}

// For multi-table answers, ensures each active table (count > 0) has a list button when the host
// offers a list action with x-kh-source-tables for that table.
function listButtons(actions, activeTables = [], existing = [], labelForTable = null) {
  if (!Array.isArray(activeTables) || activeTables.length <= 1) return existing;
  const listAction = actions.find(action => {
    const props = action?.params?.properties || {};
    const req = action?.params?.required || [];
    return !req.includes('id') && Object.values(props).some(schema => schema[SOURCE_TABLES]);
  });
  if (!listAction) return existing;
  const [paramName, schema] = Object.entries(listAction.params.properties).find(([, prop]) => prop[SOURCE_TABLES]) || [];
  if (!paramName || !schema) return existing;
  const map = schema[SOURCE_TABLES];
  const shortLabel = (table, fallback) => {
    const raw = String((typeof labelForTable === 'function' ? labelForTable(table) : '') || fallback || '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim();
    if (!raw) return listAction.title.slice(0, MAX_LABEL);
    return raw.length > MAX_LABEL ? `${raw.slice(0, MAX_LABEL - 1).trimEnd()}…` : raw;
  };
  const activeByKey = new Map(activeTables.map(entry => [tableKey(entry?.table ?? entry), entry?.table ?? entry]));
  const merged = existing.map(item => {
    if (item.id !== listAction.id || item.hint || !listAction.label) return item;
    const rawTbl = (map[String(item.params?.[paramName])] || [])[0] || '';
    const tbl = activeByKey.get(tableKey(rawTbl)) || rawTbl;
    const hint = tbl ? shortLabel(tbl, item.params?.[paramName]) : '';
    return hint && hint !== item.label ? { ...item, hint } : item;
  });
  const covered = new Set(merged.filter(item => item.id === listAction.id).map(item => String(item.params?.[paramName] ?? '')));
  for (const entry of activeTables) {
    const key = tableKey(entry?.table ?? entry);
    if (!key) continue;
    const candidates = schema.enum.filter(value => (map[String(value)] || []).some(item => tableKey(item) === key));
    if (candidates.length !== 1) continue;
    const value = candidates[0];
    if (covered.has(String(value))) continue;
    const result = propose(actions, { action: listAction.id, params: { [paramName]: value }, label: shortLabel(entry?.table ?? entry, value) });
    if (result.ok) {
      covered.add(String(value));
      merged.push(result.proposal);
    }
  }
  return merged;
}

// Compact description of the actions for the model.
function describe(actions) {
  return actions.map(action => `- ${action.id}: ${action.description} Tham số (JSON Schema): ${JSON.stringify({ properties: action.params.properties, required: action.params.required || [] })}`).join('\n');
}

module.exports = { normalizeManifest, forUser, propose, finalLabels, alignSourceTables, listButtons, describe, MAX_LABEL, SOURCE_TABLES };
