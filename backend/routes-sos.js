'use strict';
// 救急工单 路由（backend/sos.js 的 Express 接入）
//
// 权限设计的两个要点：
//   1. 开单/派单/结案走登录态，且绑定 companyId —— 救急工单直接关联钱（报价）和责任（留证），
//      绝不能匿名操作。
//   2. 「救急能力画像」是公开读的（/api/open/v1/sos/profile）—— 它是本系统能生产的
//      最硬的质量信号之一，藏着就浪费了。但只读聚合结论，不读工单正文。
const { data, persist } = require('./store');
const auth = require('./auth');
const { authUser } = auth;
const notify = require('./notify');
const { httpError } = notify;
const sos = require('./sos');

function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.extra) Object.assign(body, e.extra);
  res.status((e && e.status) || 500).json(body);
}

function register(app) {
  // ---------- 免登录公开读 ----------
  app.get('/api/open/v1/sos/profile', (req, res) => {
    try {
      const cid = String((req.query || {}).companyId || '');
      if (!cid) throw httpError(400, 'companyId_required');
      res.json(sos.profile(cid, { minSample: (req.query || {}).minSample }));
    } catch (e) { fail(res, e); }
  });

  // 异常类型与 SLA 承诺表（对外公开——敢承诺才叫服务）
  app.get('/api/open/v1/sos/schema', (req, res) => {
    res.json({
      types: sos.SOS_TYPE_KEYS.map(k => ({ key: k, ...sos.SOS_TYPES[k] })),
      flow: sos.STATUS_FLOW
    });
  });

  // ---------- 登录态 ----------
  app.post('/api/sos', authUser, (req, res) => {
    try {
      const b = req.body || {};
      const t = sos.create({
        type: b.type, companyId: req.user.companyId || b.companyId,
        projectId: b.projectId, place: b.place, desc: b.desc,
        needByMin: b.needByMin, contactName: b.contactName, contactPhone: b.contactPhone,
        createdBy: req.user.id
      });
      persist();
      res.json({ ticketId: t.id, sosNo: t.sosNo, status: t.status, sla: t.sla, severity: t.severity });
    } catch (e) { fail(res, e); }
  });

  app.get('/api/sos', authUser, (req, res) => {
    try {
      const cid = req.user.companyId || '';
      const status = String((req.query || {}).status || '');
      let rows = Object.values(data.sosTickets || {}).filter(t => t && !t.deleted && t.companyId === cid);
      if (status) rows = rows.filter(t => t.status === status);
      rows.sort((a, b) => num(b.createdAt) - num(a.createdAt));
      res.json({ tickets: rows.slice(0, 200), total: rows.length });
    } catch (e) { fail(res, e); }
  });

  app.get('/api/sos/board', authUser, (req, res) => {
    try { res.json(sos.activeBoard(req.user.companyId || '')); } catch (e) { fail(res, e); }
  });

  app.get('/api/sos/:id', authUser, (req, res) => {
    try {
      const t = data.sosTickets && data.sosTickets[req.params.id];
      if (!t || t.deleted) throw httpError(404, 'not_found');
      if (t.companyId !== (req.user.companyId || '')) throw httpError(403, 'forbidden');
      res.json({ ticket: t, timing: sos.timing(t), score: sos.scoreTicket(t) });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/sos/:id/dispatch', authUser, (req, res) => {
    try {
      const out = sos.dispatch(req.params.id, (req.body || {}).providerIds, req.user.id);
      persist();
      res.json({ ok: true, status: out.ticket.status, offers: out.offers.map(o => ({ id: o.id, providerId: o.providerId, providerName: o.providerName })) });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/sos/:id/offer', authUser, (req, res) => {
    try {
      const b = req.body || {};
      const o = sos.offer(req.params.id, req.user.id, {
        providerName: b.providerName || req.user.name, etaMin: b.etaMin, quoteAmount: b.quoteAmount, currency: b.currency, note: b.note
      });
      persist();
      res.json({ offerId: o.id, status: o.status, etaMin: o.etaMin, quoteAmount: o.quoteAmount });
    } catch (e) { fail(res, e); }
  });

  app.get('/api/sos/:id/offers', authUser, (req, res) => {
    try {
      const t = data.sosTickets && data.sosTickets[req.params.id];
      if (!t || t.deleted) throw httpError(404, 'not_found');
      const rows = Object.values(data.sosOffers || {}).filter(o => o && o.ticketId === req.params.id);
      res.json({ offers: rows, total: rows.length });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/sos/:id/accept', authUser, (req, res) => {
    try {
      const out = sos.accept(req.params.id, (req.body || {}).offerId, req.user.id);
      persist();
      res.json({ ok: true, status: out.ticket.status, providerName: out.offer.providerName, quote: out.offer.quoteAmount });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/sos/:id/onsite', authUser, (req, res) => {
    try {
      const b = req.body || {};
      const t = sos.markOnSite(req.params.id, req.user.id, { kind: b.kind, lat: b.lat, lng: b.lng, ref: b.ref, text: b.text });
      persist();
      res.json({ ok: true, status: t.status, onSiteAt: new Date(t.onSiteAt).toISOString(), timing: sos.timing(t) });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/sos/:id/evidence', authUser, (req, res) => {
    try {
      const b = req.body || {};
      const t = sos.addEvidence(req.params.id, req.user.id, { kind: b.kind, lat: b.lat, lng: b.lng, ref: b.ref, text: b.text });
      persist();
      res.json({ ok: true, evidence: t.evidence.length });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/sos/:id/resolve', authUser, (req, res) => {
    try {
      const t = sos.resolve(req.params.id, req.user.id, (req.body || {}).note);
      persist();
      res.json({ ok: true, status: t.status, timing: sos.timing(t), score: sos.scoreTicket(t) });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/sos/:id/close', authUser, (req, res) => {
    try {
      const t = sos.close(req.params.id, req.user.id);
      persist();
      res.json({ ok: true, status: t.status });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/sos/:id/cancel', authUser, (req, res) => {
    try {
      const t = sos.cancel(req.params.id, req.user.id, (req.body || {}).note);
      persist();
      res.json({ ok: true, status: t.status });
    } catch (e) { fail(res, e); }
  });

  // 资源方表现（派单决策用）
  app.get('/api/sos/provider/:pid', authUser, (req, res) => {
    try { res.json(sos.providerProfile(req.params.pid)); } catch (e) { fail(res, e); }
  });

  console.log('[routes] 救急工单已注册（公开读 2 + 登录 11，共 13 个端点）');
}

function num(v, d) { const n = Number(v); return isFinite(n) ? n : (d === undefined ? 0 : d); }

module.exports = register;
