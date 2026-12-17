'use strict';
// Admin endpoints of the skill page: every skill in one place (shared library + each integration
// client's own kh_skills), shared skill editing, moving a client skill into the library, and a trial
// that shows which skills one question would get. Called from routes.handleAdmin (admin only).
//   GET    /api/integrations/skills                 overview
//   POST   /api/integrations/skills/test            { target: chat|client|embed, id, question, path }
//   POST   /api/integrations/skills/shared          create a shared skill
//   PUT    /api/integrations/skills/shared/:id      replace a shared skill
//   DELETE /api/integrations/skills/shared/:id
//   POST   /api/integrations/skills/share           { clientId, skillId }: move a client skill into the library
const clients = require('./clients');
const skills = require('./skills');
const shared = require('./shared_skills');

const MAX_TRIAL_QUESTION = 2000;
const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

function overview() {
  const embeds = require('../services/embed_chat_service').getConfigs();
  return {
    shared: shared.list(),
    clients: clients.list().map(client => ({
      client_id: client.client_id, client_name: client.client_name, is_active: client.is_active === true,
      usable: Boolean(clients.usable(client)), environment: client.kh_environment, skills: client.kh_skills || [],
      actions: (client.kh_action_manifest?.actions || []).map(action => ({ id: action.id, title: action.title }))
    })),
    embeds: embeds.map(embed => ({ id: embed.id, name: embed.name, isActive: embed.isActive === true })),
    limits: { perClient: skills.MAX_SKILLS, shared: shared.MAX_SHARED, instructions: skills.MAX_INSTRUCTIONS, selected: skills.MAX_SELECTED }
  };
}

const tag = (skill, source) => ({ id: skill.id, name: skill.name, source });

// The skills one question would get, with where each comes from. On a client every action of its
// manifest counts as offered (the real user may be offered fewer).
function trial(body = {}) {
  const target = body.target;
  const question = String(body.question || '').trim().slice(0, MAX_TRIAL_QUESTION);
  if (!question) throw fail('Nhập câu hỏi để thử.');
  if (target === 'client') {
    const client = clients.get(String(body.id || ''));
    if (!client) throw fail('Không tìm thấy client.', 404);
    const own = new Set((client.kh_skills || []).map(skill => skill.id));
    const offered = (client.kh_action_manifest?.actions || []).map(action => action.id);
    const result = skills.select(skills.merge(client.kh_skills, shared.forClient(client.client_id)), { question, path: String(body.path || ''), offered });
    const source = skill => own.has(skill.id) ? { kind: 'client', id: client.client_id } : { kind: 'shared' };
    return { answer: result.answer.map(skill => tag(skill, source(skill))), actions: result.actions.map(skill => tag(skill, source(skill))),
      prompt: { answer: skills.text(result.answer), actions: skills.text(result.actions) } };
  }
  if (target === 'embed') {
    const id = String(body.id || '');
    if (!require('../services/embed_chat_service').getConfigs().some(embed => embed.id === id)) throw fail('Không tìm thấy widget.', 404);
    const result = skills.select(shared.forEmbed(id), { question });
    return { answer: result.answer.map(skill => tag(skill, { kind: 'shared' })), actions: [], prompt: { answer: skills.text(result.answer), actions: '' } };
  }
  if (target !== 'chat') throw fail('"target" là chat, client hoặc embed.');
  // As host_guidance.setWorkspace on a question to the default SQL source.
  const sources = [{ source: { kind: 'shared' }, kh_skills: shared.forChat() },
    ...clients.list().filter(client => clients.usable(client)).map(client => ({ source: { kind: 'client', id: client.client_id }, kh_skills: client.kh_skills }))];
  const chosen = skills.forWorkspace(sources, { question });
  const origin = skill => sources.find(item => (item.kh_skills || []).some(own => own.id === skill.id && own.instructions === skill.instructions))?.source || { kind: 'shared' };
  return { answer: chosen.map(skill => tag(skill, origin(skill))), actions: [], prompt: { answer: skills.text(chosen), actions: '' } };
}

// Moves one client skill into the library, aimed at that client only, in one storage operation.
function share(body = {}) {
  const client = clients.get(String(body.clientId || ''));
  if (!client) throw fail('Không tìm thấy client.', 404);
  const skill = (client.kh_skills || []).find(item => item.id === body.skillId);
  if (!skill) throw fail('Không tìm thấy skill của client.', 404);
  const created = shared.create({ ...skill, targets: { chat: false, clients: [client.client_id], embeds: [] } });
  clients.setSkills(client.client_id, client.kh_skills.filter(item => item.id !== skill.id));
  return created;
}

async function handle(req, res, pathname, { readJsonBody, sendJson, audit }) {
  if (pathname !== '/api/integrations/skills' && !pathname.startsWith('/api/integrations/skills/')) return false;
  if (pathname === '/api/integrations/skills' && req.method === 'GET') {
    sendJson(res, 200, { status: 'success', ...overview() });
    return true;
  }
  if (pathname === '/api/integrations/skills/test' && req.method === 'POST') {
    sendJson(res, 200, { status: 'success', ...trial(await readJsonBody(req)) });
    return true;
  }
  if (pathname === '/api/integrations/skills/share' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const skill = share(body);
    audit(`Đưa skill ${skill.id} của client ${body.clientId} vào thư viện dùng chung.`, { clientId: body.clientId, skillId: skill.id });
    sendJson(res, 201, { status: 'success', skill });
    return true;
  }
  if (pathname === '/api/integrations/skills/shared' && req.method === 'POST') {
    const skill = shared.create(await readJsonBody(req));
    audit(`Tạo skill dùng chung ${skill.id}.`, { skillId: skill.id });
    sendJson(res, 201, { status: 'success', skill });
    return true;
  }
  const match = /^\/api\/integrations\/skills\/shared\/([^/]+)$/.exec(pathname);
  if (match) {
    const id = decodeURIComponent(match[1]);
    if (req.method === 'PUT') {
      const skill = shared.update(id, await readJsonBody(req));
      audit(`Cập nhật skill dùng chung ${id}.`, { skillId: id });
      sendJson(res, 200, { status: 'success', skill });
      return true;
    }
    if (req.method === 'DELETE') {
      shared.remove(id);
      audit(`Xóa skill dùng chung ${id}.`, { skillId: id });
      sendJson(res, 200, { status: 'success' });
      return true;
    }
  }
  sendJson(res, 404, { status: 'error', message: 'Không tìm thấy.' });
  return true;
}

module.exports = { handle, overview, trial, share };
