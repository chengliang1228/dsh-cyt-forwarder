// 端点组 A/B/C（site-spec 6.1 #1-15）：编号规则 / 状态机 / 通知模板 / 订单状态流转
// 由 server.js 末尾 require 注入，不改动 server.js 主体。
const { data, persist, newId } = require('./store');
const auth = require('./auth');
const { authUser, requireMain, requireAdmin, adminOnly } = auth;
const numbering = require('./numbering');
const status = require('./status');
const notify = require('./notify');
const { wrapAsync } = notify; // async handler 的 rejected Promise 转发给全局错误中间件（否则进程崩溃）
const { httpError, logOp } = notify;

// ---------- 通用 ----------
// 鉴权中间件：与 server.js 的 authUser 同逻辑（authUser 未从 server.js 导出，
// 按 contract-routes.js 既有模式本地复用，避免改动 server.js 主体）。
function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.extra) Object.assign(body, e.extra);
  res.status((e && e.status) || 500).json(body);
}
function isMember(userId, projectId) {
  return Object.values(data.members).some(m => m.userId === userId && m.projectId === projectId && !m.deleted);
}
/** 项目守卫：项目不存在/已删 → 404；非成员 → 403 */
function memberGuard(req, res, pid) {
  const p = data.projects[pid];
  if (!p || p.deleted) { res.status(404).json({ error: 'not found' }); return null; }
  if (!notify.canAccessProject(req.user, pid)) { res.status(403).json({ error: 'forbidden' }); return null; }
  return p;
}
function reqOrigin(req) {
  return req.headers.origin || (req.protocol + '://' + req.get('host'));
}

// ===== U6：状态节点前驱图校验（只在新建/编辑保存前调用，启动与存量老数据不校验）=====
const TERMINAL_KEY = 'CLOSED';
/**
 * 按「本次保存后的图」试算：① 前驱边不得成环；② 终态 CLOSED 必须从入口节点可达。
 * 任一条不满足 → 400 invalid_prev_graph，调用方不得写入任何字段。
 * @param {{key:string, prevKeys:string[], enabled:boolean}} candidate 被保存节点的提交后状态
 */
function validatePrevGraph(candidate) {
  const nodes = status.allNodes().map(n => ({
    key: n.key,
    prevKeys: Array.isArray(n.prevKeys) ? n.prevKeys.map(String) : [],
    enabled: !!n.enabled
  }));
  const i = nodes.findIndex(n => n.key === candidate.key);
  const next = {
    key: candidate.key,
    prevKeys: candidate.prevKeys.slice(),
    enabled: !!candidate.enabled
  };
  if (i >= 0) nodes[i] = next; else nodes.push(next);

  const enabled = new Map(nodes.filter(n => n.enabled).map(n => [n.key, n]));
  // ① 环检测：沿「节点 → 前驱」DFS，三色标记；灰色再次命中即为环。
  const color = new Map();
  const hasCycle = (key) => {
    if (color.get(key) === 1) return true;
    if (color.get(key) === 2) return false;
    color.set(key, 1);
    const n = enabled.get(key);
    const prevs = n ? n.prevKeys.filter(k => enabled.has(k)) : [];
    for (const p of prevs) if (hasCycle(p)) return true;
    color.set(key, 2);
    return false;
  };
  for (const key of enabled.keys()) {
    if (hasCycle(key)) throw httpError(400, 'invalid_prev_graph', { message: '前驱配置产生环路，保存被拒绝' });
  }

  // ② 终态可达：入口 = 未配置任何前驱的启用节点；沿「前驱 → 后继」BFS。
  //    CLOSED 不存在或被禁用时不额外拦截（兼容老库/自定义流程），避免阻塞无关编辑。
  if (!enabled.has(TERMINAL_KEY)) return;
  const nextOf = new Map();
  const roots = [];
  enabled.forEach(n => {
    if (!n.prevKeys.length) roots.push(n.key);
    n.prevKeys.filter(k => enabled.has(k)).forEach(p => {
      if (!nextOf.has(p)) nextOf.set(p, []);
      nextOf.get(p).push(n.key);
    });
  });
  const seen = new Set(roots);
  const queue = roots.slice();
  while (queue.length) {
    const cur = queue.shift();
    (nextOf.get(cur) || []).forEach(k => {
      if (seen.has(k)) return;
      seen.add(k);
      queue.push(k);
    });
  }
  if (!seen.has(TERMINAL_KEY)) {
    throw httpError(400, 'invalid_prev_graph', { message: '该前驱配置会使终态 ' + TERMINAL_KEY + ' 不可达，保存被拒绝' });
  }
}

