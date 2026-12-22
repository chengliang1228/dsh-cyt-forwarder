// 端点组：海外代理 + 港口主数据（P2，方案文档 §3 P2）
// 由 server.js 末尾 require 注入，不改动 server.js 主体。
// 访问控制：GET 全员可读；POST/PUT/DELETE 仅管理员（主数据集中管控）。
const { data, persist, newId } = require('./store');
const auth = require('./auth');
const { authUser, requireMain, requireAdmin, adminOnly } = auth;
const notify = require('./notify');
const { httpError, logOp } = notify;

// 海外代理服务能力枚举 / 港口类型枚举
const AGENT_SERVICES = ['FREIGHT', 'CUSTOMS', 'DOOR', 'WAREHOUSE', 'OTHER'];
const AGENT_SERVICE_NAMES = { FREIGHT: '海运/内陆运输', CUSTOMS: '报关', DOOR: '门到门派送', WAREHOUSE: '仓储', OTHER: '其他' };
const PORT_TYPES = ['ORIGIN', 'DEST', 'BOTH'];
const PORT_TYPE_NAMES = { ORIGIN: '起运港', DEST: '目的港', BOTH: '通用' };

function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.extra) Object.assign(body, e.extra);
  res.status((e && e.status) || 500).json(body);
}
function str(v, max) { const s = String(v == null ? '' : v).trim(); return max ? s.slice(0, max) : s; }

