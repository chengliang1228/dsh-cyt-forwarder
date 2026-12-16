// 第二期路由（注入式，不改动 server.js 主体）：
//   组 K 集成中心（配置/测试/日志）+ 智能调用（运价/箱数据）
//   组 P 往来单位主数据（列表/详情/编辑）+ 信控预警
//   组 O 订单增强（批量操作）
// 鉴权中间件按 contract-routes.js / routes-system.js 既有模式本地复用（authUser 未从 server.js 导出）。
const { data, persist, newId } = require('./store');
const auth = require('./auth');
const { authUser, requireMain, requireAdmin, adminOnly, isTruePlatformAdmin } = auth;
const notify = require('./notify');
const { wrapAsync } = notify; // async handler 的 rejected Promise 转发给全局错误中间件（否则进程崩溃）
const integrations = require('./integrations');
const { httpError, logOp, visibleProjectIds, parsePage, dayOf } = notify;

function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.extra) Object.assign(body, e.extra);
  res.status((e && e.status) || 500).json(body);
}
function isMember(userId, projectId) {
  return Object.values(data.members).some(m => m.userId === userId && m.projectId === projectId && !m.deleted);
}
function projectGuard(req, res, pidArg) {
  const pid = pidArg || req.params.pid;
  const p = data.projects[pid];
  if (!p || p.deleted || !notify.canAccessProject(req.user, pid)) { res.status(403).json({ error: 'forbidden' }); return null; }
  return p;
}
/** 统计某往来单位的未核销应收（CNY 折算后），按 partyName 匹配。
 *  P1-7：传入 companyId 时只统计本公司项目的账单——bills 无 companyId 字段，
 *  经 bill.projectId → project.ownerId → user.companyId 收口，避免多租户下同名往来单位串号。 */
function arTotalOf(name, companyId) {
  let sum = 0;
  Object.values(data.bills || {}).forEach(b => {
    if (b.deleted) return;
    if (b.direction !== 'AR') return;
    if (b.status === 'WRITEOFF') return;
    if ((b.partyName || '') !== name) return;
    if (companyId) {
      const proj = b.projectId ? data.projects[b.projectId] : null;
      if (!proj || !proj.ownerId) return;
      const owner = data.users[proj.ownerId];
      // 仅当能确定账单归属「别的」公司时才排除（owner.companyId 与 companyId 均具备且不同）
      if (owner && owner.companyId && companyId && owner.companyId !== companyId) return;
    }
    sum += Number(b.cnyAmount || b.amount || 0);
  });
  return Math.round(sum * 100) / 100;
}

