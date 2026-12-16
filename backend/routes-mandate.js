'use strict';
// ==========================================================================
// Agent 委托授权 Mandate · 路由（第八期）
// --------------------------------------------------------------------------
// 两个方向的使用者：
//   委托人（货主/货代自己）：签发、查看、撤销、看审计
//   相对方（收到 agent 请求的货代）：**验证**这个 agent 此刻有没有权限
//
// 第二个方向是这块的价值所在，且必须免登录——
// 一家货代收到陌生 agent 的询价时，他不会为了验证而先去注册一个账号。
// 所以验证端点公开，但只返回"够判断能不能成交"的最小信息集：
// 有效/无效、能做什么、金额上限、航线范围、过期时间。不返回联系方式，不返回历史。
// ==========================================================================
const mandate = require('./mandate');
const auth = require('./auth');
const { authUser } = auth;
const notify = require('./notify');
const { httpError, logOp } = notify;
const rl = require('./ratelimit');
const { data, persist } = require('./store');

function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.message) body.message = e.message;
  res.status((e && e.status) || 500).json(body);
}
function str(v, max) { const s = String(v == null ? '' : v).trim(); return max ? s.slice(0, max) : s; }

function openGuard(req, res, next) {
  const ip = String(req.ip || req.headers['x-forwarded-for'] || 'unknown');
  const r = rl.openApiIpLimiter.hit('mandate:' + ip);
  if (!r.allowed) {
    res.set('Retry-After', String(r.retryAfter));
    return res.status(429).json({ error: 'rate_limited', retryAfter: r.retryAfter });
  }
  res.set('X-RateLimit-Remaining', String(r.remaining));
  next();
}

function register(app) {
  mandate.ensure();

  // —— 可用动作域（前端下拉 / agent 自查）——
  app.get('/api/mandates/scopes', authUser, (req, res) => {
    try {
      res.json({ scopes: mandate.SCOPES, maxValidDays: mandate.MAX_VALID_DAYS });
    } catch (e) { fail(res, e); }
  });
  app.get('/api/open/v1/mandates/scopes', openGuard, (req, res) => {
    try { res.json({ scopes: mandate.SCOPES, maxValidDays: mandate.MAX_VALID_DAYS }); }
    catch (e) { fail(res, e); }
  });

  // —— 签发 ——
  app.post('/api/mandates', authUser, (req, res) => {
    try {
      const u = req.user;
      const m = mandate.issue(u, req.body || {});
      persist();
      logOp(u, {
        action: 'ISSUE', entity: 'MANDATE', entityId: m.id,
        summary: '签发 Agent 委托授权 ' + m.mandateNo + ' → ' + m.agentName,
        detail: { scopes: m.scopes, maxAmount: m.maxAmount, validUntil: m.validUntil }
      });
      res.json({ mandate: mandate.view(m, { withSignature: true }) });
    } catch (e) { fail(res, e); }
  });

  // —— 列表 / 详情 ——
  app.get('/api/mandates', authUser, (req, res) => {
    try {
      const rows = mandate.listFor(req.user.companyId || '').map(m => mandate.view(m));
      res.json({ mandates: rows });
    } catch (e) { fail(res, e); }
  });

  // 派生子授权（作用域只能衰减，不能放大）
  app.post('/api/mandates/:id/derive', authUser, (req, res) => {
    try {
      const m = mandate.derive(req.user, req.params.id, req.body || {});
      persist();
      logOp(req.user, {
        action: 'MANDATE_DERIVE', entity: 'AGENT_MANDATE', entityId: m.id,
        summary: '派生子授权 ' + m.mandateNo + '（父 ' + req.params.id + '）',
        detail: { scopes: m.scopes.slice(), parentId: m.parentId, maxAmount: m.maxAmount }
      });
      res.json({ mandate: mandate.view(m) });
    } catch (e) { fail(res, e); }
  });

  app.get('/api/mandates/:id', authUser, (req, res) => {
    try {
      const m = data.agentMandates[req.params.id];
      if (!m || m.deleted) throw httpError(404, 'not_found');
      if (m.principalCompanyId !== (req.user.companyId || '')) throw httpError(403, 'not_principal');
      res.json({ mandate: mandate.view(m, { withSignature: true }) });
    } catch (e) { fail(res, e); }
  });

  // —— 撤销 ——
  app.post('/api/mandates/:id/revoke', authUser, (req, res) => {
    try {
      const u = req.user;
      const m = mandate.revoke(u, req.params.id, (req.body || {}).reason);
      persist();
      logOp(u, { action: 'REVOKE', entity: 'MANDATE', entityId: m.id, summary: '撤销授权 ' + m.mandateNo });
      res.json({ mandate: mandate.view(m) });
    } catch (e) { fail(res, e); }
  });

  // —— 审计留痕 ——
  app.get('/api/mandates/:id/events', authUser, (req, res) => {
    try {
      const m = data.agentMandates[req.params.id];
      if (!m || m.deleted) throw httpError(404, 'not_found');
      if (m.principalCompanyId !== (req.user.companyId || '')) throw httpError(403, 'not_principal');
      res.json({ events: mandate.eventsOf(m.id, req.query.limit) });
    } catch (e) { fail(res, e); }
  });

  // —— 校验（登录版）：落完整审计痕 ——
  app.post('/api/mandates/verify', authUser, (req, res) => {
    try {
      const q = req.body || {};
      const out = mandate.verify(q);
      const m = Object.values(data.agentMandates).find(x => x && !x.deleted && x.mandateNo === str(q.mandateNo, 40));
      if (m) {
        mandate.logEvent(m.id, {
          action: str(q.action, 40), ok: out.allowed, reason: out.reason || '',
          amount: q.amount, resource: str(q.resource, 120), ip: req.ip
        });
        persist();
      }
      res.json(out);
    } catch (e) { fail(res, e); }
  });

  // —— 校验（免登录版）：给相对方货代用 ——
  // 只返回判断"能不能跟这个 agent 成交"所需的最小信息集。
  app.post('/api/open/v1/mandates/verify', openGuard, (req, res) => {
    try {
      const q = req.body || {};
      const out = mandate.verify(q);
      const m = Object.values(data.agentMandates).find(x => x && !x.deleted && x.mandateNo === str(q.mandateNo, 40));
      if (m) {
        mandate.logEvent(m.id, {
          action: str(q.action, 40), ok: out.allowed, reason: out.reason || '',
          amount: q.amount, resource: str(q.resource, 120), ip: req.ip
        });
        persist();
      }
      // 允许的：只去掉内部 ID；拒绝的：保留 reason（这是相对方需要的全部信息）
      if (out.allowed) {
        const { principalCompanyId, ...rest } = out;
        res.json(rest);
      } else {
        res.json(out);
      }
    } catch (e) { fail(res, e); }
  });
  // GET 版：便于人工在浏览器里核一条授权
  app.get('/api/open/v1/mandates/verify', openGuard, (req, res) => {
    try { res.json(mandate.verify(req.query || {})); }
    catch (e) { fail(res, e); }
  });

  console.log('[routes] Agent 委托授权已注册（登录 6 + 公开 3，共 9 个端点）');
}

module.exports = register;
