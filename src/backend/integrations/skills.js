'use strict';
// Skills of an integration client (kh_skills): short instructions the host or the ai-project
// administrator writes to tune the assistant for that host's users without code changes —
// vocabulary, how to present an answer, which host action fits which request.
//
//   { "id": "map-layers", "name": "Lọc lớp bản đồ", "applies_to": ["actions"],
//     "when": { "paths": ["/Map"], "keywords": ["bản đồ", "trạm"], "always": false },
//     "requires_actions": ["map.filterBts"], "instructions": "…", "enabled": true }
//
// A skill is loaded for one question when it is enabled, the user is offered at least one of its
// requires_actions (if any), and one of its conditions holds: always, the page path starts with
// one of `paths`, or the question contains one of `keywords` (case and Vietnamese accents ignored).
// "answer" skills reach the answer prompts, "actions" skills the action planner.
// Skills only steer wording and choices: permissions, data scope and action checks stay in code.
const MAX_SKILLS = 20;
const MAX_INSTRUCTIONS = 2000;
const MAX_SELECTED = 5;
const MAX_SELECTED_CHARS = 6000;
const TARGETS = ['answer', 'actions'];
const ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ACTION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const FIELDS = ['id', 'name', 'applies_to', 'when', 'requires_actions', 'instructions', 'enabled'];
const WHEN_FIELDS = ['always', 'paths', 'keywords'];

function fail(message) { return Object.assign(new Error(message), { statusCode: 400 }); }
const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// Lower case, no Vietnamese accents, single spaces: "Bản Đồ" and "ban do" match.
function fold(text) {
  return String(text ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/gi, 'd').toLowerCase().replace(/\s+/g, ' ').trim();
}

function list(value, field, max, itemMax, test = item => item.trim().length > 0) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > max || value.some(item => typeof item !== 'string' || item.length > itemMax || !test(item))) {
    throw fail(`"${field}" phải là mảng tối đa ${max} chuỗi (mỗi chuỗi ≤ ${itemMax} ký tự).`);
  }
  return [...new Set(value.map(item => item.trim()))];
}

function normalizeSkill(value, index, label = `kh_skills[${index}]`) {
  const at = label;
  if (!isObject(value)) throw fail(`"${at}" phải là object.`);
  const unknown = Object.keys(value).filter(name => !FIELDS.includes(name));
  if (unknown.length) throw fail(`"${at}" không hỗ trợ: ${unknown.join(', ')}.`);
  if (typeof value.id !== 'string' || !ID.test(value.id)) throw fail(`"${at}.id" chỉ gồm chữ thường, số, ".", "_", "-" (1–64 ký tự).`);
  const name = typeof value.name === 'string' ? value.name.trim() : '';
  if (!name || name.length > 100) throw fail(`"${at}.name" phải có 1–100 ký tự.`);
  const instructions = typeof value.instructions === 'string' ? value.instructions.trim() : '';
  if (!instructions || instructions.length > MAX_INSTRUCTIONS) throw fail(`"${at}.instructions" phải có 1–${MAX_INSTRUCTIONS} ký tự.`);
  const appliesTo = value.applies_to === undefined ? [...TARGETS] : value.applies_to;
  if (!Array.isArray(appliesTo) || !appliesTo.length || appliesTo.some(item => !TARGETS.includes(item))) throw fail(`"${at}.applies_to" là mảng gồm "answer" và/hoặc "actions".`);
  const when = value.when === undefined ? {} : value.when;
  if (!isObject(when)) throw fail(`"${at}.when" phải là object.`);
  const unknownWhen = Object.keys(when).filter(name => !WHEN_FIELDS.includes(name));
  if (unknownWhen.length) throw fail(`"${at}.when" không hỗ trợ: ${unknownWhen.join(', ')}.`);
  if (when.always !== undefined && typeof when.always !== 'boolean') throw fail(`"${at}.when.always" là true/false.`);
  const paths = list(when.paths, `${at}.when.paths`, 20, 200, item => item.trim().startsWith('/'));
  const keywords = list(when.keywords, `${at}.when.keywords`, 50, 60).filter(item => fold(item));
  if (!when.always && !paths.length && !keywords.length) throw fail(`"${at}.when" cần "always": true, "paths" hoặc "keywords".`);
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') throw fail(`"${at}.enabled" là true/false.`);
  return {
    id: value.id, name, applies_to: [...new Set(appliesTo)],
    when: { ...(when.always ? { always: true } : {}), ...(paths.length ? { paths } : {}), ...(keywords.length ? { keywords } : {}) },
    ...(value.requires_actions !== undefined ? { requires_actions: list(value.requires_actions, `${at}.requires_actions`, 20, 64, item => ACTION_ID.test(item)) } : {}),
    instructions, enabled: value.enabled !== false
  };
}

