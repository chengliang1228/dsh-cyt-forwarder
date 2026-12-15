'use strict';
// Agent 时代 · L3 可执行层：结构化询价协议 RFQ（docs/agent-era-blueprint.md §3.4.2）
//
// 要解决的核心问题：
//   今天货主"比价"之所以无效，不是因为不想比，而是**各家按不同口径报价**——
//   A 报的是港到港裸海运费，B 报的是门到门全包价，C 漏了 THC，D 没说保不保舱。
//   把这些报价摆在一起比，比出来的"最低价"系统性偏向报价最不完整的那家。
//   这正是那 72.3% 投诉里"近六成触发点是初期只比价选了最低价"的机制。
//
// 本协议的对策只有一条硬规则：**缺必填字段，询价单不予受理**（missing_fields）。
//   强制同口径，是所有后续比价有意义的前提。这条规则会惹恼一部分人，但它是对的。
//
// 数据边界：询价单与回标按 companyId 隔离；跨公司只能看到自己发起的、或自己回标过的。
const { data, persist, newId } = require('./store');
const auth = require('./auth');
const { authUser } = auth;
const notify = require('./notify');
const { httpError, logOp } = notify;
const quotexray = require('./quotexray');
const trustscore = require('./trustscore');
const mcp = require('./mcp');

const CONTAINER_TYPES = ['20GP', '40GP', '40HQ', '45HQ', 'LCL'];
const CONTAINER_MODES = ['FCL', 'LCL'];
const TRADE_TERMS = ['EXW', 'FOB', 'CFR', 'CIF', 'DAP', 'DDP'];
const CARGO_TYPES = ['普货', '敏感货', '危险品', '冷冻货', '超限货', '散货/拼箱'];
const RFQ_STATUS = ['OPEN', 'BIDDING', 'CLOSED', 'CANCELLED'];

// 必填字段：同口径的底线。缺任何一项都不予受理。
const REQUIRED_FIELDS = [
  { key: 'origin', label: '起运港', hint: '如 CNSHA（上海）' },
  { key: 'destPort', label: '目的港', hint: '如 NLRTM（鹿特丹）' },
  { key: 'containerType', label: '箱型', hint: '20GP / 40GP / 40HQ / 45HQ / LCL' },
  { key: 'containerMode', label: '整拼', hint: 'FCL 整箱 / LCL 拼箱' },
  { key: 'tradeTerm', label: '贸易条款', hint: 'EXW / FOB / CFR / CIF / DAP / DDP ...' },
  { key: 'cargoType', label: '货物类型', hint: '普货 / 敏感货 / 危险品 ...（敏感货瞒报是重大风险源）' },
  { key: 'readyDate', label: '货物就绪日', hint: 'YYYY-MM-DD' },
  { key: 'validUntil', label: '报价有效期', hint: 'YYYY-MM-DD，防止旺季临时涨价' }
];
// 条件必填：整箱要箱量，拼箱要体积或重量
const CONDITIONAL = {
  FCL: [{ key: 'quantity', label: '箱量', hint: '整箱必须给箱量，否则无法核算' }],
  LCL: [{ key: 'grossWeight', label: '毛重(KG)' }, { key: 'volume', label: '体积(CBM)' }]
};

function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.extra) Object.assign(body, e.extra);
  res.status((e && e.status) || 500).json(body);
}
function str(v, max) { const s = String(v == null ? '' : v).trim(); return max ? s.slice(0, max) : s; }
function day(v) { return /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : ''; }

function ensureCollections() {
  if (!data.rfqs) data.rfqs = {};
  if (!data.rfqBids) data.rfqBids = {};
}

function genRfqNo() {
  const d = new Date();
  const ymd = d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
  let n = Object.values(data.rfqs || {}).length + 1;
  let no;
  do { no = 'RFQ' + ymd + String(n).padStart(3, '0'); n++; }
  while (Object.values(data.rfqs).some(r => r && r.rfqNo === no));
  return no;
}

