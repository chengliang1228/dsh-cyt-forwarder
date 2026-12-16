'use strict';
// 车队档期市场 路由（backend/capacity.js 的 Express 接入）
//
// 权限：档期与需求的读写都需登录（涉及报价与履约承诺）。
// 但「某日全市场运力总览」与「某车队履约分」对外公开读——
// 前者是 agent 判断「明天港口还有没有车」的唯一入口，后者是货主选车队的依据。
const { data, persist } = require('./store');
const auth = require('./auth');
const { authUser } = auth;
const notify = require('./notify');
const { httpError } = notify;
const capacity = require('./capacity');

function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.extra) Object.assign(body, e.extra);
  res.status((e && e.status) || 500).json(body);
}

function register(app) {
  // ---------- 免登录公开读 ----------
  app.get('/api/open/v1/capacity/board', (req, res) => {
    try {
      const q = req.query || {};
      res.json(capacity.capacityBoard(q.date || notify.todayStr(), q.area));
    } catch (e) { fail(res, e); }
  });

  app.get('/api/open/v1/capacity/reliability', (req, res) => {
    try {
      const pid = String((req.query || {}).providerId || '');
      if (!pid) throw httpError(400, 'providerId_required');
      res.json(capacity.reliabilityOf(pid));
    } catch (e) { fail(res, e); }
  });

  app.get('/api/open/v1/capacity/schema', (req, res) => {
    res.json({
      areas: capacity.AREA_KEYS.map(k => ({ key: k, name: capacity.AREAS[k] })),
      containerTypes: capacity.CONTAINER_TYPES,
      slotStatuses: capacity.SLOT_STATUS,
      demandStatuses: capacity.DEMAND_STATUS,
      fulfillments: capacity.FULFILLMENT
    });
  });

  // ---------- 档期（车队侧） ----------
  app.post('/api/capacity/slots', authUser, (req, res) => {
    try {
      const b = req.body || {};
      const s = capacity.publishSlot({
        providerId: b.providerId || req.user.id,
        providerName: b.providerName || req.user.name,
        date: b.date, slots: b.slots, containerTypes: b.containerTypes,
        area: b.area, pricePerTrip: b.pricePerTrip, currency: b.currency, note: b.note
      });
      persist();
      res.json({ slotId: s.id, date: s.date, slots: s.slots, status: s.status });
    } catch (e) { fail(res, e); }
  });

  app.get('/api/capacity/slots', authUser, (req, res) => {
    try {
      const q = req.query || {};
      res.json(capacity.listSlots({
        date: q.date, dateFrom: q.dateFrom, dateTo: q.dateTo, area: q.area,
        providerId: q.providerId, containerType: q.containerType,
        includePast: q.includePast === '1', includeFull: q.includeFull === '1'
      }));
    } catch (e) { fail(res, e); }
  });

  app.post('/api/capacity/slots/:id/book', authUser, (req, res) => {
    try {
      const b = req.body || {};
      const out = capacity.bookSlot(req.params.id, { userId: req.user.id, companyId: req.user.companyId || '' }, {
        count: b.count, projectId: b.projectId, pickupFrom: b.pickupFrom, destination: b.destination
      });
      persist();
      res.json({ bookingId: out.booking.id, remain: out.slot.available, truckingTaskId: out.truckingTaskId || '' });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/capacity/slots/:id/fulfill', authUser, (req, res) => {
    try {
      const b = req.body || {};
      const bk = capacity.fulfill(b.bookingId, b.result, req.user.id);
      persist();
      res.json({ ok: true, bookingId: bk.id, fulfillment: bk.fulfillment, status: bk.status });
    } catch (e) { fail(res, e); }
  });

  app.get('/api/capacity/slots/:id', authUser, (req, res) => {
    try {
      const s = data.capacitySlots && data.capacitySlots[req.params.id];
      if (!s || s.deleted) throw httpError(404, 'not_found');
      res.json({ slot: s });
    } catch (e) { fail(res, e); }
  });

  // ---------- 需求（货代侧） ----------
  app.post('/api/capacity/demands', authUser, (req, res) => {
    try {
      const b = req.body || {};
      const d = capacity.publishDemand({
        companyId: req.user.companyId || '', date: b.date, needSlots: b.needSlots,
        containerTypes: b.containerTypes, area: b.area, from: b.from, to: b.to,
        priceCap: b.priceCap, currency: b.currency, note: b.note
      });
      persist();
      res.json({ demandId: d.id, status: d.status });
    } catch (e) { fail(res, e); }
  });

  app.get('/api/capacity/demands', authUser, (req, res) => {
    try {
      const q = req.query || {};
      res.json(capacity.listDemands({ date: q.date, area: q.area, companyId: q.companyId || '', status: q.status }));
    } catch (e) { fail(res, e); }
  });

  app.post('/api/capacity/demands/:id/bid', authUser, (req, res) => {
    try {
      const b = req.body || {};
      const r = capacity.bid(req.params.id, b.providerId || req.user.id, {
        providerName: b.providerName || req.user.name, slots: b.slots, pricePerTrip: b.pricePerTrip, currency: b.currency, note: b.note
      });
      persist();
      res.json({ bidId: r.id, status: r.status });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/capacity/demands/:id/accept', authUser, (req, res) => {
    try {
      const b = req.body || {};
      const out = capacity.acceptBid(req.params.id, b.bidId, b.slotId);
      persist();
      res.json({ ok: true, status: out.demand.status, providerName: out.bid.providerName, price: out.bid.pricePerTrip });
    } catch (e) { fail(res, e); }
  });

  app.get('/api/capacity/demands/:id/match', authUser, (req, res) => {
    try { res.json(capacity.match(req.params.id)); } catch (e) { fail(res, e); }
  });

  app.post('/api/capacity/demands/:id/close', authUser, (req, res) => {
    try {
      const d = capacity.closeDemand(req.params.id, (req.body || {}).status);
      persist();
      res.json({ ok: true, status: d.status });
    } catch (e) { fail(res, e); }
  });

  console.log('[routes] 车队档期市场已注册（公开读 3 + 登录 10，共 13 个端点）');
}

module.exports = register;
