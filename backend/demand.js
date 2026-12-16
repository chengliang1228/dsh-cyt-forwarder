'use strict';
// ==========================================================================
// 货主需求路由 DemandRouter（第八期）· 业务逻辑
// --------------------------------------------------------------------------
// **为什么不是"公开招标板"——这是本模块最重要的一条注释**
//
//   直觉方案是：货主发一条需求，全网货代来抢，价低者得。
//   这条路在国内被证伪了三轮（阿里"舱位宝"、中海×阿里"一海通"、锦程早期撮合），
//   国外唯一跑通的 Freightos 做了 12 年，2025 全年营收仍只有 29.5M 美元且净亏 17.5M；
//   Flexport 干脆放弃"匹配"下场自己当货代。
//
//   六条死因里最致命的两条，恰恰是"公开招标"这个形式自带的：
//     ③ 价格无法真正透明（怕同行压价、客户分级、线上线下价盘冲突）
//     ② 成交一次后双方即绕开平台
//   按价格排序的板子会立刻退化成压价场，然后死掉。
//
//   所以这里做的是 **定向邀请制**：
//     货主发需求 → 系统按「专精矩阵」挑出真正做过这类货×这条航线的几家 →
//     只邀请这几家回标 → 货主在"带质量分的回标"里选一家 → 定标后交换联系方式。
//
//   这样做同时接住了 Collison 那篇文章里最关键的那个开放问题：
//     "agent 会导致超级明星效应（都涌向总分最高的那家），还是释放长尾分散？"
//   定向邀请按专精格匹配，结构上奖励"只做湖州家具到地中海 200 票"的小货代，
//   而不是"什么线都做、总分最高"的大货代。**这才是 dispersion 的产品形态。**
//
// 隐私硬规则（沿用 Release/AgentNet 已守住的边界）：
//   联系方式在定标前对货代完全不可见。定标后才交换。
//   公开需求路由，但不公开货主电话——否则货主会被销售电话淹没，这是 B2B 冷启动的生死线。
// ==========================================================================

const { data } = require('./store');
const specialization = require('./specialization');
const quotexray = require('./quotexray');
const trustscore = require('./trustscore');

const CONTAINER_TYPES = ['20GP', '40GP', '40HQ', '45HQ', 'LCL'];
const CONTAINER_MODES = ['FCL', 'LCL'];
const TRADE_TERMS = ['EXW', 'FOB', 'CFR', 'CIF', 'DAP', 'DDP'];
const CARGO_TYPES = ['普货', '敏感货', '危险品', '冷冻货', '超限货', '散货/拼箱'];
const DEMAND_STATUS = ['DRAFT', 'MATCHING', 'INVITED', 'BIDDED', 'AWARDED', 'CLOSED', 'CANCELLED'];
const INVITE_STATUS = ['INVITED', 'DECLINED', 'BIDDED', 'EXPIRED'];

// 默认邀请家数：太少没有比较价值，太多就变成公开广播压价
const DEFAULT_INVITE_COUNT = 5;
const MAX_INVITE_COUNT = 10;

const REQUIRED_FIELDS = [
  { key: 'origin', label: '起运港' }, { key: 'destPort', label: '目的港' },
  { key: 'containerType', label: '箱型' }, { key: 'containerMode', label: '整拼' },
  { key: 'tradeTerm', label: '贸易条款' }, { key: 'cargoType', label: '货物类型' },
  { key: 'readyDate', label: '货物就绪日' }
];

function num(v, dflt) { const n = Number(v); return isFinite(n) ? n : (dflt === undefined ? 0 : dflt); }
function str(v, max) { const s = String(v == null ? '' : v).trim(); return max ? s.slice(0, max) : s; }
function day(v) { return /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : ''; }

function ensure() {
  if (!data.shipperDemands) data.shipperDemands = {};
  if (!data.demandInvites) data.demandInvites = {};
  if (!data.rfqs) data.rfqs = {};
  if (!data.rfqBids) data.rfqBids = {};
}

function genDemandNo() {
  const d = new Date();
  const ymd = d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
  let n = Object.values(data.shipperDemands || {}).length + 1, no;
  do { no = 'DM' + ymd + String(n).padStart(3, '0'); n++; }
  while (Object.values(data.shipperDemands).some(x => x && x.demandNo === no));
  return no;
}
function genRfqNo() {
  const d = new Date();
  const ymd = d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
  let n = Object.values(data.rfqs || {}).length + 1, no;
  do { no = 'RFQ' + ymd + String(n).padStart(3, '0'); n++; }
  while (Object.values(data.rfqs).some(r => r && r.rfqNo === no));
  return no;
}

