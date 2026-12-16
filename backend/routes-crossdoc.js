'use strict';
// 单单一致校验 路由（backend/crossdoc.js 的 Express 接入）
//
// 两个入口刻意都开放：
//   /api/open/v1/crossdoc/check 免登录 —— 这是"敢被穿透"的另一面：
//   让任何货主的 agent 都能拿一份报价/单证来验一遍。坏货代不敢开这种接口，
//   这本身就是筛选（与 QuoteXRay 同一逻辑）。它不读库，输入全靠传入。
//   /api/crossdoc/* 登录态 —— 存字段快照、出留痕、可按订单回查。
const { data, persist } = require('./store');
const auth = require('./auth');
const { authUser } = auth;
const notify = require('./notify');
const { httpError } = notify;
const crossdoc = require('./crossdoc');

function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.extra) Object.assign(body, e.extra);
  res.status((e && e.status) || 500).json(body);
}

function register(app) {
  // ---------- 免登录公开校验 ----------
  app.post('/api/open/v1/crossdoc/check', (req, res) => {
    try {
      const b = req.body || {};
      if (!Array.isArray(b.docs) || b.docs.length === 0) throw httpError(400, 'docs_required');
      if (b.docs.length > 20) throw httpError(400, 'too_many_docs');
      res.json(crossdoc.check({ docs: b.docs }));
    } catch (e) { fail(res, e); }
  });

  app.get('/api/open/v1/crossdoc/schema', (req, res) => {
    res.json({
      docTypes: crossdoc.DOC_TYPE_KEYS.map(k => ({ key: k, name: crossdoc.DOC_TYPES[k] })),
      fields: crossdoc.FIELD_KEYS.map(k => ({ key: k, ...crossdoc.FIELDS[k] })),
      overweight40HQKg: crossdoc.OVERWEIGHT_40HQ_KG,
      rejectWeightKg: crossdoc.REJECT_WEIGHT_KG
    });
  });

  // ---------- 登录态：字段快照 ----------
  app.put('/api/crossdoc/:orderRef/facts', authUser, (req, res) => {
    try {
      const b = req.body || {};
      const rec = crossdoc.putFacts(req.params.orderRef, b.docType, b.fields || {}, { refNo: b.refNo, updatedBy: req.user.id });
      persist();
      res.json({ factId: rec.id, docType: rec.docType, fields: Object.keys(rec.fields).length });
    } catch (e) { fail(res, e); }
  });

  app.get('/api/crossdoc/:orderRef/facts', authUser, (req, res) => {
    try {
      const rows = crossdoc.getFacts(req.params.orderRef);
      res.json({ facts: rows, total: rows.length });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/crossdoc/:orderRef/check', authUser, (req, res) => {
    try {
      const out = crossdoc.check({ orderRef: req.params.orderRef });
      persist();
      res.json(out);
    } catch (e) { fail(res, e); }
  });

  app.get('/api/crossdoc/:orderRef/runs', authUser, (req, res) => {
    try {
      const rows = Object.values(data.crossdocRuns || {})
        .filter(r => r && r.orderRef === req.params.orderRef)
        .sort((a, b) => b.at - a.at)
        .slice(0, 50);
      res.json({ runs: rows, total: rows.length });
    } catch (e) { fail(res, e); }
  });

  console.log('[routes] 单单一致校验已注册（公开 2 + 登录 4，共 6 个端点）');
}

module.exports = register;