module.exports = function register(app) {

  // ===================== 海外代理 overseasAgents =====================

  // 1. GET /api/overseas-agents —— 列表（全员可读，支持 country/port 过滤）
  app.get('/api/overseas-agents', authUser, notify.requireModule('masters'), (req, res) => {
    let list = Object.values(data.overseasAgents || {}).filter(a => !a.deleted);
    const qc = String(req.query.country || ''); if (qc) list = list.filter(a => a.country === qc);
    const qp = String(req.query.port || ''); if (qp) list = list.filter(a => a.port === qp);
    // 契约修复：插件 agentList 暴露 q（代理搜索），此前后端不读 q → 搜索无效（235 → 235）。
    const q = String(req.query.q || '').trim().toLowerCase();
    // 注意：代理的主显示字段是 agentName（POST /api/overseas-agents 存的就是 agentName），
    // 只搜 a.name 会漏掉全部真实记录 —— 这正是同一类「字段名想当然」的漏网之鱼。
    if (q) list = list.filter(a => [a.agentName, a.name, a.contact, a.country, a.port, a.phone, a.email, a.wechat, a.note, a.rateCard]
      .concat(Array.isArray(a.services) ? a.services : [])
      .some(v => typeof v === 'string' && v.toLowerCase().includes(q)));
    list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    res.json({
      agents: list,
      services: AGENT_SERVICES.map(k => ({ key: k, name: AGENT_SERVICE_NAMES[k] }))
    });
  });

  // 2. POST /api/overseas-agents —— 新建（仅管理员）
  app.post('/api/overseas-agents', authUser, notify.requireModule('masters'), adminOnly, (req, res) => {
    try {
      const b = req.body || {};
      const agentName = str(b.agentName, 120);
      if (!agentName) throw httpError(400, 'invalid_agent_name');
      const country = str(b.country, 60);
      if (!country) throw httpError(400, 'invalid_country');
      const services = Array.isArray(b.services)
        ? b.services.map(x => String(x)).filter(x => AGENT_SERVICES.indexOf(x) >= 0).slice(0, 10)
        : [];
      const now = Date.now();
      const id = newId('agent');
      const agent = {
        id, agentName, country, port: str(b.port, 60),
        contact: str(b.contact, 60), phone: str(b.phone, 40), email: str(b.email, 80),
        services, rateCard: str(b.rateCard, 500), note: str(b.note, 500),
        createdBy: req.user.id, createdAt: now, updatedAt: now, deleted: false
      };
      data.overseasAgents[id] = agent;
      persist();
      logOp(req.user, {
        action: 'CREATE', entity: 'OVERSEAS_AGENT', entityId: id,
        summary: '新建海外代理 ' + agentName + '（' + country + '）', detail: { country, port: agent.port }
      });
      persist();
      res.json({ agent });
    } catch (e) { fail(res, e); }
  });

  // 3. PUT /api/overseas-agents/:id —— 更新（仅管理员）
  app.put('/api/overseas-agents/:id', authUser, notify.requireModule('masters'), adminOnly, (req, res) => {
    try {
      const agent = data.overseasAgents[req.params.id];
      if (!agent || agent.deleted) throw httpError(404, 'not_found');
      const b = req.body || {};
      if (b.agentName !== undefined) { const n = str(b.agentName, 120); if (!n) throw httpError(400, 'invalid_agent_name'); agent.agentName = n; }
      if (b.country !== undefined) { const c = str(b.country, 60); if (!c) throw httpError(400, 'invalid_country'); agent.country = c; }
      if (b.port !== undefined) agent.port = str(b.port, 60);
      if (b.contact !== undefined) agent.contact = str(b.contact, 60);
      if (b.phone !== undefined) agent.phone = str(b.phone, 40);
      if (b.email !== undefined) agent.email = str(b.email, 80);
      if (b.rateCard !== undefined) agent.rateCard = str(b.rateCard, 500);
      if (b.note !== undefined) agent.note = str(b.note, 500);
      if (b.services !== undefined && Array.isArray(b.services)) {
        agent.services = b.services.map(x => String(x)).filter(x => AGENT_SERVICES.indexOf(x) >= 0).slice(0, 10);
      }
      agent.updatedAt = Date.now();
      persist();
      logOp(req.user, { action: 'UPDATE', entity: 'OVERSEAS_AGENT', entityId: agent.id, summary: '修改海外代理 ' + agent.agentName });
      persist();
      res.json({ agent });
    } catch (e) { fail(res, e); }
  });

  // 4. DELETE /api/overseas-agents/:id —— 软删（仅管理员）
  app.delete('/api/overseas-agents/:id', authUser, notify.requireModule('masters'), adminOnly, (req, res) => {
    const agent = data.overseasAgents[req.params.id];
    if (!agent || agent.deleted) return res.status(404).json({ error: 'not_found' });
    agent.deleted = true; agent.updatedAt = Date.now();
    persist();
    logOp(req.user, { action: 'DELETE', entity: 'OVERSEAS_AGENT', entityId: agent.id, summary: '删除海外代理 ' + agent.agentName });
    persist();
    res.json({ ok: true });
  });

  // ===================== 港口 ports =====================

  // 5. GET /api/ports —— 列表（全员可读，支持 type/country 过滤）
  app.get('/api/ports', authUser, notify.requireModule('masters'), (req, res) => {
    let list = Object.values(data.ports || {}).filter(p => !p.deleted);
    const qt = String(req.query.type || ''); if (qt) list = list.filter(p => p.type === qt);
    const qc = String(req.query.country || ''); if (qc) list = list.filter(p => p.country === qc);
    // 契约修复：插件 portList 暴露 q（港口搜索），此前后端根本不读 q → 关键词被静默丢弃，
    // 实测输入不存在的关键词返回条数不变（162 → 162）。现按中英文名 + 港口代码模糊匹配。
    const q = String(req.query.q || '').trim().toLowerCase();
    if (q) list = list.filter(p => [p.name, p.nameEn, p.englishName, p.cnName, p.code, p.country, p.remark, p.note]
      .some(v => typeof v === 'string' && v.toLowerCase().includes(q)));
    list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    res.json({
      ports: list,
      portTypes: PORT_TYPES.map(k => ({ key: k, name: PORT_TYPE_NAMES[k] }))
    });
  });

  // 6. POST /api/ports —— 新建（仅管理员）
  app.post('/api/ports', authUser, notify.requireModule('masters'), adminOnly, (req, res) => {
    try {
      const b = req.body || {};
      const name = str(b.name, 60);
      if (!name) throw httpError(400, 'invalid_name');
      const code = str(b.code, 20).toUpperCase();
      if (!code) throw httpError(400, 'invalid_code');
      // 同 code 唯一（未删）
      const dup = Object.values(data.ports || {}).some(p => !p.deleted && p.code === code);
      if (dup) throw httpError(409, 'port_code_exists');
      const type = String(b.type || 'BOTH');
      if (PORT_TYPES.indexOf(type) < 0) throw httpError(400, 'invalid_type');
      const now = Date.now();
      const id = newId('port');
      const port = {
        id, name, code, country: str(b.country, 60), type,
        note: str(b.note, 500),
        createdBy: req.user.id, createdAt: now, updatedAt: now, deleted: false
      };
      data.ports[id] = port;
      persist();
      logOp(req.user, {
        action: 'CREATE', entity: 'PORT', entityId: id,
        summary: '新建港口 ' + name + '（' + code + '）', detail: { code, country: port.country }
      });
      persist();
      res.json({ port });
    } catch (e) { fail(res, e); }
  });

  // 7. PUT /api/ports/:id —— 更新（仅管理员）
  app.put('/api/ports/:id', authUser, notify.requireModule('masters'), adminOnly, (req, res) => {
    try {
      const port = data.ports[req.params.id];
      if (!port || port.deleted) throw httpError(404, 'not_found');
      const b = req.body || {};
      if (b.name !== undefined) { const n = str(b.name, 60); if (!n) throw httpError(400, 'invalid_name'); port.name = n; }
      if (b.code !== undefined) { const c = str(b.code, 20).toUpperCase(); if (!c) throw httpError(400, 'invalid_code'); port.code = c; }
      if (b.country !== undefined) port.country = str(b.country, 60);
      if (b.note !== undefined) port.note = str(b.note, 500);
      if (b.type !== undefined) { if (PORT_TYPES.indexOf(String(b.type)) < 0) throw httpError(400, 'invalid_type'); port.type = String(b.type); }
      port.updatedAt = Date.now();
      persist();
      logOp(req.user, { action: 'UPDATE', entity: 'PORT', entityId: port.id, summary: '修改港口 ' + port.name });
      persist();
      res.json({ port });
    } catch (e) { fail(res, e); }
  });

  // 8. DELETE /api/ports/:id —— 软删（仅管理员）
  app.delete('/api/ports/:id', authUser, notify.requireModule('masters'), adminOnly, (req, res) => {
    const port = data.ports[req.params.id];
    if (!port || port.deleted) return res.status(404).json({ error: 'not_found' });
    port.deleted = true; port.updatedAt = Date.now();
    persist();
    logOp(req.user, { action: 'DELETE', entity: 'PORT', entityId: port.id, summary: '删除港口 ' + port.name });
    persist();
    res.json({ ok: true });
  });

  // ===================== 船公司 carriers =====================

  // 9. GET /api/carriers —— 列表（全员可读）
  app.get('/api/carriers', authUser, notify.requireModule('masters'), (req, res) => {
    let list = Object.values(data.carriers || {}).filter(c => !c.deleted);
    const q = String(req.query.q || ''); if (q) list = list.filter(c => (c.name || '').indexOf(q) >= 0 || (c.code || '').indexOf(q.toUpperCase()) >= 0);
    list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    res.json({ carriers: list });
  });

  // 10. POST /api/carriers —— 新建（仅管理员）
  app.post('/api/carriers', authUser, notify.requireModule('masters'), adminOnly, (req, res) => {
    try {
      const b = req.body || {};
      const name = str(b.name, 60);
      if (!name) throw httpError(400, 'invalid_name');
      const code = str(b.code, 20).toUpperCase();
      if (!code) throw httpError(400, 'invalid_code');
      const dup = Object.values(data.carriers || {}).some(c => !c.deleted && c.code === code);
      if (dup) throw httpError(409, 'carrier_code_exists');
      const now = Date.now();
      const id = newId('carrier');
      const carrier = {
        id, name, code, country: str(b.country, 60), note: str(b.note, 500),
        createdBy: req.user.id, createdAt: now, updatedAt: now, deleted: false
      };
      data.carriers[id] = carrier;
      persist();
      logOp(req.user, { action: 'CREATE', entity: 'CARRIER', entityId: id, summary: '新建船公司 ' + name + '（' + code + '）', detail: { code, country: carrier.country } });
      persist();
      res.json({ carrier });
    } catch (e) { fail(res, e); }
  });

  // 11. PUT /api/carriers/:id —— 更新（仅管理员）
  app.put('/api/carriers/:id', authUser, notify.requireModule('masters'), adminOnly, (req, res) => {
    try {
      const carrier = data.carriers[req.params.id];
      if (!carrier || carrier.deleted) throw httpError(404, 'not_found');
      const b = req.body || {};
      if (b.name !== undefined) { const n = str(b.name, 60); if (!n) throw httpError(400, 'invalid_name'); carrier.name = n; }
      if (b.code !== undefined) { const c = str(b.code, 20).toUpperCase(); if (!c) throw httpError(400, 'invalid_code'); if (c !== carrier.code) { const dup = Object.values(data.carriers || {}).some(x => !x.deleted && x.code === c); if (dup) throw httpError(409, 'carrier_code_exists'); } carrier.code = c; }
      if (b.country !== undefined) carrier.country = str(b.country, 60);
      if (b.note !== undefined) carrier.note = str(b.note, 500);
      carrier.updatedAt = Date.now();
      persist();
      logOp(req.user, { action: 'UPDATE', entity: 'CARRIER', entityId: carrier.id, summary: '修改船公司 ' + carrier.name });
      persist();
      res.json({ carrier });
    } catch (e) { fail(res, e); }
  });

  // 12. DELETE /api/carriers/:id —— 软删（仅管理员）
  app.delete('/api/carriers/:id', authUser, notify.requireModule('masters'), adminOnly, (req, res) => {
    const carrier = data.carriers[req.params.id];
    if (!carrier || carrier.deleted) return res.status(404).json({ error: 'not_found' });
    carrier.deleted = true; carrier.updatedAt = Date.now();
    persist();
    logOp(req.user, { action: 'DELETE', entity: 'CARRIER', entityId: carrier.id, summary: '删除船公司 ' + carrier.name });
    persist();
    res.json({ ok: true });
  });

  // 「箱型字典」/api/containers（原 13–16 端点）已于 2026-11-03 移除：孤儿功能，无任何业务消费方；
  // 箱型下拉统一用固定枚举（peerload.js CONTAINER_TYPES / price.js 口径），详见 docs/bug-review-2026-10-29.md。

  // ===================== 公开企业名录 opt-in 开关（企业级） =====================
  // 该开关直接控制 data.companies[cid].publicDirectory（routes-directory.js 的 isOptedIn 据此判定：
  // 仅 ===true 公开；显式 false 永不公开；未设置看 DIRECTORY_DEFAULT_OPT_IN 环境变量，默认关闭）。
  // 与工商信息（auth.COMPANY_PROFILE_FIELDS）同口径：写入仅主账户/平台管理员可设，子账户 403。
  // 提供读接口供后台「企业资料」页回显当前勾选态；写接口落地到公司对象并 persist。
  app.get('/api/directory/opt-in', authUser, (req, res) => {
    const cid = req.user.companyId;
    const c = cid && data.companies[cid];
    // 未建公司（理论上注册即建）或字段未设置时，按「默认不公开」返回 false；不设 undefined 以免前端歧义。
    const val = !!(c && c.publicDirectory === true);
    res.json({ publicDirectory: val, companyId: cid || '' });
  });

  app.put('/api/directory/opt-in', authUser, (req, res) => {
    if (!auth.canEditCompanyProfile(req.user)) {
      return res.status(403).json({ error: 'main_only', message: '仅公司主账户或平台管理员可设置企业公开名录开关。' });
    }
    const cid = req.user.companyId;
    if (!cid || !data.companies[cid]) {
      return res.status(400).json({ error: 'no_company', message: '当前账号尚未关联公司，无法设置公开名录。' });
    }
    const body = req.body || {};
    const want = body.publicDirectory === true;
    // 显式布尔落库，绝不留 undefined（否则会落到「看环境变量默认值」分支，行为不可控）。
    data.companies[cid].publicDirectory = want ? true : false;
    persist();
    res.json({ ok: true, publicDirectory: data.companies[cid].publicDirectory, companyId: cid });
  });

  console.log('[routes] 海外代理/港口/船公司主数据路由已注册（12 个端点）');
};
