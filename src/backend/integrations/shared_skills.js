'use strict';
// Shared skills: one library of assistant skills the ai-project administrator writes once and gives
// to the chat page, to embed widgets and to integration clients ("targets"). At question time an
// integration client gets its own kh_skills first, then the shared skills meant for it; the chat page
// and the widgets get the "answer" shared skills meant for them. A skill has the same fields and
// rules as kh_skills (skills.js); it only steers wording and choices, never permissions or data scope.
//
//   { "id": "giay-phep", "name": "Giấy phép", "applies_to": ["answer"], "when": { "keywords": ["giấy phép"] },
//     "instructions": "…", "enabled": true, "targets": { "chat": true, "clients": ["*"], "embeds": ["<embed id>"] } }
//
// "*" in clients or embeds means every client or every widget, also those added later.
const StorageHelper = require('../utils/storage_helper');
const skills = require('./skills');

const FILE = 'shared_skills.json';
const MAX_SHARED = 100;
const ALL = '*';
const TARGET_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const TARGET_FIELDS = ['chat', 'clients', 'embeds'];

function fail(message, statusCode = 400) { return Object.assign(new Error(message), { statusCode }); }
const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function targetList(value, field) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 200 || value.some(item => typeof item !== 'string' || (item !== ALL && !TARGET_ID.test(item)))) {
    throw fail(`"targets.${field}" là mảng mã (hoặc "*" cho tất cả).`);
  }
  return value.includes(ALL) ? [ALL] : [...new Set(value)];
}

function normalizeTargets(value) {
  const targets = value === undefined ? {} : value;
  if (!isObject(targets)) throw fail('"targets" phải là object.');
  const unknown = Object.keys(targets).filter(name => !TARGET_FIELDS.includes(name));
  if (unknown.length) throw fail(`"targets" không hỗ trợ: ${unknown.join(', ')}.`);
  if (targets.chat !== undefined && typeof targets.chat !== 'boolean') throw fail('"targets.chat" là true/false.');
  return { chat: targets.chat === true, clients: targetList(targets.clients, 'clients'), embeds: targetList(targets.embeds, 'embeds') };
}

function normalize(value, existing = null) {
  if (!isObject(value)) throw fail('Skill phải là object JSON.');
  const { targets, created_at: _created, updated_at: _updated, ...rest } = value;
  const skill = skills.normalizeSkill(rest, 0, 'skill');
  const now = new Date().toISOString();
  return { ...skill, targets: normalizeTargets(targets), created_at: existing?.created_at || now, updated_at: now };
}

const aimsAt = (list, id) => Array.isArray(list) && (list.includes(ALL) || list.includes(id));
// The fields select() reads: the stored record without its targets and dates.
const plain = ({ targets: _targets, created_at: _created, updated_at: _updated, ...skill }) => skill;

class SharedSkills {
  constructor() {
    StorageHelper.bind(this, 'items', FILE, []);
  }

  persist() { StorageHelper.saveJson(FILE, this.items); }

  list() { return Array.isArray(this.items) ? this.items : []; }

  get(id) { return this.list().find(skill => skill.id === id) || null; }

  create(value) {
    const skill = normalize(value);
    if (this.get(skill.id)) throw fail(`Đã có skill dùng chung "${skill.id}".`, 409);
    if (this.list().length >= MAX_SHARED) throw fail(`Thư viện tối đa ${MAX_SHARED} skill dùng chung.`);
    this.items = [...this.list(), skill];
    this.persist();
    return skill;
  }

  update(id, value) {
    const existing = this.get(id);
    if (!existing) throw fail('Không tìm thấy skill dùng chung.', 404);
    if (isObject(value) && value.id !== undefined && value.id !== id) throw fail('Không đổi được mã skill.');
    const skill = normalize({ ...(isObject(value) ? value : {}), id }, existing);
    this.items = this.list().map(item => item.id === id ? skill : item);
    this.persist();
    return skill;
  }

  remove(id) {
    if (!this.get(id)) throw fail('Không tìm thấy skill dùng chung.', 404);
    this.items = this.list().filter(item => item.id !== id);
    this.persist();
  }

  // The shared skills meant for one integration client, the chat page or one widget.
  forClient(clientId) { return this.list().filter(skill => aimsAt(skill.targets?.clients, clientId)).map(plain); }
  forChat() { return this.list().filter(skill => skill.targets?.chat === true).map(plain); }
  forEmbed(embedId) { return this.list().filter(skill => aimsAt(skill.targets?.embeds, embedId)).map(plain); }
}

module.exports = new SharedSkills();
module.exports.FILE = FILE;
module.exports.ALL = ALL;
module.exports.MAX_SHARED = MAX_SHARED;
module.exports.normalize = normalize;