module.exports = function register(app) {

  // ===== 组 K1：集成配置列表（ADMIN，apiKey 脱敏）=====
  app.get('/api/integrations', authUser, adminOnly, (req, res) => {
    const list = Object.values(data.integrations || {}).map(c => ({
      key: c.key, name: c.name, desc: c.desc, category: c.category,
      enabled: c.enabled, mode: c.mode, endpoint: c.endpoint || '',
      apiKeyMasked: c.apiKey ? '***' + c.apiKey.slice(-4) : '',
      timeoutMs: c.timeoutMs || 8000, retryMax: c.retryMax || 0,
      lastTestAt: c.lastTestAt || 0, lastTestOk: c.lastTestOk == null ? null : c.lastTestOk,
      lastError: c.lastError || '', createdAt: c.createdAt, updatedAt: c.updatedAt
    }));
    res.json({ integrations: list });
  });

  // ===== 组 K2：更新集成配置（ADMIN）=====
  app.put('/api/integrations/:key', authUser, adminOnly, (req, res) => {
    try {
      const cfg = data.integrations[req.params.key];
      if (!cfg) throw httpError(404, 'key_not_found');
      const b = req.body || {};
      if (b.endpoint !== undefined) cfg.endpoint = String(b.endpoint || '').trim();
      if (b.apiKey !== undefined) cfg.apiKey = String(b.apiKey == null ? '' : b.apiKey);
      if (b.enabled !== undefined) cfg.enabled = !!b.enabled;
      if (b.mode !== undefined) {
        if (['demo', 'real'].indexOf(b.mode) < 0) throw httpError(400, 'invalid_mode');
        cfg.mode = b.mode;
      }
      if (b.timeoutMs !== undefined) {
        const v = parseInt(b.timeoutMs, 10);
        if (!(v >= 1000 && v <= 60000)) throw httpError(400, 'invalid_param');
        cfg.timeoutMs = v;
      }
      if (b.retryMax !== undefined) {
        const v = parseInt(b.retryMax, 10);
        if (!(v >= 0 && v <= 5)) throw httpError(400, 'invalid_param');
        cfg.retryMax = v;
      }
      cfg.updatedAt = Date.now();
      persist();
      logOp(req.user, { action: 'UPDATE', entity: 'INTEGRATION', entityId: cfg.key, summary: '修改集成配置：' + cfg.name, detail: { mode: cfg.mode, enabled: cfg.enabled } });
      persist();
      res.json({ integration: cfg });
    } catch (e) { fail(res, e); }
  });

  // ===== 组 K3：连通性测试（ADMIN）=====
  app.post('/api/integrations/:key/test', authUser, adminOnly, wrapAsync(async (req, res) => {
    try {
      const cfg = data.integrations[req.params.key];
      if (!cfg) throw httpError(404, 'key_not_found');
      const sample = (req.body && req.body.sample) || defaultSample(cfg.key);
      let ok = false, source = 'demo', degraded = false, sampleOut = [], elapsedMs = 0, errMsg = '', note = '';
      try {
        const r = await integrations.dispatch(cfg.key, sample, req.user);
        source = r.source; degraded = r.degraded; sampleOut = r.data; elapsedMs = r.elapsedMs; note = r.note || '';
        // 状态型适配器（noDemo）未接入时返回空数据是设计意图，不是失败——
        // 但要在界面上明确区分「未接入」与「调用失败」，否则用户会以为系统坏了。
        ok = true;
      } catch (e) {
        errMsg = (e && e.code) || 'error'; ok = false;
      }
      cfg.lastTestAt = Date.now(); cfg.lastTestOk = ok; cfg.lastError = errMsg;
      persist();
      res.json({ ok, source, degraded, elapsedMs, sample: sampleOut, error: errMsg, note });
    } catch (e) { fail(res, e); }
  }));

  // ===== 组 K4：调用日志（ADMIN，筛选+分页）=====
  app.get('/api/integration-logs', authUser, adminOnly, (req, res) => {
    try {
      const q = req.query || {};
      let logs = Object.values(data.integrationLogs || {});
      if (q.key) logs = logs.filter(l => l.key === q.key);
      if (q.from && q.from !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(q.from)) throw httpError(400, 'invalid_date');
      if (q.to && q.to !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(q.to)) throw httpError(400, 'invalid_date');
      if (q.from) logs = logs.filter(l => dayOf(l.at) >= q.from);
      if (q.to) logs = logs.filter(l => dayOf(l.at) <= q.to);
      logs.sort((a, b) => (b.at || 0) - (a.at || 0));
      const { page, pageSize } = parsePage(q);
      res.json({ logs: logs.slice((page - 1) * pageSize, page * pageSize), total: logs.length, page, pageSize });
    } catch (e) { fail(res, e); }
  });

  // ===== 组 K5：智能调用 — 实时运价查询（登录即可）=====
  app.post('/api/freight-rates/query', authUser, wrapAsync(async (req, res) => {
    try {
      const b = req.body || {};
      if (!b.origin || !b.destPort || !b.containerType) throw httpError(400, 'invalid_param');
      const r = await integrations.dispatch('freight_rates', {
        origin: b.origin, destPort: b.destPort, containerType: b.containerType, containerMode: b.containerMode || 'FCL'
      }, req.user);
      res.json({ source: r.source, degraded: r.degraded, rates: r.data, provider: r.provider, elapsedMs: r.elapsedMs });
    } catch (e) { fail(res, e); }
  }));

  // ===== 组 K6：智能调用 — 港区箱数据（登录即可，可选写回订单）=====
  app.post('/api/port-box/query', authUser, wrapAsync(async (req, res) => {
    try {
      const b = req.body || {};
      if (!b.cntrNo && !b.vessel) throw httpError(400, 'invalid_param');
      const r = await integrations.dispatch('port_box_data', {
        port: b.port || '', vessel: b.vessel || '', voyage: b.voyage || '',
        cntrNo: b.cntrNo || '', blNo: b.blNo || ''
      }, req.user);
      // 2026-11-06：演示/降级数据一律禁止写回真实订单。
      // 此前只要带 projectId 就无条件落库（shipments.boxNodes、步骤 fieldsJson、feed 流水）
      // 并回 saved:true，前端据此弹「已写回本单」——假的港区动态会污染真实执行节点，
      // 且事后无法分辨哪些是演示数据。同类状态数据 single_window 适配器早已设 noDemo:true
      // （注释明确「本系统拒绝用演示数据顶替状态型数据」），此处补齐同一标准。
      // 预览能力保留：非 live 时仍返回 nodes 供查看，只是不落库。
      const isLive = r.source === 'live' && !r.degraded;
      let saved = false;
      if (b.projectId && isLive) {
        const p = projectGuard(req, res, b.projectId); if (!p) return;
        const pid = b.projectId;
        const prev = data.shipments[pid] || { projectId: pid, updatedAt: 0, deleted: false };
        prev.boxQuery = { port: b.port || '', vessel: b.vessel || '', voyage: b.voyage || '', cntrNo: b.cntrNo || '', blNo: b.blNo || '' };
        prev.boxNodes = r.data; prev.updatedAt = Date.now();
        // 来源随数据一起落库，事后可追溯这份执行节点来自哪个通道
        prev.boxSource = { source: r.source, provider: r.provider || '', at: Date.now() };
        data.shipments[pid] = prev;
        persist();
        const step = Object.values(data.steps).find(s => s.projectId === pid && s.stepIndex === 8 && !s.deleted);
        if (step) { step.fieldsJson = JSON.stringify({ boxNodes: r.data, boxQuery: prev.boxQuery, boxSource: prev.boxSource }); step.updatedAt = Date.now(); persist(); }
        const fid = newId('fdd');
        data.feed[fid] = { id: fid, projectId: pid, stepIndex: 8, text: '【港区箱数据】已同步：' + (b.cntrNo || b.vessel) + ' 当前进度：' + ((r.data.find(n => n.statusLight === 'yellow') || {}).node || '—'), role: 'SYSTEM', createdAt: Date.now(), deleted: false };
        persist();
        saved = true;
      }
      res.json({
        source: r.source, degraded: r.degraded, nodes: r.data, provider: r.provider,
        elapsedMs: r.elapsedMs, saved,
        previewOnly: !!b.projectId && !isLive,
        saveBlockedReason: (b.projectId && !isLive) ? '演示/降级数据不写回真实订单，请在集成中心配置真实港区 API 后再同步' : ''
      });
    } catch (e) { fail(res, e); }
  }));

  // ===== 组 K7：智能调用 — 航运参考数据（登录即可）=====
  app.post('/api/reference/query', authUser, wrapAsync(async (req, res) => {
    try {
      const b = req.body || {};
      const type = b.type || 'search';
      if (!['search', 'lines', 'fx'].includes(type)) throw httpError(400, 'invalid_param');
      if (type === 'search' && !b.keyword) throw httpError(400, 'invalid_param');
      const r = await integrations.dispatch('port_reference', { action: type, keyword: b.keyword || '' }, req.user);
      res.json({ type, items: r.data, source: r.source, degraded: r.degraded, provider: r.provider, elapsedMs: r.elapsedMs });
    } catch (e) { fail(res, e); }
  }));

  // ===== 组 P1：往来单位主数据列表（ADMIN，含应收敞口）=====
  app.get('/api/partners', authUser, adminOnly, (req, res) => {
    try {
      const q = req.query || {};
      const kw = (q.keyword || '').trim().toLowerCase();
      const list = Object.values(data.contacts || {})
        .filter(c => !c.deleted)
        .filter(c => !kw || (c.name || '').toLowerCase().includes(kw) || (c.company || '').toLowerCase().includes(kw) || (c.nameEn || '').toLowerCase().includes(kw))
        .map(c => {
          const ar = arTotalOf(c.name || '', req.user.companyId);
          const limit = Number(c.creditLimit || 0);
          return Object.assign({}, c, {
            arTotal: ar,
            creditUsed: limit > 0 ? Math.round(ar / limit * 100) / 100 : 0,
            overLimit: limit > 0 && ar > limit
          });
        })
        .sort((a, b) => (b.arTotal || 0) - (a.arTotal || 0));
      res.json({ partners: list });
    } catch (e) { fail(res, e); }
  });

  // ===== 组 P2：往来单位主数据详情（ADMIN）=====
  app.get('/api/partners/:id', authUser, adminOnly, (req, res) => {
    const c = (data.contacts || {})[req.params.id];
    if (!c || c.deleted) return res.status(404).json({ error: 'not found' });
    const ar = arTotalOf(c.name || '', req.user.companyId);
    res.json({ partner: Object.assign({}, c, { arTotal: ar }) });
  });

  // ===== 组 P3：编辑往来单位主数据（ADMIN）=====
  app.put('/api/partners/:id', authUser, adminOnly, (req, res) => {
    try {
      const c = (data.contacts || {})[req.params.id];
      if (!c || c.deleted) throw httpError(404, 'not found');
      const b = req.body || {};
      const flds = ['nameEn', 'addrEn', 'creditCode', 'settlementType', 'level', 'remark', 'company', 'phone', 'wechat', 'address', 'note', 'category'];
      flds.forEach(k => { if (b[k] !== undefined) c[k] = b[k]; });
      // R21：信用额度 / 账期仅接受「非负有限数」，非法值（"abc"、负数、NaN）一律拒，
      // 不再用 Number(x) || 0 把脏数据静默吞成 0，避免信控敞口失真。
      if (b.creditLimit !== undefined) {
        const v = b.creditLimit === '' || b.creditLimit == null ? 0 : Number(b.creditLimit);
        if (!isFinite(v) || v < 0) throw httpError(400, 'invalid_credit_limit');
        c.creditLimit = v;
      }
      if (b.paymentDays !== undefined) {
        const v = b.paymentDays === '' || b.paymentDays == null ? 0 : parseInt(b.paymentDays, 10);
        if (!isFinite(v) || v < 0) throw httpError(400, 'invalid_payment_days');
        c.paymentDays = v;
      }
      c.updatedAt = Date.now();
      persist();
      logOp(req.user, { action: 'UPDATE', entity: 'PARTNER', entityId: c.id, summary: '编辑往来单位主数据：' + (c.name || c.company || ''), detail: { fields: Object.keys(b) } });
      persist();
      res.json({ partner: c });
    } catch (e) { fail(res, e); }
  });

  // ===== 组 P4：信控预警（ADMIN）=====
  app.get('/api/credit-alerts', authUser, adminOnly, (req, res) => {
    try {
      const alerts = Object.values(data.contacts || {})
        .filter(c => !c.deleted && Number(c.creditLimit || 0) > 0)
        .map(c => {
          const ar = arTotalOf(c.name || '', req.user.companyId);
          const limit = Number(c.creditLimit || 0);
          const ratio = limit > 0 ? ar / limit : 0;
          let level = 'normal';
          if (ar > limit) level = 'over';
          else if (ratio >= 0.8) level = 'warn';
          return { partnerId: c.id, name: c.name || c.company || '', creditLimit: limit, arTotal: ar, ratio: Math.round(ratio * 100) / 100, level };
        })
        .filter(a => a.level !== 'normal')
        .sort((a, b) => (b.level === 'over' ? 1 : 0) - (a.level === 'over' ? 1 : 0) || b.arTotal - a.arTotal);
      res.json({ alerts });
    } catch (e) { fail(res, e); }
  });

  // ===== 组 O3：订单批量操作（ADMIN/OWNER）=====
  app.post('/api/projects/batch', authUser, (req, res) => {
    try {
      const b = req.body || {};
      const action = b.action;
      const ids = Array.isArray(b.ids) ? b.ids : [];
      // 2026-12-14：新增「批量推进步骤」——一人货代每天 10 票的核心动作。
      // 只推进「当前第一个未完成、且已有回填数据或明确允许推进」的步骤，不破坏步骤顺序。
      if (!['archive', 'setStatus', 'assign', 'advanceStep'].includes(action)) throw httpError(400, 'invalid_action');
      if (!ids.length) throw httpError(400, 'empty_ids');
      const errors = [];
      let count = 0;
      const now = Date.now();
      const validStatusKeys = Object.values(data.statusNodes || {}).map(n => n.key);
      ids.forEach(pid => {
        const p = data.projects[pid];
        if (!p || p.deleted) { errors.push({ id: pid, error: 'project_not_found' }); return; }
        // P2-11：允许「本人 / 平台 ADMIN / 本公司主账户（isMain 且项目属本公司）」批量操作，
        // 修复注册主账户（role=FORWARDER）批量归档同事创建的订单被记 forbidden
        const _ow = data.users[p.ownerId];
        const isOwner = p.ownerId === req.user.id || isTruePlatformAdmin(req.user) || (req.user.isMain && _ow && _ow.companyId === req.user.companyId);
        if (!isOwner) { errors.push({ id: pid, error: 'forbidden' }); return; }
        if (action === 'archive') {
          cascadeSoftDelete(pid, now);
          logOp(req.user, { action: 'ARCHIVE', entity: 'PROJECT', entityId: pid, projectId: pid, summary: '批量归档订单：' + p.name });
          global.__broadcast && global.__broadcast(pid, { type: 'deleted', projectId: pid, at: now });
          count++;
        } else if (action === 'setStatus') {
          const sk = b.status;
          if (!sk || validStatusKeys.indexOf(sk) < 0) { errors.push({ id: pid, error: 'invalid_status' }); return; }
          p.statusKey = sk; p.statusAt = now; p.updatedAt = now;
          logOp(req.user, { action: 'UPDATE', entity: 'PROJECT', entityId: pid, projectId: pid, summary: '批量设置状态：' + p.name + ' → ' + sk });
          global.__broadcast && global.__broadcast(pid, { type: 'changed', projectId: pid, entity: 'status', at: now });
          count++;
        } else if (action === 'advanceStep') {
          // 找该项目第一个未完成的主轴步骤（按 stepIndex 升序）
          const steps = Object.values(data.steps || {})
            .filter(s => s && s.projectId === pid && !s.deleted)
            .sort((a, b2) => (a.stepIndex || 0) - (b2.stepIndex || 0));
          const cur = steps.find(s => String(s.status || '').toUpperCase() !== 'DONE');
          if (!cur) { errors.push({ id: pid, error: 'all_steps_done' }); return; }
          // 安全护栏：要求该步骤有回填数据（fieldsJson / note / generatedDoc / attachments），
          // 否则不允许「空推」，避免把没干活的步骤标成完成。
          const hasData = !!(
            (cur.fieldsJson && cur.fieldsJson !== '{}' && cur.fieldsJson !== '[]') ||
            (cur.note && String(cur.note).trim()) ||
            cur.generatedDoc ||
            (cur.attachmentsJson && cur.attachmentsJson !== '[]')
          );
          const force = b.force === true;   // 显式强制推进（用户确认过）
          if (!hasData && !force) { errors.push({ id: pid, error: 'step_no_data', step: cur.title }); return; }
          const before = String(cur.status || '');
          cur.status = 'DONE'; cur.updatedAt = now;
          const nextStep = steps.find(s => String(s.status || '').toUpperCase() !== 'DONE');
          logOp(req.user, { action: 'UPDATE', entity: 'STEP', entityId: cur.id, projectId: pid,
            summary: '批量推进：' + p.name + ' / ' + cur.title + (before ? '（' + before + '→DONE）' : '')
              + (nextStep ? '；下一步：' + nextStep.title : '；全部步骤完成') });
          global.__broadcast && global.__broadcast(pid, { type: 'changed', projectId: pid, entity: 'step', id: cur.id, at: now });
          count++;
        } else if (action === 'assign') {
          const to = data.users[b.assignTo];
          if (!to) { errors.push({ id: pid, error: 'assignee_not_found' }); return; }
          p.ownerId = to.id; p.updatedAt = now;
          const hasMem = Object.values(data.members).some(m => m.userId === to.id && m.projectId === pid && !m.deleted);
          if (!hasMem) { const mid = newId('mem'); data.members[mid] = { id: mid, userId: to.id, projectId: pid, roleInProject: 'OWNER', joinedAt: now, deleted: false }; }
          logOp(req.user, { action: 'UPDATE', entity: 'PROJECT', entityId: pid, projectId: pid, summary: '批量指派订单：' + p.name + ' → ' + (to.name || to.phone) });
          global.__broadcast && global.__broadcast(pid, { type: 'changed', projectId: pid, at: now });
          count++;
        }
      });
      persist();
      res.json({ ok: true, count, errors });
    } catch (e) { fail(res, e); }
  });

  // 批量归档的级联软删（复用 server.js DELETE 逻辑）
  function cascadeSoftDelete(pid, now) {
    const p = data.projects[pid];
    p.deleted = true; p.updatedAt = now;
    Object.values(data.members || {}).forEach(m => { if (m.projectId === pid) m.deleted = true; });
    Object.values(data.steps || {}).forEach(s => { if (s.projectId === pid) s.deleted = true; });
    Object.values(data.stakeholders || {}).forEach(s => { if (s.projectId === pid) s.deleted = true; });
    Object.values(data.quotes || {}).forEach(q => { if (q.projectId === pid) q.deleted = true; });
    Object.values(data.feed || {}).forEach(f => { if (f.projectId === pid) f.deleted = true; });
    Object.values(data.webhooks || {}).forEach(w => { if (w.projectId === pid) w.deleted = true; });
    if (data.shipments[pid]) data.shipments[pid].deleted = true;
    if (data.contracts && data.contracts[pid]) data.contracts[pid].deleted = true;
    Object.values(data.bills || {}).forEach(b => { if (b.projectId === pid) { b.deleted = true; b.updatedAt = now; } });
    Object.values(data.invoices || {}).forEach(i => { if (i.projectId === pid) { i.deleted = true; i.updatedAt = now; } });
    Object.values(data.writeOffs || {}).forEach(w => { if (w.projectId === pid) { w.deleted = true; w.updatedAt = now; } });
  }

  console.log('[routes] 第二期集成/主数据/批量路由已注册（K/P/O 组，共 12 个端点）');
};

function defaultSample(key) {
  if (key === 'freight_rates') return { origin: '上海', destPort: '汉堡', containerType: '40HQ', containerMode: 'FCL' };
  if (key === 'port_reference') return { action: 'search', keyword: '上海' };
  // 状态型查询：给一个显而易见的样例箱号，未接入时应该得到 unconfigured 而不是编造的节点
  if (key === 'single_window') return { action: 'container_status', containerNo: 'COSU1234567', blNo: '', declNo: '' };
  return { port: '港口', vessel: 'COSCO SHIPPING AQUA', voyage: '062E', cntrNo: 'COSU1234567', blNo: 'COSU1234567' };
}
