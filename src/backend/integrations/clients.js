'use strict';
// Registry of integration clients (host systems). Field names follow RFC 7591
// (client metadata); platform-specific fields carry the "kh_" prefix.
const StorageHelper = require('../utils/storage_helper');
const config = require('./config');
const jwt = require('./jwt');
const limits = require('./limits');
const dataScope = require('./data_scope');

const FILE = 'integration_clients.json';
const CLIENT_ID = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const MAX_KEYS = 5;
const MAX_DOCUMENT_BYTES = 256 * 1024;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function fail(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

function text(value, field, max, required = false) {
  if (value === undefined || value === null || value === '') {
    if (required) throw fail(`Thiếu "${field}".`);
    return undefined;
  }
  if (typeof value !== 'string' || value.length > max) throw fail(`"${field}" phải là chuỗi tối đa ${max} ký tự.`);
  return value.trim();
}

function isLocal(url) {
  return LOCAL_HOSTS.has(url.hostname);
}

// https only; http allowed for localhost in a development client.
function checkedUrl(value, field, environment) {
  let url;
  try { url = new URL(String(value)); } catch { throw fail(`"${field}" không phải địa chỉ hợp lệ.`); }
  if (url.username || url.password || url.hash) throw fail(`"${field}" không được chứa tài khoản hoặc "#".`);
  if (url.protocol === 'https:') return url;
  if (url.protocol === 'http:' && environment === 'development' && isLocal(url)) return url;
  throw fail(`"${field}" phải dùng HTTPS${environment === 'development' ? ' (hoặc http://localhost cho client dev)' : ''}.`);
}

function normalizeJwks(value) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.keys) || !value.keys.length) throw fail('"jwks" phải có dạng {"keys":[...]} và ít nhất một khóa.');
  if (value.keys.length > MAX_KEYS) throw fail(`"jwks" tối đa ${MAX_KEYS} khóa.`);
  const kids = new Set();
  const keys = value.keys.map(jwk => {
    try { jwt.publicKeyFromJwk(jwk); } catch (error) { throw fail(error.message); }
    if (kids.has(jwk.kid)) throw fail(`Trùng "kid": ${jwk.kid}.`);
    kids.add(jwk.kid);
    const kept = jwk.kty === 'RSA' ? { kty: 'RSA', n: jwk.n, e: jwk.e } : { kty: 'EC', crv: jwk.crv, x: jwk.x, y: jwk.y };
    return { ...kept, kid: jwk.kid, use: 'sig', ...(jwk.alg ? { alg: jwk.alg } : {}) };
  });
  return { keys };
}

function normalizeScope(value) {
  const scopes = [...new Set(String(value || '').split(/\s+/).filter(Boolean))];
  if (!scopes.length) throw fail('"scope" cần ít nhất một quyền.');
  const unknown = scopes.filter(scope => !config.SCOPES.includes(scope));
  if (unknown.length) throw fail(`"scope" không hỗ trợ: ${unknown.join(', ')}.`);
  return scopes.join(' ');
}

function normalizeOrigins(value, environment) {
  if (!Array.isArray(value) || !value.length) throw fail('"kh_allowed_origins" cần ít nhất một domain.');
  return [...new Set(value.map(origin => {
    const url = checkedUrl(origin, 'kh_allowed_origins', environment);
    if (url.pathname !== '/' || url.search) throw fail(`Origin chỉ gồm giao thức, tên miền và cổng: ${origin}`);
    return url.origin.toLowerCase();
  }))];
}

// The data the client's users may read through AI comes from an account role
// (made of function groups), as for an embedded widget. Admin is never allowed.
function normalizeRole(value) {
  const roleId = value === undefined || value === null || value === '' ? 'khach_widget' : String(value);
  const role = require('../services/account_roles').get(roleId);
  if (!role || role.id === 'admin') throw fail('"kh_role" phải là một vai trò có sẵn (không phải admin).');
  return role.id;
}

// Free-form documents are validated by their own phases (actions, data scope);
// here they only need to be objects of a sane size.
function document(value, field) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) throw fail(`"${field}" phải là object.`);
  if (Buffer.byteLength(JSON.stringify(value)) > MAX_DOCUMENT_BYTES) throw fail(`"${field}" vượt ${MAX_DOCUMENT_BYTES / 1024} KB.`);
  return value;
}