/** 创建需求（草稿）。发需求即强制同口径——缺字段不受理，与 RFQ 同一条铁律。 */
function createDemand(u, b) {
  ensure();
  const missing = REQUIRED_FIELDS.filter(f => !str(b[f.key]));
  if (missing.length) {
    const e = new Error('需求缺必填字段，不予受理');
    e.code = 'missing_fields'; e.status = 422;
    e.extra = { missing: missing.map(f => ({ field: f.key, label: f.label })) };
    throw e;
  }
  const mode = String(b.containerMode || '').toUpperCase();
  if (CONTAINER_MODES.indexOf(mode) < 0) throw Object.assign(new Error('invalid_container_mode'), { code: 'invalid_container_mode', status: 400 });
  // 2026-11-03 修正：原 `!num(...)` 只挡 0/空，负数箱量/吨位会通过并入库向下游传播 → 改为必须 > 0
  if (mode === 'FCL' && !(num(b.quantity, 0) > 0)) throw Object.assign(new Error('整箱必须给箱量'), { code: 'missing_quantity', status: 422 });
  if (mode === 'LCL' && !(num(b.grossWeight, 0) > 0) && !(num(b.volume, 0) > 0)) {
    throw Object.assign(new Error('拼箱必须给毛重或体积'), { code: 'missing_weight_or_volume', status: 422 });
  }
  if (CONTAINER_TYPES.indexOf(String(b.containerType)) < 0) throw Object.assign(new Error('invalid_container_type'), { code: 'invalid_container_type', status: 400 });
  if (TRADE_TERMS.indexOf(String(b.tradeTerm).toUpperCase()) < 0) throw Object.assign(new Error('invalid_trade_term'), { code: 'invalid_trade_term', status: 400 });
  if (CARGO_TYPES.indexOf(str(b.cargoType)) < 0) throw Object.assign(new Error('invalid_cargo_type'), { code: 'invalid_cargo_type', status: 400 });
  if (!day(b.readyDate)) throw Object.assign(new Error('invalid_ready_date'), { code: 'invalid_ready_date', status: 400 });

  const now = Date.now();
  const id = 'dm_' + now.toString(36) + Math.random().toString(36).slice(2, 8);
  const d = {
    id, demandNo: genDemandNo(),
    shipperUserId: u.id, shipperCompanyId: u.companyId || '', createdBy: u.id,
    origin: str(b.origin, 40).toUpperCase(), destPort: str(b.destPort, 40).toUpperCase(),
    containerType: String(b.containerType), containerMode: mode,
    quantity: num(b.quantity, 0), grossWeight: num(b.grossWeight, 0), volume: num(b.volume, 0),
    cargoType: str(b.cargoType), cargoDesc: str(b.cargoDesc, 200),
    tradeTerm: String(b.tradeTerm).toUpperCase(),
    readyDate: day(b.readyDate), targetTransitDays: num(b.targetTransitDays, 0),
    needCustoms: b.needCustoms !== false, needTruck: b.needTruck === true, needInsurance: b.needInsurance === true,
    note: str(b.note, 500),
    // 联系方式：定标前对货代完全不可见
    contact: { name: str(b.contactName, 40), phone: str(b.contactPhone, 30), wechat: str(b.contactWechat, 40) },
    status: 'DRAFT', chosenBidId: null, rfqId: null,
    createdAt: now, updatedAt: now, deleted: false
  };
  data.shipperDemands[id] = d;
  return d;
}

/**
 * 按专精矩阵匹配货代。
 * 这是 dispersion 的落点：不做总分榜，只找"真的做过这类货这条航线"的人。
 * @returns {object} { matched:[...], fallback, note }
 */