module.exports = function register(app) {

  // ================= A 组：编号规则 =================

  // 1. GET /api/numbering/rules —— 按 docType 分组、updatedAt 倒序
  app.get('/api/numbering/rules', authUser, (req, res) => {
    numbering.ensureNumbering();
    const rules = Object.values(data.numberingRules)
      .sort((a, b) => {
        if (a.docType !== b.docType) return a.docType < b.docType ? -1 : 1;
        return (b.updatedAt || 0) - (a.updatedAt || 0);
      });
    res.json({ rules });
  });

  // 2. POST /api/numbering/rules（ADMIN）
  app.post('/api/numbering/rules', authUser, adminOnly, (req, res) => {
    try {
      const b = req.body || {};
      const docType = String(b.docType || '');
      if (numbering.DOC_TYPES.indexOf(docType) < 0) throw httpError(400, 'invalid_doc_type');
      const name = String(b.name || '').trim();
      if (!name) throw httpError(400, 'invalid_name');
      const prefix = String(b.prefix == null ? '' : b.prefix);
      if (!prefix || prefix.length > 8) throw httpError(400, 'invalid_prefix');
      const dateToken = b.dateToken === undefined ? 'NONE' : String(b.dateToken);
      if (numbering.DATE_TOKENS.indexOf(dateToken) < 0) throw httpError(400, 'invalid_date_token');
      const seqDigits = b.seqDigits === undefined ? 4 : Number(b.seqDigits);
      if (!Number.isInteger(seqDigits) || seqDigits < 3 || seqDigits > 8) throw httpError(400, 'invalid_seq_digits');
      const resetMode = b.resetMode === undefined ? 'NONE' : String(b.resetMode);
      if (numbering.RESET_MODES.indexOf(resetMode) < 0) throw httpError(400, 'invalid_reset_mode');
      const format = b.format === undefined ? numbering.DEFAULT_FORMAT : String(b.format);
      if (format.indexOf('{seq}') < 0) throw httpError(400, 'invalid_format');
      const enabled = b.enabled === undefined ? true : !!b.enabled;
      if (enabled && numbering.enabledRuleOf(docType)) throw httpError(409, 'duplicate_doc_type');

      const now = Date.now();
      const id = newId('nrl');
      const rule = {
        id, docType, name, prefix, dateToken, seqDigits, resetMode, format,
        currentSeq: 0, lastResetKey: '',
        enabled, builtin: false, createdBy: req.user.id, createdAt: now, updatedAt: now
      };
      data.numberingRules[id] = rule;
      persist();
      logOp(req.user, {
        action: 'CREATE', entity: 'NUMBERING_RULE', entityId: id,
        summary: '新建编号规则 ' + name + '（' + docType + '）',
        detail: { docType, prefix, dateToken, seqDigits, resetMode, format }
      });
      persist();
      res.json({ rule });
    } catch (e) { fail(res, e); }
  });

  // 3. PUT /api/numbering/rules/:rid（ADMIN）—— 不接受 currentSeq/lastResetKey
  app.put('/api/numbering/rules/:rid', authUser, adminOnly, (req, res) => {
    try {
      const rule = data.numberingRules[req.params.rid];
      if (!rule) throw httpError(404, 'not found');
      const b = req.body || {};
      if (b.docType !== undefined && numbering.DOC_TYPES.indexOf(String(b.docType)) < 0) throw httpError(400, 'invalid_doc_type');
      if (b.name !== undefined) {
        const name = String(b.name || '').trim();
        if (!name) throw httpError(400, 'invalid_name');
        rule.name = name;
      }
      if (b.prefix !== undefined) {
        const prefix = String(b.prefix);
        if (!prefix || prefix.length > 8) throw httpError(400, 'invalid_prefix');
        rule.prefix = prefix;
      }
      if (b.dateToken !== undefined) {
        if (numbering.DATE_TOKENS.indexOf(String(b.dateToken)) < 0) throw httpError(400, 'invalid_date_token');
        rule.dateToken = String(b.dateToken);
      }
      if (b.seqDigits !== undefined) {
        const seqDigits = Number(b.seqDigits);
        if (!Number.isInteger(seqDigits) || seqDigits < 3 || seqDigits > 8) throw httpError(400, 'invalid_seq_digits');
        rule.seqDigits = seqDigits;
      }
      if (b.resetMode !== undefined) {
        if (numbering.RESET_MODES.indexOf(String(b.resetMode)) < 0) throw httpError(400, 'invalid_reset_mode');
        rule.resetMode = String(b.resetMode);
      }
      if (b.format !== undefined) {
        if (String(b.format).indexOf('{seq}') < 0) throw httpError(400, 'invalid_format');
        rule.format = String(b.format);
      }
      if (b.enabled !== undefined) rule.enabled = !!b.enabled;
      // currentSeq / lastResetKey 传入即忽略：序号只由 next 推进
      if (rule.enabled) {
        // 不能用 enabledRuleOf(rule.docType) 判重：当前规则刚被置为 enabled 且 updatedAt 较新时，
        // enabledRuleOf 会返回自己，从而漏掉另一条同类型启用规则。显式排除自身再判重。
        const dup = Object.values(data.numberingRules || {}).some(r =>
          r && r.id !== rule.id && r.docType === rule.docType && r.enabled && !r.deleted);
        if (dup) throw httpError(409, 'duplicate_doc_type');
      }
      rule.updatedAt = Date.now();
      persist();
      logOp(req.user, {
        action: 'UPDATE', entity: 'NUMBERING_RULE', entityId: rule.id,
        summary: '修改编号规则 ' + rule.name,
        detail: { docType: rule.docType, prefix: rule.prefix, dateToken: rule.dateToken, seqDigits: rule.seqDigits, resetMode: rule.resetMode, format: rule.format, enabled: rule.enabled }
      });
      persist();
      res.json({ rule });
    } catch (e) { fail(res, e); }
  });

  // 4. DELETE /api/numbering/rules/:rid（ADMIN）—— 内置种子规则不可删
  app.delete('/api/numbering/rules/:rid', authUser, adminOnly, (req, res) => {
    const rule = data.numberingRules[req.params.rid];
    if (!rule) return res.status(404).json({ error: 'not found' });
    if (rule.builtin) return res.status(403).json({ error: 'rule_builtin' });
    delete data.numberingRules[rule.id];
    persist();
    logOp(req.user, {
      action: 'DELETE', entity: 'NUMBERING_RULE', entityId: rule.id,
      summary: '删除编号规则 ' + rule.name, detail: { docType: rule.docType }
    });
    persist();
    res.json({ ok: true });
  });

  // 5. POST /api/numbering/next —— 先 persist 后返回
  app.post('/api/numbering/next', authUser, adminOnly, (req, res) => {
    try {
      const docType = String((req.body || {}).docType || '');
      const r = numbering.next(docType);
      logOp(req.user, {
        action: 'NEXT_NUMBER', entity: 'NUMBERING_RULE', entityId: r.ruleId,
        summary: '取号 ' + docType + ' → ' + r.docNo,
        detail: { docType, docNo: r.docNo, seq: r.seq }
      });
      persist();
      res.json({ docNo: r.docNo, seq: r.seq, ruleId: r.ruleId });
    } catch (e) { fail(res, e); }
  });

  // 6. GET /api/numbering/preview?docType= —— 只读演算，不写状态
  app.get('/api/numbering/preview', authUser, (req, res) => {
    try {
      const docType = String(req.query.docType || '');
      const r = numbering.preview(docType);
      res.json({ docNo: r.docNo, seq: r.seq });
    } catch (e) { fail(res, e); }
  });

  // ================= B 组：状态机 =================

  // 7. GET /api/status-nodes —— sort 升序
  app.get('/api/status-nodes', authUser, (req, res) => {
    status.ensureStatusNodes();
    res.json({ nodes: status.allNodes() });
  });

  // 8. POST /api/status-nodes（ADMIN）
  app.post('/api/status-nodes', authUser, adminOnly, (req, res) => {
    try {
      const b = req.body || {};
      const key = String(b.key || '');
      if (!status.KEY_RE.test(key)) throw httpError(400, 'invalid_key');
      if (status.nodeByKey(key)) throw httpError(409, 'key_exists');
      const cnName = String(b.cnName || '').trim();
      const enName = String(b.enName || '').trim();
      if (!cnName || !enName) throw httpError(400, 'invalid_name');
      const actorRole = String(b.actorRole || '');
      if (status.ACTOR_ROLES.indexOf(actorRole) < 0) throw httpError(400, 'invalid_actor_role');
      const prevKeys = b.prevKeys === undefined ? [] : b.prevKeys;
      if (!Array.isArray(prevKeys)) throw httpError(400, 'invalid_prev_key');
      prevKeys.forEach(k => {
        const kk = String(k);
        if (kk === key) return; // 自环交给 validatePrevGraph 判为 invalid_prev_graph
        const n = status.nodeByKey(kk);
        if (!n || !n.enabled) throw httpError(400, 'invalid_prev_key');
      });
      const nodes = status.allNodes();
      const sort = b.sort === undefined
        ? (nodes.length ? nodes[nodes.length - 1].sort + 1 : 1)
        : Number(b.sort);
      const enabled = b.enabled === undefined ? true : !!b.enabled;
      const now = Date.now();
      const id = newId('stn');
      const node = {
        id, key, cnName, enName, actorRole,
        prevKeys: prevKeys.map(String), sort, enabled,
        builtin: false, createdAt: now, updatedAt: now
      };
      // U6：保存前试算整图；成环/终态不可达直接 400，不写 data.statusNodes。
      validatePrevGraph({ key, prevKeys: node.prevKeys, enabled });
      data.statusNodes[id] = node;
      persist();
      logOp(req.user, {
        action: 'CREATE', entity: 'STATUS_NODE', entityId: id,
        summary: '新建状态节点 ' + cnName + '（' + key + '）',
        detail: { key, cnName, enName, actorRole, prevKeys: node.prevKeys, sort }
      });
      persist();
      res.json({ node });
    } catch (e) { fail(res, e); }
  });

  // 9. PUT /api/status-nodes/:nid（ADMIN）—— key 不可改（传入忽略）
  app.put('/api/status-nodes/:nid', authUser, adminOnly, (req, res) => {
    try {
      const node = data.statusNodes[req.params.nid];
      if (!node || node.deleted) throw httpError(404, 'not_found');
      const b = req.body || {};
      // U6：先全部校验到 patch，图校验通过后再一次性写入——失败请求不留半写入。
      const patch = {};
      if (b.cnName !== undefined) {
        const cnName = String(b.cnName || '').trim();
        if (!cnName) throw httpError(400, 'invalid_name');
        patch.cnName = cnName;
      }
      if (b.enName !== undefined) {
        const enName = String(b.enName || '').trim();
        if (!enName) throw httpError(400, 'invalid_name');
        patch.enName = enName;
      }
      if (b.actorRole !== undefined) {
        if (status.ACTOR_ROLES.indexOf(String(b.actorRole)) < 0) throw httpError(400, 'invalid_actor_role');
        patch.actorRole = String(b.actorRole);
      }
      if (b.prevKeys !== undefined) {
        if (!Array.isArray(b.prevKeys)) throw httpError(400, 'invalid_prev_key');
        b.prevKeys.forEach(k => {
          const n = status.nodeByKey(String(k));
          if (!n || !n.enabled) throw httpError(400, 'invalid_prev_key');
        });
        patch.prevKeys = b.prevKeys.map(String);
      }
      if (b.sort !== undefined) patch.sort = Number(b.sort);
      if (b.enabled !== undefined) patch.enabled = !!b.enabled;
      validatePrevGraph({
        key: node.key,
        prevKeys: patch.prevKeys !== undefined ? patch.prevKeys : (Array.isArray(node.prevKeys) ? node.prevKeys.slice() : []),
        enabled: patch.enabled !== undefined ? patch.enabled : !!node.enabled
      });
      Object.assign(node, patch);
      node.updatedAt = Date.now();
      persist();
      logOp(req.user, {
        action: 'UPDATE', entity: 'STATUS_NODE', entityId: node.id,
        summary: '修改状态节点 ' + node.cnName,
        detail: { key: node.key, cnName: node.cnName, enName: node.enName, actorRole: node.actorRole, prevKeys: node.prevKeys, sort: node.sort, enabled: node.enabled }
      });
      persist();
      res.json({ node });
    } catch (e) { fail(res, e); }
  });

  // 10. DELETE /api/status-nodes/:nid（ADMIN）—— 内置不可删 / 被项目使用不可删
  app.delete('/api/status-nodes/:nid', authUser, adminOnly, (req, res) => {
    const node = data.statusNodes[req.params.nid];
    if (!node || node.deleted) return res.status(404).json({ error: 'not_found' });
    if (node.builtin) return res.status(403).json({ error: 'node_builtin' });
    const inUse = Object.values(data.projects).some(p => !p.deleted && p.statusKey === node.key);
    if (inUse) return res.status(409).json({ error: 'node_in_use' });
    delete data.statusNodes[node.id];
    persist();
    logOp(req.user, {
      action: 'DELETE', entity: 'STATUS_NODE', entityId: node.id,
      summary: '删除状态节点 ' + node.cnName, detail: { key: node.key }
    });
    persist();
    res.json({ ok: true });
  });

  // 11. PUT /api/projects/:pid/status —— 订单状态流转
  app.put('/api/projects/:pid/status', authUser, wrapAsync(async (req, res) => {
    try {
      if (!memberGuard(req, res, req.params.pid)) return;
      const b = req.body || {};
      const toKey = String(b.toKey || '');
      if (!toKey) throw httpError(404, 'node_not_found');
      const note = b.note ? String(b.note).slice(0, 500) : '';
      const r = await status.transition(req.params.pid, toKey, req.user, note, reqOrigin(req));
      res.json({ project: r.project, fromKey: r.fromKey, toKey: r.toKey });
    } catch (e) { fail(res, e); }
  }));

  // ================= C 组：通知模板 =================

  function checkTplBody(b) {
    const name = String(b.name || '').trim();
    if (!name) throw httpError(400, 'invalid_name');
    const event = String(b.event || '');
    if (notify.EVENTS.indexOf(event) < 0) throw httpError(400, 'invalid_event');
    const channels = b.channels;
    if (!Array.isArray(channels) || channels.length === 0) throw httpError(400, 'invalid_channel');
    channels.forEach(c => {
      // 通道白名单：WECOM_WEBHOOK/FEED（一期）+ SMS/EMAIL（通知中心二期扩展，缺配置时安全降级）
      if (c !== 'WECOM_WEBHOOK' && c !== 'FEED' && c !== 'SMS' && c !== 'EMAIL') throw httpError(400, 'invalid_channel');
    });
    const title = String(b.title == null ? '' : b.title);
    if (!title) throw httpError(400, 'title_too_long');
    if (title.length > 100) throw httpError(400, 'title_too_long');
    const body = String(b.body == null ? '' : b.body);
    if (!body) throw httpError(400, 'body_too_long');
    if (body.length > 2000) throw httpError(400, 'body_too_long');
    let toKeys = [];
    if (b.toKeys !== undefined) {
      if (!Array.isArray(b.toKeys)) throw httpError(400, 'invalid_to_key');
      toKeys = b.toKeys.map(String);
    }
    const enabled = b.enabled === undefined ? true : !!b.enabled;
    return { name, event, channels: channels.slice(), title, body, toKeys, enabled };
  }

  // 12. GET /api/notify-templates
  app.get('/api/notify-templates', authUser, (req, res) => {
    notify.ensureTemplates();
    const templates = Object.values(data.notifyTemplates)
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    res.json({ templates });
  });

  // 13. POST /api/notify-templates（ADMIN）
  app.post('/api/notify-templates', authUser, adminOnly, (req, res) => {
    try {
      const v = checkTplBody(req.body || {});
      const now = Date.now();
      const id = newId('ntp');
      const tpl = {
        id, name: v.name, event: v.event, toKeys: v.toKeys, channels: v.channels,
        title: v.title, body: v.body, enabled: v.enabled, createdAt: now, updatedAt: now
      };
      data.notifyTemplates[id] = tpl;
      persist();
      logOp(req.user, {
        action: 'CREATE', entity: 'NOTIFY_TEMPLATE', entityId: id,
        summary: '新建通知模板 ' + v.name,
        detail: { event: v.event, toKeys: v.toKeys, channels: v.channels }
      });
      persist();
      res.json({ template: tpl });
    } catch (e) { fail(res, e); }
  });

  // 14. PUT /api/notify-templates/:tid（ADMIN）
  app.put('/api/notify-templates/:tid', authUser, adminOnly, (req, res) => {
    try {
      const tpl = data.notifyTemplates[req.params.tid];
      if (!tpl) throw httpError(404, 'not_found');
      const b = req.body || {};
      // 合并现有值后整体校验（全选填语义）
      const merged = {
        name: b.name !== undefined ? b.name : tpl.name,
        event: b.event !== undefined ? b.event : tpl.event,
        channels: b.channels !== undefined ? b.channels : tpl.channels,
        title: b.title !== undefined ? b.title : tpl.title,
        body: b.body !== undefined ? b.body : tpl.body,
        toKeys: b.toKeys !== undefined ? b.toKeys : tpl.toKeys,
        enabled: b.enabled !== undefined ? b.enabled : tpl.enabled
      };
      const v = checkTplBody(merged);
      Object.assign(tpl, {
        name: v.name, event: v.event, toKeys: v.toKeys, channels: v.channels,
        title: v.title, body: v.body, enabled: v.enabled, updatedAt: Date.now()
      });
      persist();
      logOp(req.user, {
        action: 'UPDATE', entity: 'NOTIFY_TEMPLATE', entityId: tpl.id,
        summary: '修改通知模板 ' + tpl.name,
        detail: { event: tpl.event, toKeys: tpl.toKeys, channels: tpl.channels }
      });
      persist();
      res.json({ template: tpl });
    } catch (e) { fail(res, e); }
  });

  // 15. DELETE /api/notify-templates/:tid（ADMIN）
  app.delete('/api/notify-templates/:tid', authUser, adminOnly, (req, res) => {
    const tpl = data.notifyTemplates[req.params.tid];
    if (!tpl) return res.status(404).json({ error: 'not_found' });
    delete data.notifyTemplates[tpl.id];
    persist();
    logOp(req.user, {
      action: 'DELETE', entity: 'NOTIFY_TEMPLATE', entityId: tpl.id,
      summary: '删除通知模板 ' + tpl.name, detail: { event: tpl.event }
    });
    persist();
    res.json({ ok: true });
  });

  console.log('[routes] 编号/状态机/通知路由已注册（A/B/C 组，15 个端点）');
};
