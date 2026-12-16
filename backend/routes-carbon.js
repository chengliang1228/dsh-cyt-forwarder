'use strict';
// 蓝海 B2 · EU ETS 碳费测算 路由（docs/site-spec-blueocean-ets.md）
// 端点总表（全部鉴权，公司内隔离）：
//   B1  POST   /api/carbon/estimate      估算碳费（authUser；任意登录会员可读）
//   B2  GET    /api/carbon/factors       本公司排放因子列表 + 内置默认（adminOnly）
//   B3  POST   /api/carbon/factors       新增本公司排放因子（adminOnly）
//   B4  PUT    /api/carbon/factors/:fid  改本公司因子（adminOnly）
//   B5  DELETE /api/carbon/factors/:fid  软删本公司因子（adminOnly）
//   B6  GET    /api/carbon/quota-prices  本公司配额价列表 + 内置默认（adminOnly）
//   B7  POST   /api/carbon/quota-prices  新增本公司配额价（adminOnly）
//   B8  PUT    /api/carbon/quota-prices/:qid 改本公司配额价（adminOnly）
//   B9  DELETE /api/carbon/quota-prices/:qid 软删本公司配额价（adminOnly）
//
// 设计要点（对齐 notary 模式）：
//   · 公司隔离：所有 companyId 一律从 req.user.companyId 派生，CRUD 校验归属，跨公司 → 404 not_found（不泄露存在性）；
//   · 不新增 requireModule 门禁（估算用 authUser、管理用 adminOnly），故 notify.js 模块表与前端 ALL_MODULES 均不改；
//   · 内置默认只读、全局共享、不可被单公司改。
const { authUser, adminOnly } = require('./auth');
const carbon = require('./carbon');
const notify = require('./notify');
const { httpError, logOp, parsePage } = notify;

/** 便捷失败响应（与 routes-notary 同款） */
function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.extra) Object.assign(body, e.extra);
  res.status((e && e.status) || 500).json(body);
}

function register(app) {

  // ---------- B1. 估算碳费（任意登录用户可读） ----------
  app.post('/api/carbon/estimate', authUser, (req, res) => {
    try {
      const r = carbon.estimate(req.body || {}, req.user);
      res.json(r);
    } catch (e) { fail(res, e); }
  });

  // ---------- B2. 因子列表（本公司 + 内置默认只读） ----------
  app.get('/api/carbon/factors', authUser, adminOnly, (req, res) => {
    try {
      res.json(carbon.listFactors(req.user, req.query || {}));
    } catch (e) { fail(res, e); }
  });

  // ---------- B3. 新增因子（本公司覆盖） ----------
  app.post('/api/carbon/factors', authUser, adminOnly, (req, res) => {
    try {
      const rec = carbon.saveFactor(req.user, req.body || {});
      res.json({ factor: rec });
    } catch (e) { fail(res, e); }
  });

  // ---------- B4. 改因子 ----------
  app.put('/api/carbon/factors/:fid', authUser, adminOnly, (req, res) => {
    try {
      const rec = carbon.updateFactor(req.user, req.params.fid, req.body || {});
      res.json({ factor: rec });
    } catch (e) { fail(res, e); }
  });

  // ---------- B5. 软删因子 ----------
  app.delete('/api/carbon/factors/:fid', authUser, adminOnly, (req, res) => {
    try {
      carbon.deleteFactor(req.user, req.params.fid);
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  // ---------- B6. 配额价列表（本公司 + 内置默认） ----------
  app.get('/api/carbon/quota-prices', authUser, adminOnly, (req, res) => {
    try {
      res.json(carbon.listQuotaPrices(req.user, req.query || {}));
    } catch (e) { fail(res, e); }
  });

  // ---------- B7. 新增配额价 ----------
  app.post('/api/carbon/quota-prices', authUser, adminOnly, (req, res) => {
    try {
      const rec = carbon.saveQuotaPrice(req.user, req.body || {});
      res.json({ price: rec });
    } catch (e) { fail(res, e); }
  });

  // ---------- B8. 改配额价 ----------
  app.put('/api/carbon/quota-prices/:qid', authUser, adminOnly, (req, res) => {
    try {
      const rec = carbon.updateQuotaPrice(req.user, req.params.qid, req.body || {});
      res.json({ price: rec });
    } catch (e) { fail(res, e); }
  });

  // ---------- B9. 软删配额价 ----------
  app.delete('/api/carbon/quota-prices/:qid', authUser, adminOnly, (req, res) => {
    try {
      carbon.deleteQuotaPrice(req.user, req.params.qid);
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  console.log('[routes] EU ETS 碳费测算路由已注册（B1 估算 + B2–B9 因子/配额价 CRUD，共 9 个端点）');
}

module.exports = register;