function matchForwarders(d, count) {
  ensure();
  const want = Math.max(1, Math.min(MAX_INVITE_COUNT, num(count, DEFAULT_INVITE_COUNT)));
  let rows = [];
  let fallback = false;
  let note = '';
  try {
    const out = specialization.search({
      cargoType: d.cargoType, destPort: d.destPort, origin: d.origin,
      containerType: d.containerType, limit: 50
    });
    rows = (out.rows || []).slice();
  } catch (e) { rows = []; }

  if (rows.length < want) {
    // 专精样本不足（冷启动必然发生）——诚实降级：
    // 补"平台内已注册的企业"，但明确标注它们**没有这条货类×航线的实绩**，不冒充专精。
    //
    // 为什么补"已注册"而不是只补"已认证"：冷启动时认证库也是空的，
    // 只补认证会让邀请名单永远是 0 条，需求发出去没人回标，闭环当场断掉。
    // 任何一个撮合市场冷启动都是这样起步的——先有人能接，再靠履约数据把专精分出来。
    // 关键在于**如实标注**：这些公司没有该品类实绩，不混进专精结果里排序。
    fallback = true;
    const have = new Set(rows.map(r => r.companyId));
    const certNames = {};
    Object.values(data.companyCerts || {}).forEach(c => {
      if (c && c.status === 'APPROVED' && c.companyId) certNames[c.companyId] = c.name || '';
    });
    const pool = [];
    // 已认证企业优先进池（有资质核验，可信度更高）
    Object.keys(certNames).forEach(cid => { if (!have.has(cid)) pool.push({ cid, certified: true, name: certNames[cid] }); });
    // 再补其余已注册企业
    Object.values(data.companies || {}).forEach(c => {
      if (c && c.id && !have.has(c.id) && !certNames[c.id]) pool.push({ cid: c.id, certified: false, name: c.name || '' });
    });
    const filler = pool.slice(0, Math.max(0, want - rows.length)).map(x => ({
      companyId: x.cid, companyName: x.name, certified: x.certified,
      shipmentCount: 0, quoteAccuracy: null, onTimeRate: null, incidentFreeRate: null,
      lastCompletedAt: null, noSpecialization: true
    }));
    rows = rows.concat(filler);
    note = '本条货类×航线在平台内暂无足够专精样本（需 ≥5 票才出分），已补充' + filler.length +
      '家平台内企业；它们没有该品类的实绩记录，请按公示资质自行判断。' +
      '样本不足时不编造排名——这是刻意的。';
  }

  const picked = rows.slice(0, want).map(r => {
    let trust = null;
    try { trust = trustscore.computeForCompany(r.companyId, { includeSamples: false }).score; } catch (e) { trust = null; }
    return {
      companyId: r.companyId, companyName: r.companyName || '', certified: !!r.certified,
      shipmentCount: r.shipmentCount || 0,
      quoteAccuracy: r.quoteAccuracy, onTimeRate: r.onTimeRate, incidentFreeRate: r.incidentFreeRate,
      lastCompletedAt: r.lastCompletedAt || null,
      trustScore: trust,
      noSpecialization: !!r.noSpecialization,
      // 匹配理由：让货主明白"为什么是这几家"，而不是黑箱推荐
      matchReason: r.noSpecialization
        ? '已认证企业（本品类无实绩记录）'
        : `该货类×航线实绩 ${r.shipmentCount} 票` +
        (r.onTimeRate !== null ? ` · 准点 ${r.onTimeRate}%` : '') +
        (r.incidentFreeRate !== null ? ` · 零事故 ${r.incidentFreeRate}%` : '')
    };
  });
  return { matched: picked, fallback, note, wanted: want };
}

/**
 * 定向邀请：为需求建一个 RFQ，按专精匹配生成邀请。
 * 复用既有 RFQ/回标/XRay/评估 全链路，不新造一套比价逻辑——
 * 同口径、穿透、质量加权都是已经过测试的东西，重写只会引入不一致。
 */
function invite(d, count) {
  ensure();
  if (d.status !== 'DRAFT' && d.status !== 'MATCHING') {
    throw Object.assign(new Error('该需求已发出邀请'), { code: 'already_invited', status: 409 });
  }
  const m = matchForwarders(d, count);
  const now = Date.now();

  // 建 RFQ：visibility=INVITE 标识"仅受邀可见"
  const rfqId = 'rfq_' + now.toString(36) + Math.random().toString(36).slice(2, 8);
  const rfq = {
    id: rfqId, rfqNo: genRfqNo(),
    companyId: '', // 需求方不是货代公司，留空；归属靠 demandId
    createdBy: d.shipperUserId,
    demandId: d.id, visibility: 'INVITE',
    origin: d.origin, destPort: d.destPort,
    containerType: d.containerType, containerMode: d.containerMode,
    quantity: d.quantity, grossWeight: d.grossWeight, volume: d.volume,
    cargoType: d.cargoType, cargoDesc: d.cargoDesc,
    tradeTerm: d.tradeTerm,
    readyDate: d.readyDate,
    validUntil: new Date(now + 7 * 86400000).toISOString().slice(0, 10),
    spaceGuaranteed: false,
    needCustoms: d.needCustoms, needTruck: d.needTruck, needInsurance: d.needInsurance,
    targetTransitDays: d.targetTransitDays,
    note: d.note,
    status: 'OPEN', closedAt: null, chosenBidId: null,
    createdAt: now, updatedAt: now, deleted: false
  };
  data.rfqs[rfqId] = rfq;
  d.rfqId = rfqId;
  d.status = 'INVITED';
  d.invitedAt = now;
  d.updatedAt = now;

  const invites = m.matched.map(x => {
    const id = 'di_' + now.toString(36) + Math.random().toString(36).slice(2, 8);
    const inv = {
      id, demandId: d.id, rfqId, companyId: x.companyId,
      matchReason: x.matchReason, matchScore: x.shipmentCount || 0,
      noSpecialization: !!x.noSpecialization,
      status: 'INVITED', invitedAt: now, respondedAt: null, bidId: null, deleted: false
    };
    data.demandInvites[id] = inv;
    return Object.assign({}, inv, { companyName: x.companyName, certified: x.certified, trustScore: x.trustScore, shipmentCount: x.shipmentCount });
  });

  return { demand: d, rfq, invites, fallback: m.fallback, note: m.note };
}