// The assistant's own persona for this client's users (kh_persona): name, role, tone and extra
// instructions. Without it the shared persona is used. Plain text, no secrets.
const PERSONA_TONES = ['professional_friendly', 'formal', 'friendly', 'creative'];
function normalizePersona(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw fail('"kh_persona" phải là object JSON.');
  const unknown = Object.keys(value).filter(key => !['name', 'role', 'tone', 'instructions'].includes(key));
  if (unknown.length) throw fail(`"kh_persona" không hỗ trợ: ${unknown.join(', ')}.`);
  const persona = { name: text(value.name, 'kh_persona.name', 60, true) };
  if (value.role !== undefined) persona.role = text(value.role, 'kh_persona.role', 200, true);
  if (value.tone !== undefined) {
    if (!PERSONA_TONES.includes(value.tone)) throw fail(`"kh_persona.tone" là một trong: ${PERSONA_TONES.join(', ')}.`);
    persona.tone = value.tone;
  }
  const instructions = text(value.instructions, 'kh_persona.instructions', 4000);
  if (instructions) persona.instructions = instructions;
  return persona;
}

function hiddenColumns(value) {
  if (value === undefined || value === null) return {};
  const columns = dataScope.normalizeHiddenColumns(value);
  return columns.length ? { kh_hidden_columns: columns } : {};
}

// Registration fields set by the ai-project admin, not by the host system (see IntegrationClients.update).
const ADMIN_FIELDS = ['kh_role', 'kh_limits', 'kh_skills'];

function normalize(data, existing = null) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw fail('Metadata client phải là object JSON.');
  const clientId = existing ? existing.client_id : text(data.client_id, 'client_id', 64, true);
  if (!CLIENT_ID.test(clientId)) throw fail('"client_id" chỉ gồm chữ thường, số, dấu chấm, gạch ngang, gạch dưới (2–64 ký tự).');
  const environment = data.kh_environment === undefined ? 'production' : data.kh_environment;
  if (!['production', 'development'].includes(environment)) throw fail('"kh_environment" là "production" hoặc "development".');
  const grantTypes = data.grant_types === undefined ? [config.JWT_BEARER] : data.grant_types;
  if (!Array.isArray(grantTypes) || grantTypes.length !== 1 || grantTypes[0] !== config.JWT_BEARER) throw fail(`"grant_types" chỉ hỗ trợ ["${config.JWT_BEARER}"].`);
  const authMethod = data.token_endpoint_auth_method === undefined ? 'none' : data.token_endpoint_auth_method;
  if (authMethod !== 'none') throw fail('"token_endpoint_auth_method" phải là "none" (client được xác thực bằng chữ ký của thẻ xác nhận).');
  const hasJwks = data.jwks !== undefined && data.jwks !== null, hasUri = Boolean(data.jwks_uri);
  if (hasJwks === hasUri) throw fail('Khai đúng một trong hai: "jwks" (dán khóa) hoặc "jwks_uri".');
  if (data.kh_action_manifest && data.kh_action_manifest_uri) throw fail('Khai một trong hai: "kh_action_manifest" hoặc "kh_action_manifest_uri".');
  const contacts = data.contacts === undefined ? undefined : data.contacts;
  if (contacts !== undefined && (!Array.isArray(contacts) || contacts.some(item => typeof item !== 'string' || item.length > 200))) throw fail('"contacts" là mảng chuỗi.');
  const now = new Date().toISOString();
  const client = {
    client_id: clientId,
    client_name: text(data.client_name, 'client_name', 200, true),
    grant_types: [config.JWT_BEARER],
    token_endpoint_auth_method: 'none',
    scope: normalizeScope(data.scope),
    ...(hasJwks ? { jwks: normalizeJwks(data.jwks) } : { jwks_uri: checkedUrl(data.jwks_uri, 'jwks_uri', environment).href }),
    ...(contacts ? { contacts } : {}),
    ...(data.software_id ? { software_id: text(data.software_id, 'software_id', 200) } : {}),
    ...(data.software_version ? { software_version: text(data.software_version, 'software_version', 50) } : {}),
    kh_environment: environment,
    kh_allowed_origins: normalizeOrigins(data.kh_allowed_origins, environment),
    kh_role: normalizeRole(data.kh_role),
    ...(data.kh_action_manifest ? { kh_action_manifest: require('./actions').normalizeManifest(data.kh_action_manifest) } : {}),
    ...(data.kh_action_manifest_uri ? { kh_action_manifest_uri: checkedUrl(data.kh_action_manifest_uri, 'kh_action_manifest_uri', environment).href } : {}),
    ...(data.kh_persona ? { kh_persona: normalizePersona(data.kh_persona) } : {}),
    ...(data.kh_data_scope_mapping ? { kh_data_scope_mapping: dataScope.normalizeMapping(document(data.kh_data_scope_mapping, 'kh_data_scope_mapping')) } : {}),
    ...(data.kh_entitlement_tables ? { kh_entitlement_tables: dataScope.normalizeEntitlementTables(document(data.kh_entitlement_tables, 'kh_entitlement_tables')) } : {}),
    ...hiddenColumns(data.kh_hidden_columns),
    ...(Array.isArray(data.kh_skills) && !data.kh_skills.length ? {} : data.kh_skills !== undefined && data.kh_skills !== null ? { kh_skills: require('./skills').normalizeSkills(data.kh_skills) } : {}),
    is_active: existing ? existing.is_active : data.is_active !== false,
    created_at: existing?.created_at || now,
    updated_at: now
  };
  let ownLimits;
  try { ownLimits = limits.normalize(data.kh_limits); } catch (error) { throw fail(error.message); }
  if (ownLimits) client.kh_limits = ownLimits;
  return client;
}