function normalizeSkills(value) {
  if (!Array.isArray(value)) throw fail('"kh_skills" phải là mảng.');
  if (value.length > MAX_SKILLS) throw fail(`"kh_skills" tối đa ${MAX_SKILLS} skill.`);
  const skills = value.map((item, index) => normalizeSkill(item, index));
  const ids = new Set();
  for (const skill of skills) { if (ids.has(skill.id)) throw fail(`Trùng id skill: ${skill.id}.`); ids.add(skill.id); }
  return skills;
}

function matches(skill, { question, path, offered }) {
  if (!skill.enabled) return false;
  if (skill.requires_actions?.length && !skill.requires_actions.some(id => offered.has(id))) return false;
  if (skill.when.always) return true;
  const page = String(path || '').toLowerCase();
  if (page && (skill.when.paths || []).some(prefix => page.startsWith(prefix.toLowerCase()))) return true;
  const text = fold(question);
  return Boolean(text) && (skill.when.keywords || []).some(keyword => text.includes(fold(keyword)));
}

// A short reply ("tất cả", "loại nào cũng được", "của Viettel") says little by itself: its keywords
// are looked for in the last two messages too (the AI's question back and the request before it).
const SHORT_REPLY_WORDS = 4;
function matchText(question, history) {
  const words = fold(question).split(' ').filter(Boolean).length;
  if (words > SHORT_REPLY_WORDS || !Array.isArray(history) || !history.length) return question;
  const recent = history.filter(item => item && typeof item.content === 'string').slice(-2).map(item => item.content.slice(0, 400));
  return [question, ...recent].join('\n');
}

// Skills for one question, per target, in the order the client declared them.
function select(skills, { question = '', path = '', offered = [], history = [] } = {}) {
  question = matchText(question, history);
  const ids = new Set(offered.map(action => typeof action === 'string' ? action : action?.id).filter(Boolean));
  const result = { answer: [], actions: [] };
  for (const target of TARGETS) {
    let chars = 0;
    for (const skill of Array.isArray(skills) ? skills : []) {
      if (!skill.applies_to.includes(target) || !matches(skill, { question, path, offered: ids })) continue;
      if (result[target].length >= MAX_SELECTED) break;
      if (chars + skill.instructions.length > MAX_SELECTED_CHARS) continue;
      result[target].push({ id: skill.id, name: skill.name, instructions: skill.instructions });
      chars += skill.instructions.length;
    }
  }
  return result;
}

// "answer" skills for the ai-project chat page, which has no host client: those of every usable
// client that fit the question. No page path and no host actions there, so path-only skills and
// skills that need a host action are left out. Same limits as for one client; a skill two clients
// declare alike is taken once.
function forWorkspace(clients, { question = '', history = [] } = {}) {
  const chosen = [], seen = new Set();
  let chars = 0;
  for (const client of Array.isArray(clients) ? clients : []) {
    for (const skill of select(client?.kh_skills, { question, history }).answer) {
      const key = `${skill.id}\n${skill.instructions}`;
      if (seen.has(key) || chosen.length >= MAX_SELECTED || chars + skill.instructions.length > MAX_SELECTED_CHARS) continue;
      seen.add(key); chosen.push(skill); chars += skill.instructions.length;
    }
  }
  return chosen;
}

// Prompt text of the selected skills ('' when none).
function text(selected) {
  return (selected || []).map(skill => `- ${skill.name}: ${skill.instructions}`).join('\n');
}

// A client's own skills first, then the shared skills meant for it (shared_skills.js); an own skill
// keeps its id, so a shared skill with the same id is left out for that client.
function merge(own, shared) {
  const list = Array.isArray(own) ? own : [];
  const ids = new Set(list.map(skill => skill.id));
  return [...list, ...(Array.isArray(shared) ? shared : []).filter(skill => !ids.has(skill.id))];
}

module.exports = { normalizeSkill, normalizeSkills, select, forWorkspace, merge, text, fold, MAX_SKILLS, MAX_INSTRUCTIONS, MAX_SELECTED };