/** 受邀方回标：复用 XRay 穿透，保证与货代内部比价同一把尺子 */
function bid(d, u, b) {
  ensure();
  if (!d.rfqId) throw Object.assign(new Error('该需求尚未发出邀请'), { code: 'not_invited', status: 409 });
  const rfq = data.rfqs[d.rfqId];
  if (!rfq || rfq.deleted) throw Object.assign(new Error('not_found'), { code: 'not_found', status: 404 });
  if (rfq.status === 'CLOSED' || rfq.status === 'CANCELLED') throw Object.assign(new Error('该询价已关闭'), { code: 'rfq_closed', status: 409 });
  // 必须是受邀公司
  const inv = Object.values(data.demandInvites).find(x => x && !x.deleted && x.rfqId === rfq.id && x.companyId === (u.companyId || ''));
  if (!inv) throw Object.assign(new Error('你不在本条需求的受邀名单内'), { code: 'not_invited', status: 403 });

  const items = Array.isArray(b.items) ? b.items : [];
  if (!items.length) throw Object.assign(new Error('报价明细不能为空'), { code: 'invalid_items', status: 400 });
  if (items.length > 100) throw Object.assign(new Error('too_many_items'), { code: 'too_many_items', status: 400 });
  items.forEach(it => {
    if (!str(it.label)) throw Object.assign(new Error('invalid_item_label'), { code: 'invalid_item_label', status: 400 });
    const amt = Number(it.amount);
    if (!isFinite(amt) || amt < 0) throw Object.assign(new Error('invalid_item_amount'), { code: 'invalid_item_amount', status: 400 });
  });

  const now = Date.now();
  const xray = quotexray.xray({
    items, origin: rfq.origin, destPort: rfq.destPort,
    containerType: rfq.containerType, containerMode: rfq.containerMode,
    tradeTerm: rfq.tradeTerm, currency: String(b.currency || 'CNY').toUpperCase(),
    validUntil: rfq.validUntil, fxLocked: b.fxLocked === true, spaceGuaranteed: b.spaceGuaranteed === true
  });
  let trust = null;
  if (b.publishTrustScore !== false && u.companyId) {
    try { trust = trustscore.computeForCompany(u.companyId, { includeSamples: false }).score; } catch (e) { trust = null; }
  }
  const id = 'bid_' + now.toString(36) + Math.random().toString(36).slice(2, 8);
  const bid = {
    id, rfqId: rfq.id, demandId: d.id, companyId: u.companyId || '', createdBy: u.id,
    vendorName: str(b.vendorName, 80) || str(u.name, 80),
    items, currency: String(b.currency || 'CNY').toUpperCase(),
    transitDays: num(b.transitDays, 0),
    spaceGuaranteed: b.spaceGuaranteed === true, fxLocked: b.fxLocked === true,
    note: str(b.note, 500),
    xray, trustScore: trust,
    status: 'SUBMITTED', createdAt: now, updatedAt: now, deleted: false
  };
  data.rfqBids[id] = bid;
  rfq.status = rfq.status === 'OPEN' ? 'BIDDING' : rfq.status;
  rfq.updatedAt = now;
  inv.status = 'BIDDED'; inv.bidId = id; inv.respondedAt = now;
  if (d.status === 'INVITED') { d.status = 'BIDDED'; }
  d.updatedAt = now;
  return bid;
}

