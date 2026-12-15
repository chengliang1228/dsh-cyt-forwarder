'use strict';
// 客户信用与垫资风控 路由（backend/credit.js 的 Express 接入）
//
// 全部走登录态 + 公司隔离：信用额度与垫资是一家货代最敏感的财务数据，
// 不存在任何"对外公开"的版本。这与 TrustScore / 执行链不同——
// 后者的价值在于公开，前者的价值在于保密。
const { persist } = require('./store');
const auth = require('./auth');
const { authUser, adminOnly } = auth;
const notify = require('./notify');
const { httpError } = notify;
const credit = require('./credit');

function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.extra) Object.assign(body, e.extra);
  res.status((e && e.status) || 500).json(body);
}

function cid(req) { return req.user.companyId || ''; }

function register(app) {
  // ---------- 垫资风控设置（主账户）----------
  app.put('/api/credit/settings', authUser, adminOnly, (req, res) => {
    try {
      const s = credit.setSettings(cid(req), req.body || {});
      persist();
      res.json({ settings: s });
    } catch (e) { fail(res, e); }
  });

  app.get('/api/credit/settings', authUser, notify.requireModule('finance'), (req, res) => {
    try { res.json({ settings: credit.getSettings(cid(req)) }); } catch (e) { fail(res, e); }
  });

  // ---------- 敞口 ----------
  app.get('/api/credit/exposure', authUser, notify.requireModule('finance'), (req, res) => {
    try { res.json(credit.exposure(cid(req))); } catch (e) { fail(res, e); }
  });

  app.get('/api/credit/customer/:name', authUser, notify.requireModule('finance'), (req, res) => {
    try {
      res.json({
        exposure: credit.customerExposure(cid(req), req.params.name),
        behavior: credit.paymentBehavior(cid(req), req.params.name),
        suggestedGrade: credit.suggestGrade(cid(req), req.params.name),
        suggestedLimit: credit.suggestLimit(cid(req), req.params.name)
      });
    } catch (e) { fail(res, e); }
  });

  // ---------- 信用档案 ----------
  app.get('/api/credit/profiles', authUser, notify.requireModule('finance'), (req, res) => {
    try {
      const rows = credit.listProfiles(cid(req)).map(p => {
        const ce = credit.customerExposure(cid(req), p.customerName);
        return Object.assign({}, p, { used: ce.arOutstanding, remain: Math.max(0, p.limit - ce.arOutstanding) });
      });
      res.json({ profiles: rows, total: rows.length });
    } catch (e) { fail(res, e); }
  });

  app.put('/api/credit/profiles', authUser, adminOnly, (req, res) => {
    try {
      const p = credit.upsertProfile(cid(req), req.body || {});
      persist();
      res.json({ profile: p });
    } catch (e) { fail(res, e); }
  });

  // 说明：上面 4 个只读接口加了 finance 门禁——它们是「客户授信 / 资金敞口 / 信用档案」，
  // 正是本文件开头说「一家货代最敏感的财务数据」的那部分；写操作本来就是 adminOnly。
  // 而下面的 check-order 刻意**不加**门禁：它是接单决策，属于录单流程的一环，
  // 操作员即使没有 finance 权限也必须能下单，加了门禁会直接卡住正常录单。
  // ---------- 接单决策（本模块唯一会直接影响钱的动作）----------
  app.post('/api/credit/check-order', authUser, (req, res) => {
    try {
      const b = req.body || {};
      if (b.cnyAmount === undefined && b.amount === undefined) throw httpError(400, 'amount_required');
      res.json(credit.checkOrder(cid(req), {
        customerName: b.customerName,
        cnyAmount: b.cnyAmount != null ? b.cnyAmount : b.amount,
        advanceCnyAmount: b.advanceCnyAmount
      }));
    } catch (e) { fail(res, e); }
  });

  console.log('[routes] 客户信用与垫资风控已注册（共 6 个端点）');
}

module.exports = register;