class IntegrationClients {
  constructor() {
    StorageHelper.bind(this, 'clients', FILE, []);
  }

  persist() {
    StorageHelper.saveJson(FILE, this.clients);
  }

  list() {
    return this.clients;
  }

  get(clientId) {
    return this.clients.find(client => client.client_id === clientId) || null;
  }

  // Usable for tokens: switched on, and a development client only while the
  // server runs in development mode.
  usable(clientId) {
    const client = typeof clientId === 'string' ? this.get(clientId) : clientId;
    if (!client || client.is_active !== true) return null;
    if (client.kh_environment === 'development' && !config.devMode()) return null;
    return client;
  }

  allowsOrigin(origin) {
    const value = String(origin || '').toLowerCase();
    return Boolean(value) && this.clients.some(client => this.usable(client) && client.kh_allowed_origins.includes(value));
  }

  create(data) {
    const client = normalize(data);
    if (this.get(client.client_id)) throw fail(`Đã có client "${client.client_id}".`, 409);
    this.clients.push(client);
    this.persist();
    return client;
  }

  // The host owns its metadata (keys, origins, actions, data scope, persona) and sends it again after a change;
  // the ai-project admin owns ADMIN_FIELDS (role ceiling, limits, skills). A field of ADMIN_FIELDS absent from
  // the update keeps its current value, so pasting the host's export again never wipes the admin's settings.
  // Send it to change it (null or [] clears limits / skills).
  update(clientId, data) {
    const existing = this.get(clientId);
    if (!existing) throw fail('Không tìm thấy client.', 404);
    if (data?.client_id && data.client_id !== clientId) throw fail('Không đổi được "client_id".');
    const merged = data && typeof data === 'object' && !Array.isArray(data) ? { ...data } : data;
    if (merged && typeof merged === 'object') for (const field of ADMIN_FIELDS) {
      if (!(field in merged) && existing[field] !== undefined) merged[field] = structuredClone(existing[field]);
    }
    const client = normalize(merged, existing);
    this.clients = this.clients.map(item => item.client_id === clientId ? client : item);
    this.persist();
    return client;
  }

  // Skills only (the admin's skill editor): the rest of the registration stays as it is.
  setSkills(clientId, skills) {
    const existing = this.get(clientId);
    if (!existing) throw fail('Không tìm thấy client.', 404);
    if (!Array.isArray(skills)) throw fail('"kh_skills" phải là một mảng skill.');
    const { kh_skills: _old, ...rest } = existing;
    const client = normalize({ ...structuredClone(rest), ...(skills.length ? { kh_skills: skills } : {}) }, existing);
    this.clients = this.clients.map(item => item.client_id === clientId ? client : item);
    this.persist();
    return client;
  }

  setActive(clientId, isActive) {
    const client = this.get(clientId);
    if (!client) throw fail('Không tìm thấy client.', 404);
    client.is_active = isActive === true;
    client.updated_at = new Date().toISOString();
    this.persist();
    return client;
  }

  remove(clientId) {
    const before = this.clients.length;
    this.clients = this.clients.filter(client => client.client_id !== clientId);
    if (this.clients.length === before) throw fail('Không tìm thấy client.', 404);
    this.persist();
  }
}

module.exports = new IntegrationClients();
module.exports.normalize = normalize;
module.exports.normalizePersona = normalizePersona;
module.exports.FILE = FILE;
module.exports.ADMIN_FIELDS = ADMIN_FIELDS;