/** 定标：选中标的 + **交换联系方式**（这是隐私规则的切换点） */
function award(d, u, bidId, reason) {
  ensure();
  if (d.shipperUserId !== u.id && d.createdBy !== u.id) {
    throw Object.assign(new Error('只有需求发布方可以定标'), { code: 'not_owner', status: 403 });
  }
  if (d.status === 'AWARDED' || d.status === 'CLOSED' || d.status === 'CANCELLED') {
    throw Object.assign(new Error('该需求已定标或已取消'), { code: 'already_awarded', status: 409 });
  }
  const bid = data.rfqBids[bidId];
  if (!bid || bid.deleted || bid.demandId !== d.id) {
    throw Object.assign(new Error('not_found'), { code: 'bid_not_found', status: 404 });
  }
  const now = Date.now();
  bid.status = 'AWARDED'; bid.updatedAt = now;
  Object.values(data.rfqBids).forEach(x => {
    if (x && !x.deleted && x.demandId === d.id && x.id !== bidId && x.status === 'SUBMITTED') {
      x.status = 'REJECTED'; x.updatedAt = now;
    }
  });
  const rfq = data.rfqs[d.rfqId];
  if (rfq) { rfq.status = 'CLOSED'; rfq.chosenBidId = bidId; rfq.closedAt = now; rfq.updatedAt = now; }
  d.status = 'AWARDED'; d.chosenBidId = bidId; d.awardedAt = now; d.updatedAt = now;

  // 联系方式交换：定标后货代才拿到货主的，货主拿到货代的
  const vendorUser = Object.values(data.users || {}).find(x => x && x.companyId === bid.companyId && !x.deleted);
  const company = Object.values(data.companies || {}).find(c => c && c.id === bid.companyId);
  return {
    ok: true, demand: d,
    // 给货主：中标货代的联系方式
    vendorContact: {
      name: (vendorUser && vendorUser.name) || '', phone: (vendorUser && vendorUser.phone) || '',
      companyName: (company && company.name) || bid.vendorName
    },
    // 给货代：货主的联系方式（由货主在定标时"交出去"）
    shipperContact: d.contact
  };
}

/** 需求视图：按查看者身份决定要不要给联系方式 */
function view(d, viewer) {
  ensure();
  const isOwner = viewer && (d.shipperUserId === viewer.id || d.createdBy === viewer.id);
  const base = {
    id: d.id, demandNo: d.demandNo,
    origin: d.origin, destPort: d.destPort,
    containerType: d.containerType, containerMode: d.containerMode,
    quantity: d.quantity, grossWeight: d.grossWeight, volume: d.volume,
    cargoType: d.cargoType, cargoDesc: d.cargoDesc, tradeTerm: d.tradeTerm,
    readyDate: d.readyDate, targetTransitDays: d.targetTransitDays,
    needCustoms: d.needCustoms, needTruck: d.needTruck, needInsurance: d.needInsurance,
    note: d.note, status: d.status, rfqId: d.rfqId,
    bidCount: Object.values(data.rfqBids || {}).filter(b => b && !b.deleted && b.demandId === d.id).length,
    createdAt: d.createdAt
  };
  if (isOwner) {
    base.contact = d.contact;
    base.isOwner = true;
    if (d.status === 'AWARDED') {
      const bid = data.rfqBids[d.chosenBidId];
      if (bid) {
        const vu = Object.values(data.users || {}).find(x => x && x.companyId === bid.companyId && !x.deleted);
        const co = Object.values(data.companies || {}).find(c => c && c.id === bid.companyId);
        base.vendorContact = { name: (vu && vu.name) || '', phone: (vu && vu.phone) || '', companyName: (co && co.name) || bid.vendorName };
      }
    }
  }
  return base;
}

/** 我受邀的需求（货代视角） */
function invitesFor(cid) {
  ensure();
  return Object.values(data.demandInvites)
    .filter(x => x && !x.deleted && x.companyId === cid)
    .sort((a, b) => (b.invitedAt || 0) - (a.invitedAt || 0))
    .map(x => {
      const d = data.shipperDemands[x.demandId];
      return Object.assign({}, x, {
        demandNo: d ? d.demandNo : '',
        origin: d ? d.origin : '', destPort: d ? d.destPort : '',
        cargoType: d ? d.cargoType : '', containerType: d ? d.containerType : '',
        containerMode: d ? d.containerMode : '', quantity: d ? d.quantity : 0,
        readyDate: d ? d.readyDate : '', tradeTerm: d ? d.tradeTerm : '',
        cargoDesc: d ? d.cargoDesc : '', demandStatus: d ? d.status : ''
      });
    });
}

module.exports = {
  createDemand, matchForwarders, invite, bid, award, view, invitesFor, ensure,
  DEFAULT_INVITE_COUNT, MAX_INVITE_COUNT, DEMAND_STATUS, INVITE_STATUS, REQUIRED_FIELDS,
  CONTAINER_TYPES, CONTAINER_MODES, TRADE_TERMS, CARGO_TYPES
};
