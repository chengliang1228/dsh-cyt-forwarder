'use strict';
// ==========================================================================
// 货主需求路由 DemandRouter · 路由（第八期）
// --------------------------------------------------------------------------
// 定向邀请制：发需求 → 按专精匹配 → 只邀请这几家 → 回标 → 定标 → 交换联系方式。
// 不提供"全网可见的需求大厅"接口——那会立刻退化成压价场（详见 demand.js 顶部）。
// ==========================================================================
const demand = require('./demand');
const auth = require('./auth');
const { authUser } = auth;
const notify = require('./notify');
const { httpError, logOp } = notify;
const { data, persist } = require('./store');
const mcp = require('./mcp');

function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.message) body.message = e.message;
  if (e && e.extra) Object.assign(body, e.extra);
  res.status((e && e.status) || 500).json(body);
}

function register(app) {
  demand.ensure();

  // 1. 创建需求
  app.post('/api/demands', authUser, (req, res) => {
    try {
      const d = demand.createDemand(req.user, req.body || {});
      persist();
      logOp(req.user, { action: 'CREATE', entity: 'DEMAND', entityId: d.id, summary: '发布需求 ' + d.demandNo + '（' + d.origin + '→' + d.destPort + '）' });
      res.json({ demand: demand.view(d, req.user) });
    } catch (e) { fail(res, e); }
  });

  // 2. 我的需求
  app.get('/api/demands', authUser, (req, res) => {
    try {
      const rows = Object.values(data.shipperDemands)
        .filter(d => d && !d.deleted && (d.shipperUserId === req.user.id || d.createdBy === req.user.id))
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
        .map(d => demand.view(d, req.user));
      res.json({ demands: rows });
    } catch (e) { fail(res, e); }
  });

  // 3. 详情
  app.get('/api/demands/:id', authUser, (req, res) => {
    try {
      const d = data.shipperDemands[req.params.id];
      if (!d || d.deleted) throw httpError(404, 'not_found');
      const isOwner = d.shipperUserId === req.user.id || d.createdBy === req.user.id;
      // 非发布方仅在受邀时可见
      if (!isOwner) {
        const inv = Object.values(data.demandInvites || {}).find(x => x && !x.deleted && x.demandId === d.id && x.companyId === (req.user.companyId || ''));
        if (!inv) throw httpError(403, 'not_invited');
      }
      res.json({ demand: demand.view(d, req.user) });
    } catch (e) { fail(res, e); }
  });

  // 4. 预览匹配（不发出邀请，先看会邀请到谁）
  app.post('/api/demands/:id/match', authUser, (req, res) => {
    try {
      const d = data.shipperDemands[req.params.id];
      if (!d || d.deleted) throw httpError(404, 'not_found');
      if (d.shipperUserId !== req.user.id && d.createdBy !== req.user.id) throw httpError(403, 'not_owner');
      const m = demand.matchForwarders(d, (req.body || {}).count);
      res.json({ matched: m.matched, fallback: m.fallback, note: m.note, wanted: m.wanted });
    } catch (e) { fail(res, e); }
  });

  // 5. 定向邀请
  app.post('/api/demands/:id/invite', authUser, (req, res) => {
    try {
      const d = data.shipperDemands[req.params.id];
      if (!d || d.deleted) throw httpError(404, 'not_found');
      if (d.shipperUserId !== req.user.id && d.createdBy !== req.user.id) throw httpError(403, 'not_owner');
      const out = demand.invite(d, (req.body || {}).count);
      persist();
      logOp(req.user, {
        action: 'INVITE', entity: 'DEMAND', entityId: d.id,
        summary: '邀请 ' + out.invites.length + ' 家货代回标 ' + d.demandNo,
        detail: { fallback: out.fallback, companies: out.invites.map(i => i.companyName) }
      });
      res.json({ invites: out.invites, fallback: out.fallback, note: out.note, rfqNo: out.rfq.rfqNo });
    } catch (e) { fail(res, e); }
  });

  // 6. 受邀回标
  app.post('/api/demands/:id/bids', authUser, (req, res) => {
    try {
      const d = data.shipperDemands[req.params.id];
      if (!d || d.deleted) throw httpError(404, 'not_found');
      const bid = demand.bid(d, req.user, req.body || {});
      persist();
      logOp(req.user, {
        action: 'BID', entity: 'DEMAND', entityId: d.id,
        summary: '对需求 ' + d.demandNo + ' 回标（穿透风险 ' + (bid.xray ? bid.xray.risks.length : 0) + ' 处）',
        detail: { grade: bid.xray && bid.xray.grade, allInCap: bid.xray && bid.xray.allIn.allInCap }
      });
      res.json({ bid });
    } catch (e) { fail(res, e); }
  });

  // 7. 看回标（仅发布方）
  app.get('/api/demands/:id/bids', authUser, (req, res) => {
    try {
      const d = data.shipperDemands[req.params.id];
      if (!d || d.deleted) throw httpError(404, 'not_found');
      if (d.shipperUserId !== req.user.id && d.createdBy !== req.user.id) throw httpError(403, 'not_owner');
      const bids = Object.values(data.rfqBids || {})
        .filter(b => b && !b.deleted && b.demandId === d.id)
        .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
        .map(b => ({
          id: b.id, vendorName: b.vendorName, companyId: b.companyId,
          items: b.items, currency: b.currency, transitDays: b.transitDays,
          spaceGuaranteed: b.spaceGuaranteed, note: b.note,
          xraySummary: b.xray ? { grade: b.xray.grade, riskScore: b.xray.riskScore, highRiskCount: b.xray.highRiskCount, allInCap: b.xray.allIn.allInCap } : null,
          trustScore: b.trustScore, status: b.status, createdAt: b.createdAt
        }));
      res.json({ bids });
    } catch (e) { fail(res, e); }
  });

  // 8. 评估：复用 MCP 的 toolCompare，保证与货代内部比价同一口径
  app.post('/api/demands/:id/evaluate', authUser, (req, res) => {
    try {
      const d = data.shipperDemands[req.params.id];
      if (!d || d.deleted) throw httpError(404, 'not_found');
      if (d.shipperUserId !== req.user.id && d.createdBy !== req.user.id) throw httpError(403, 'not_owner');
      const bids = Object.values(data.rfqBids || {}).filter(b => b && !b.deleted && b.demandId === d.id);
      if (!bids.length) throw httpError(400, 'no_bids');
      const options = bids.map(b => ({
        vendorName: b.vendorName, companyId: b.companyId,
        trustScore: b.trustScore === null || b.trustScore === undefined ? undefined : b.trustScore,
        transitDays: b.transitDays || null, spaceGuaranteed: b.spaceGuaranteed,
        quote: {
          items: b.items, origin: d.origin, destPort: d.destPort,
          containerType: d.containerType, containerMode: d.containerMode,
          tradeTerm: d.tradeTerm, currency: b.currency,
          validUntil: (data.rfqs[d.rfqId] || {}).validUntil || '',
          fxLocked: b.fxLocked, spaceGuaranteed: b.spaceGuaranteed
        }
      }));
      const out = mcp.toolCompare({ options, weights: (req.body || {}).weights });
      const ranked = out.structured.ranked.map(row => Object.assign({}, row, { bidId: bids[row.index].id }));
      const recommended = Object.assign({}, out.structured.recommended, { bidId: bids[out.structured.recommended.index].id });
      res.json({ evaluation: { demandNo: d.demandNo, weights: out.structured.weights, ranked, recommended, warnings: out.structured.warnings }, human: out.human });
    } catch (e) { fail(res, e); }
  });

  // 9. 定标（同时交换联系方式）
  app.post('/api/demands/:id/award', authUser, (req, res) => {
    try {
      const d = data.shipperDemands[req.params.id];
      if (!d || d.deleted) throw httpError(404, 'not_found');
      const out = demand.award(d, req.user, (req.body || {}).bidId, (req.body || {}).reason);
      persist();
      logOp(req.user, { action: 'AWARD', entity: 'DEMAND', entityId: d.id, summary: '需求 ' + d.demandNo + ' 定标 → ' + out.vendorContact.companyName });
      res.json(out);
    } catch (e) { fail(res, e); }
  });

  // 10. 取消
  app.post('/api/demands/:id/cancel', authUser, (req, res) => {
    try {
      const d = data.shipperDemands[req.params.id];
      if (!d || d.deleted) throw httpError(404, 'not_found');
      if (d.shipperUserId !== req.user.id && d.createdBy !== req.user.id) throw httpError(403, 'not_owner');
      if (d.status === 'AWARDED') throw httpError(409, 'already_awarded');
      d.status = 'CANCELLED'; d.updatedAt = Date.now();
      persist();
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  // 11. 我受邀的需求（货代视角）——这是同行货代的获客漏斗入口
  app.get('/api/demand-invites', authUser, (req, res) => {
    try {
      res.json({ invites: demand.invitesFor(req.user.companyId || '') });
    } catch (e) { fail(res, e); }
  });

  // 12. 受邀方接受/婉拒
  app.post('/api/demand-invites/:id/decline', authUser, (req, res) => {
    try {
      const inv = data.demandInvites[req.params.id];
      if (!inv || inv.deleted) throw httpError(404, 'not_found');
      if (inv.companyId !== (req.user.companyId || '')) throw httpError(403, 'not_invitee');
      if (inv.status !== 'INVITED') throw httpError(409, 'already_responded');
      inv.status = 'DECLINED'; inv.respondedAt = Date.now();
      inv.declineReason = String((req.body || {}).reason || '').slice(0, 200);
      persist();
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  console.log('[routes] 货主需求路由已注册（定向邀请制，共 11 个端点）');
}

module.exports = register;
