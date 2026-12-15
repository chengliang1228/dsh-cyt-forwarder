'use strict';
// 执行链可视化 路由（backend/chain.js 的 Express 接入）
//
// 权限分层是本模块的核心设计：
//   完整链（含联系方式）仅货代自己可见；脱敏视图对货主与 agent 公开。
//   边界写在这里而不只是写在文档里——因为一旦联系方式被货主拿到，
//   货主就会跳过货代直接找车队，这条链上所有人都不再愿意登记真实信息。
const { data, persist } = require('./store');
const auth = require('./auth');
const { authUser } = auth;
const notify = require('./notify');
const { httpError } = notify;
const chain = require('./chain');

function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.extra) Object.assign(body, e.extra);
  res.status((e && e.status) || 500).json(body);
}

function register(app) {
  // ---------- 对外脱敏视图（免登录）----------
  app.get('/api/open/v1/chain/:orderRef', (req, res) => {
    try { res.json(chain.publicView(req.params.orderRef)); } catch (e) { fail(res, e); }
  });

  app.get('/api/open/v1/chain/:orderRef/gap', (req, res) => {
    try { res.json(chain.gapAnalysis(req.params.orderRef)); } catch (e) { fail(res, e); }
  });

  app.get('/api/open/v1/chain/schema', (req, res) => {
    res.json({
      roles: chain.LINK_ROLE_KEYS.map(k => ({ key: k, ...chain.LINK_ROLES[k] })),
      statuses: chain.LINK_STATUS
    });
  });

  // ---------- 登录态：登记与推进 ----------
  app.post('/api/chain', authUser, (req, res) => {
    try {
      const b = req.body || {};
      const rec = chain.addLink({
        orderRef: b.orderRef, projectId: b.projectId,
        companyId: req.user.companyId || '',
        role: b.role, providerName: b.providerName, providerId: b.providerId,
        certified: b.certified, certNote: b.certNote, status: b.status,
        detail: b.detail, contact: b.contact, evidenceRef: b.evidenceRef,
        createdBy: req.user.id
      });
      persist();
      res.json({ linkId: rec.id, role: rec.role, hash: rec.hash });
    } catch (e) { fail(res, e); }
  });

  app.get('/api/chain/:orderRef', authUser, (req, res) => {
    try {
      const c = chain.chainOf(req.params.orderRef);
      // 跨公司隔离：只返回本公司持有的链
      const cid = req.user.companyId || '';
      if (cid && c.links.some(l => l.companyId && l.companyId !== cid)) {
        c.links = c.links.filter(l => !l.companyId || l.companyId === cid);
        c.total = c.links.length;
      }
      res.json(c);
    } catch (e) { fail(res, e); }
  });

  app.post('/api/chain/:id/advance', authUser, (req, res) => {
    try {
      const b = req.body || {};
      const l = chain.advance(req.params.id, b.status, { detail: b.detail, evidenceRef: b.evidenceRef });
      persist();
      res.json({ ok: true, status: l.status, hash: l.hash });
    } catch (e) { fail(res, e); }
  });

  // 自动补全：从拖车任务/报关单抽取，零额外录入
  app.post('/api/chain/:orderRef/sync', authUser, (req, res) => {
    try {
      const b = req.body || {};
      const out = chain.syncFromOperations(req.params.orderRef, b.projectId || '', req.user.companyId || '');
      persist();
      res.json({ ok: true, added: out.added });
    } catch (e) { fail(res, e); }
  });

  app.get('/api/chain/:orderRef/gap', authUser, (req, res) => {
    try { res.json(chain.gapAnalysis(req.params.orderRef)); } catch (e) { fail(res, e); }
  });

  console.log('[routes] 执行链可视化已注册（公开 3 + 登录 5，共 8 个端点）');
}

module.exports = register;