/** 可见范围：本公司发起的 + 本公司回标过的 + 本公司被定向邀请的。绝不跨公司泄露。 */
function visibleRfqIds(u) {
  const ids = new Set();
  Object.values(data.rfqs || {}).forEach(r => {
    if (!r || r.deleted) return;
    if (r.companyId && u.companyId && r.companyId === u.companyId) { ids.add(r.id); return; }
    if (r.createdBy === u.id) { ids.add(r.id); return; }
    // 第八期：货主需求的定向邀请——受邀公司可见该询价单。
    // 这是"定向邀请制"的入口，不是公开大厅：只有 demandInvites 里存在的公司才可见。
    if (r.visibility === 'INVITE' && u.companyId) {
      const invited = Object.values(data.demandInvites || {}).some(x =>
        x && !x.deleted && x.rfqId === r.id && x.companyId === u.companyId);
      if (invited) ids.add(r.id);
    }
  });
  Object.values(data.rfqBids || {}).forEach(b => {
    if (!b || b.deleted) return;
    if (b.companyId && u.companyId && b.companyId === u.companyId) ids.add(b.rfqId);
    if (b.createdBy === u.id) ids.add(b.rfqId);
  });
  return ids;
}

function register(app) {
  ensureCollections();

  // 1. 创建询价单 —— 强制同口径，缺必填字段直接 422 missing_fields
  app.post('/api/rfq', authUser, (req, res) => {
    try {
      const u = req.user;
      const b = req.body || {};
      const missing = [];
      REQUIRED_FIELDS.forEach(f => { if (!str(b[f.key])) missing.push(f); });
      const mode = String(b.containerMode || '').toUpperCase();
      if (CONTAINER_MODES.indexOf(mode) < 0) throw httpError(400, 'invalid_container_mode');
      (CONDITIONAL[mode] || []).forEach(f => { if (!b[f.key]) missing.push(f); });
      // 拼箱：毛重与体积至少给一个（计费吨需要）
      if (mode === 'LCL' && !b.grossWeight && !b.volume) {
        missing.push({ key: 'grossWeight|volume', label: '毛重或体积', hint: '拼箱必须至少给出毛重或体积之一，否则无法算计费吨' });
      }
      if (missing.length) {
        const e = httpError(422, 'missing_fields');
        e.extra = {
          message: '询价单缺必填字段，不予受理——不同口径的报价放在一起比没有意义，比出来的"最低价"会系统性偏向报价最不完整的那家。',
          missing: missing.map(f => ({ field: f.key, label: f.label, hint: f.hint }))
        };
        throw e;
      }
      if (CONTAINER_TYPES.indexOf(String(b.containerType)) < 0) throw httpError(400, 'invalid_container_type');
      if (TRADE_TERMS.indexOf(String(b.tradeTerm).toUpperCase()) < 0) throw httpError(400, 'invalid_trade_term');
      if (CARGO_TYPES.indexOf(str(b.cargoType)) < 0) throw httpError(400, 'invalid_cargo_type');
      const ready = day(b.readyDate), until = day(b.validUntil);
      if (!ready) throw httpError(400, 'invalid_ready_date');
      if (!until) throw httpError(400, 'invalid_valid_until');
      // 静默吞值防护：数量缺失/非数字/≤0 一律拒绝，绝不默认成 0 存库
      // （否则会生成一张「0 箱量」的竞价单，供应商无法回标，且前端比价全错）
      const qty = Number(b.quantity);
      if (!isFinite(qty) || qty <= 0) throw httpError(400, 'invalid_quantity');

      const now = Date.now();
      const id = newId('rfq');
      const rfq = {
        id, rfqNo: genRfqNo(), companyId: u.companyId || '', createdBy: u.id,
        origin: str(b.origin, 40), destPort: str(b.destPort, 40),
        containerType: String(b.containerType), containerMode: mode,
        quantity: qty,
        grossWeight: Number(b.grossWeight) || 0, volume: Number(b.volume) || 0,
        cargoType: str(b.cargoType), cargoDesc: str(b.cargoDesc, 200),
        tradeTerm: String(b.tradeTerm).toUpperCase(),
        readyDate: ready, validUntil: until,
        spaceGuaranteed: b.spaceGuaranteed === true,
        needCustoms: b.needCustoms !== false, needTruck: b.needTruck === true, needInsurance: b.needInsurance === true,
        targetTransitDays: Number(b.targetTransitDays) || 0,
        note: str(b.note, 500),
        status: 'OPEN', closedAt: null, chosenBidId: null,
        createdAt: now, updatedAt: now, deleted: false
      };
      data.rfqs[id] = rfq;
      persist();
      logOp(u, { action: 'CREATE', entity: 'RFQ', entityId: id, summary: '新建询价单 ' + rfq.rfqNo + '（' + rfq.origin + '→' + rfq.destPort + '）' });
      res.json({ rfq });
    } catch (e) { fail(res, e); }
  });

  // 2. 列表
  app.get('/api/rfq', authUser, (req, res) => {
    try {
      const u = req.user;
      const ids = visibleRfqIds(u);
      const list = Object.values(data.rfqs || {})
        .filter(r => r && !r.deleted && ids.has(r.id))
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
        .map(r => Object.assign({}, r, {
          bidCount: Object.values(data.rfqBids || {}).filter(x => x && !x.deleted && x.rfqId === r.id).length
        }));
      res.json({ rfqs: list });
    } catch (e) { fail(res, e); }
  });

  // 3. 详情（含回标；回标只暴露必要字段，不泄露对方内部成本结构）
  app.get('/api/rfq/:id', authUser, (req, res) => {
    try {
      const u = req.user;
      const r = data.rfqs[req.params.id];
      if (!r || r.deleted || !visibleRfqIds(u).has(r.id)) throw httpError(404, 'not_found');
      const bids = Object.values(data.rfqBids || {})
        .filter(b => b && !b.deleted && b.rfqId === r.id)
        .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
        .map(b => ({
          id: b.id, vendorName: b.vendorName, companyId: b.companyId,
          items: b.items, currency: b.currency, transitDays: b.transitDays,
          spaceGuaranteed: b.spaceGuaranteed, note: b.note,
          xraySummary: b.xray ? { grade: b.xray.grade, riskScore: b.xray.riskScore, highRiskCount: b.xray.highRiskCount, allInCap: b.xray.allIn.allInCap } : null,
          trustScore: b.trustScore, status: b.status, createdAt: b.createdAt
        }));
      res.json({ rfq: r, bids });
    } catch (e) { fail(res, e); }
  });

  // 4. 回标 —— 自动跑穿透，并尝试取该货代的 TrustScore
  app.post('/api/rfq/:id/bids', authUser, (req, res) => {
    try {
      const u = req.user;
      const r = data.rfqs[req.params.id];
      if (!r || r.deleted || !visibleRfqIds(u).has(r.id)) throw httpError(404, 'not_found');
      if (r.status === 'CLOSED' || r.status === 'CANCELLED') throw httpError(409, 'rfq_closed');
      const b = req.body || {};
      const items = Array.isArray(b.items) ? b.items : [];
      if (!items.length) throw httpError(400, 'invalid_items');
      if (items.length > 100) throw httpError(400, 'too_many_items');
      items.forEach(it => {
        if (!str(it.label)) throw httpError(400, 'invalid_item_label');
        const amt = Number(it.amount);
        if (!isFinite(amt) || amt < 0) throw httpError(400, 'invalid_item_amount');
      });
      const now = Date.now();
      const id = newId('bid');
      // 穿透：用询价单的统一口径（贸易条款/币种/有效期/箱型）跑，保证各家在同一把尺子下被衡量
      const xray = quotexray.xray({
        items, origin: r.origin, destPort: r.destPort,
        containerType: r.containerType, containerMode: r.containerMode,
        tradeTerm: r.tradeTerm, currency: String(b.currency || 'CNY').toUpperCase(),
        validUntil: r.validUntil, fxLocked: b.fxLocked === true,
        spaceGuaranteed: b.spaceGuaranteed === true
      });
      // 回标方可选择公开自己的 TrustScore（不强制——但公开了在比价里会加分）
      let trust = null;
      if (b.publishTrustScore !== false && u.companyId) {
        const s = trustscore.computeForCompany(u.companyId, { includeSamples: false });
        trust = s.score; // 可能为 null（样本不足），如实保留
      }
      const bid = {
        id, rfqId: r.id, companyId: u.companyId || '', createdBy: u.id,
        vendorName: str(b.vendorName, 80) || str(u.name, 80),
        items, currency: String(b.currency || 'CNY').toUpperCase(),
        transitDays: Number(b.transitDays) || 0,
        spaceGuaranteed: b.spaceGuaranteed === true,
        fxLocked: b.fxLocked === true,
        note: str(b.note, 500),
        xray, trustScore: trust,
        status: 'SUBMITTED', createdAt: now, updatedAt: now, deleted: false
      };
      data.rfqBids[id] = bid;
      r.status = r.status === 'OPEN' ? 'BIDDING' : r.status;
      r.updatedAt = now;
      persist();
      logOp(u, {
        action: 'BID', entity: 'RFQ', entityId: r.id,
        summary: '对 ' + r.rfqNo + ' 回标（' + items.length + ' 项，穿透风险 ' + xray.risks.length + ' 处）',
        detail: { grade: xray.grade, allInCap: xray.allIn.allInCap }
      });
      res.json({ bid });
    } catch (e) { fail(res, e); }
  });

  // 5. 评估：质量加权比价（复用 mcp.toolCompare，保证 MCP 与 REST 口径完全一致）
  app.post('/api/rfq/:id/evaluate', authUser, (req, res) => {
    try {
      const u = req.user;
      const r = data.rfqs[req.params.id];
      if (!r || r.deleted || !visibleRfqIds(u).has(r.id)) throw httpError(404, 'not_found');
      const bids = Object.values(data.rfqBids || {}).filter(b => b && !b.deleted && b.rfqId === r.id);
      if (!bids.length) throw httpError(400, 'no_bids');
      const options = bids.map(b => ({
        vendorName: b.vendorName, companyId: b.companyId,
        trustScore: b.trustScore === null || b.trustScore === undefined ? undefined : b.trustScore,
        transitDays: b.transitDays || null,
        spaceGuaranteed: b.spaceGuaranteed,
        quote: {
          items: b.items, origin: r.origin, destPort: r.destPort,
          containerType: r.containerType, containerMode: r.containerMode,
          tradeTerm: r.tradeTerm, currency: b.currency,
          validUntil: r.validUntil, fxLocked: b.fxLocked, spaceGuaranteed: b.spaceGuaranteed
        }
      }));
      const out = mcp.toolCompare({ options, weights: (req.body || {}).weights });
      // 把排序结果里的 index 映射回 bidId，便于前端直接定标
      const ranked = out.structured.ranked.map(row => Object.assign({}, row, { bidId: bids[row.index].id }));
      const recommended = Object.assign({}, out.structured.recommended, { bidId: bids[out.structured.recommended.index].id });
      logOp(u, {
        action: 'EVALUATE', entity: 'RFQ', entityId: r.id,
        summary: '评估 ' + r.rfqNo + '：推荐 ' + (recommended.vendorName || '—'),
        detail: { scores: ranked.map(x => ({ v: x.vendorName, s: x.score })) }
      });
      res.json({ evaluation: { rfqNo: r.rfqNo, weights: out.structured.weights, ranked, recommended, warnings: out.structured.warnings }, human: out.human });
    } catch (e) { fail(res, e); }
  });

  // 6. 定标（选中标的并记录理由，形成可追溯决策链）
  app.post('/api/rfq/:id/award', authUser, (req, res) => {
    try {
      const u = req.user;
      const r = data.rfqs[req.params.id];
      if (!r || r.deleted || !visibleRfqIds(u).has(r.id)) throw httpError(404, 'not_found');
      const bidId = String((req.body || {}).bidId || '');
      const bid = data.rfqBids[bidId];
      if (!bid || bid.deleted || bid.rfqId !== r.id) throw httpError(404, 'bid_not_found');
      // 定标即锁定：已定标后不允许改选/重复定标，保证「决策链可追溯」不被静默篡改。
      // 同一 bidId 重复提交视为幂等放行，避免前端重试被误判为冲突。
      if (r.status === 'CLOSED') {
        if (r.chosenBidId === bidId) return res.json({ ok: true, rfq: r });
        throw httpError(409, 'already_awarded');
      }
      const now = Date.now();
      r.status = 'CLOSED'; r.chosenBidId = bidId; r.closedAt = now; r.updatedAt = now;
      bid.status = 'AWARDED'; bid.updatedAt = now;
      Object.values(data.rfqBids || {}).forEach(x => {
        if (x && !x.deleted && x.rfqId === r.id && x.id !== bidId && x.status === 'SUBMITTED') { x.status = 'REJECTED'; x.updatedAt = now; }
      });
      persist();
      logOp(u, {
        action: 'AWARD', entity: 'RFQ', entityId: r.id,
        summary: '定标 ' + r.rfqNo + ' → ' + bid.vendorName,
        detail: { bidId, reason: str((req.body || {}).reason, 200), allInCap: bid.xray ? bid.xray.allIn.allInCap : null }
      });
      res.json({ ok: true, rfq: r });
    } catch (e) { fail(res, e); }
  });

  console.log('[routes] Agent 时代结构化询价协议已注册（RFQ 创建/列表/详情/回标/评估/定标，共 6 个端点）');
}

module.exports = register;
module.exports.REQUIRED_FIELDS = REQUIRED_FIELDS;
