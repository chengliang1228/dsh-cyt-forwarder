'use strict';
// Agent 时代 · 第二期：车队档期市场（Capacity Board）
//
// 为什么做这个（docs/research-industry-painpoints.md 第三章·车队）：
//   车队最痛的三件事，本质都是同一件：「旺季排不上队 + 结算慢」，而
//   「别用平台随机派，要有人情和互信——旺季你单子能插队」（【避红海】阶段 2 动作 1）。
//   反读即：车队要的是稳定单量，不是零散叫单；货代要的是旺季有车，不是临时求人。
//   今天这两端的匹配完全靠微信里的人情 —— 这是 C3 类能力（旺季插队权），agent 打不掉，
//   但也正因为没有结构，它无法被定价、无法被评价、无法被积累。
//
// 本模块把「人情」换成「排期表」：
//   车队发布的不是空泛的"我有车"，而是「某日 / 某区域 / 某箱型 / 几台车 / 什么价」的档期。
//   货代发布的不是"我要车"，而是同样结构化的需求，车队来抢。
//   每一次成交与履约都留下记录，慢慢沉淀出「哪家车队说到做到」——
//   这正是 Collison 说的「质量信号」，也是车队最想要的：好车队终于能凭履约拿到溢价。
//
// 与救急工单的分工：救急是「已经出事了，分钟级」；档期是「还没出事，天级」。
// 两者共用 suppliers 资源池，但时间尺度完全不同，不合并。
//
// 集合依赖：capacitySlots / capacityDemands（写）；truckingTasks / suppliers / projects（读/写联动）

const crypto = require('crypto');
const { data, newId } = require('./store');
// 日期口径统一走本地日（notify.dayOf/todayStr）：系统里所有日期字段都是本地日，
// 用 toISOString() 会拿到 UTC 日，GMT+8 早上 8 点前差一天，会让「今天及以后」的档期被误判为过期。
const { todayStr, dayOf } = require('./notify');

// 区域白名单（港口落地配的作业半径）：同样是防自由文本污染聚合
const AREAS = {
  YS:   '港口/芦潮港',
  PD:   '浦东',
  SJ:   '松江/青浦',
  JD:   '嘉定/宝山',
  FX:   '奉贤/金山',
  ZJ:   '浙江（嘉兴/湖州/杭州）',
  JS:   '江苏（苏州/昆山/无锡）'
};
const AREA_KEYS = Object.keys(AREAS);
const CONTAINER_TYPES = ['20GP', '40GP', '40HQ', '45HQ', '20RF', '40RF', 'OT', 'FR'];

const SLOT_STATUS = ['OPEN', 'PARTIAL', 'FULL', 'CANCELLED'];
const DEMAND_STATUS = ['OPEN', 'MATCHED', 'CLOSED', 'CANCELLED'];
const BID_STATUS = ['PENDING', 'ACCEPTED', 'REJECTED', 'WITHDRAWN'];
// 履约结果：这是整个模块最关键的字段——没有它，档期只是广告；有了它，档期才是信用
const FULFILLMENT = ['ONTIME', 'LATE', 'NOSHOW', 'CANCELLED_BY_PROVIDER', 'CANCELLED_BY_BUYER'];

function num(v, dflt) { const n = Number(v); return isFinite(n) ? n : (dflt === undefined ? 0 : dflt); }
function sha256(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }
function isDate(s) { return /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')); }
function pickEnum(v, list, dflt) { const s = String(v || '').toUpperCase(); return list.includes(s) ? s : dflt; }

function normalizeTypes(arr) {
  if (!Array.isArray(arr)) return [];
  return arr.map(x => String(x).toUpperCase()).filter(x => CONTAINER_TYPES.includes(x));
}

// ================= 档期（车队侧供给）=================
function publishSlot(b) {
  b = b || {};
  if (!isDate(b.date)) throw Object.assign(new Error('bad_date'), { code: 'bad_date', status: 400 });
  const slots = Math.max(1, Math.min(99, Math.floor(num(b.slots, 1))));
  const area = pickEnum(b.area, AREA_KEYS, '');
  if (!area) throw Object.assign(new Error('bad_area'), { code: 'bad_area', status: 400 });
  if (!b.providerId) throw Object.assign(new Error('provider_required'), { code: 'provider_required', status: 400 });

  const id = newId('slot');
  const rec = {
    id,
    providerId: b.providerId,
    providerName: String(b.providerName || (data.suppliers && data.suppliers[b.providerId] && data.suppliers[b.providerId].name) || b.providerId),
    date: b.date,
    slots, available: slots,
    containerTypes: normalizeTypes(b.containerTypes),
    area, areaName: AREAS[area],
    pricePerTrip: b.pricePerTrip == null ? null : Math.max(0, num(b.pricePerTrip)),
    currency: String(b.currency || 'CNY').toUpperCase(),
    note: String(b.note || '').slice(0, 200),
    status: 'OPEN',
    bookings: [],
    createdAt: Date.now(), updatedAt: Date.now(), deleted: false
  };
  if (!data.capacitySlots) data.capacitySlots = {};
  data.capacitySlots[id] = rec;
  return rec;
}

/** 查询可用档期。默认只返回今天及以后、且还有余量的。 */
function listSlots(q) {
  q = q || {};
  const today = todayStr();
  const rows = [];
  Object.values(data.capacitySlots || {}).forEach(s => {
    if (!s || s.deleted) return;
    if (q.status ? s.status !== q.status : ['CANCELLED'].includes(s.status)) return;
    if (q.date && s.date !== q.date) return;
    if (q.dateFrom && s.date < q.dateFrom) return;
    if (q.dateTo && s.date > q.dateTo) return;
    if (q.area && s.area !== String(q.area).toUpperCase()) return;
    if (q.providerId && s.providerId !== q.providerId) return;
    if (q.containerType && !(s.containerTypes || []).includes(String(q.containerType).toUpperCase())) return;
    if (!q.includePast && s.date < today) return;
    if (!q.includeFull && num(s.available) <= 0) return;
    rows.push({
      id: s.id, providerId: s.providerId, providerName: s.providerName,
      date: s.date, slots: s.slots, available: s.available,
      containerTypes: s.containerTypes, area: s.area, areaName: s.areaName,
      pricePerTrip: s.pricePerTrip, currency: s.currency, note: s.note, status: s.status
    });
  });
  rows.sort((a, b) => (a.date === b.date ? (num(a.pricePerTrip) - num(b.pricePerTrip)) : (a.date < b.date ? -1 : 1)));
  return { asOf: new Date().toISOString(), total: rows.length, slots: rows };
}

/**
 * 预订档期。成交即写 truckingTask —— 档期不是意向，是要派车的实单。
 * 这一步才让「排期表」闭环到执行，否则又是一个好看的空壳。
 */
function bookSlot(slotId, buyer, input) {
  const s = data.capacitySlots && data.capacitySlots[slotId];
  if (!s || s.deleted) throw Object.assign(new Error('not_found'), { code: 'not_found', status: 404 });
  if (s.status === 'CANCELLED') throw Object.assign(new Error('slot_cancelled'), { code: 'slot_cancelled', status: 409 });
  const count = Math.max(1, Math.min(20, Math.floor(num((input || {}).count, 1))));
  if (num(s.available) < count) throw Object.assign(new Error('not_enough_capacity'), { code: 'not_enough_capacity', status: 409, extra: { available: s.available } });
  const b = input || {};
  const now = Date.now();
  const bid = newId('book');
  let taskId = '';
  if (b.projectId) {
    const tid = newId('trk');
    const task = {
      id: tid,
      taskNo: 'TRK-' + now.toString(36).toUpperCase(),
      projectId: String(b.projectId),
      title: '档期派车 ' + s.date + ' ' + s.areaName + ' ×' + count,
      driver: '', truckNo: '',
      pickupFrom: String(b.pickupFrom || s.areaName),
      destination: String(b.destination || ''),
      pickupAt: null, loadedAt: null, completedAt: null,
      status: 'PENDING', photos: [],
      note: '来自档期市场预订（车队：' + s.providerName + '）',
      createdBy: buyer.userId || '', createdAt: now, updatedAt: now, deleted: false,
      capacityBookingId: bid, capacitySlotId: slotId
    };
    if (!data.truckingTasks) data.truckingTasks = {};
    data.truckingTasks[tid] = task;
    taskId = tid;
  }
  const booking = {
    id: bid, slotId,
    buyerCompanyId: buyer.companyId || '', buyerUserId: buyer.userId || '',
    count, projectId: b.projectId || '', truckingTaskId: taskId,
    status: 'BOOKED', fulfillment: null,
    bookedAt: now, completedAt: null
  };
  s.bookings = s.bookings || [];
  s.bookings.push(booking);
  s.available = num(s.available) - count;
  s.status = s.available <= 0 ? 'FULL' : (s.available < s.slots ? 'PARTIAL' : 'OPEN');
  s.updatedAt = now;
  return { slot: s, booking, truckingTaskId: taskId };
}

/** 履约回写：一件事做没做到，全靠这个字段 */
function fulfill(bookingId, result, by) {
  const r = String(result || '').toUpperCase();
  if (!FULFILLMENT.includes(r)) throw Object.assign(new Error('bad_fulfillment'), { code: 'bad_fulfillment', status: 400 });
  let found = null;
  Object.values(data.capacitySlots || {}).forEach(s => {
    if (!s || s.deleted) return;
    (s.bookings || []).forEach(bk => { if (bk.id === bookingId) found = { slot: s, booking: bk }; });
  });
  if (!found) throw Object.assign(new Error('not_found'), { code: 'not_found', status: 404 });
  found.booking.fulfillment = r;
  found.booking.completedAt = Date.now();
  found.booking.fulfilledBy = by || '';
  // 车队爽约/任何一方取消 → 把运力还回市场（否则市场表会越来越空，最后没人信）。
  // 2026-11-03 修正：买家取消（CANCELLED_BY_BUYER）原来走 else 被标成 DONE 且运力不归还
  // ——运力永久泄漏 + 车队被白扣履约分，与车队侧取消口径统一。
  if (['NOSHOW', 'CANCELLED_BY_PROVIDER', 'CANCELLED_BY_BUYER'].includes(r)) {
    found.slot.available = Math.min(found.slot.slots, num(found.slot.available) + num(found.booking.count));
    found.slot.status = found.slot.available <= 0 ? 'FULL' : (found.slot.available < found.slot.slots ? 'PARTIAL' : 'OPEN');
    found.booking.status = 'CANCELLED';
  } else {
    found.booking.status = 'DONE';
  }
  found.slot.updatedAt = Date.now();
  return found.booking;
}

// ================= 需求（货代侧反向发布）=================
function publishDemand(b) {
  b = b || {};
  if (!isDate(b.date)) throw Object.assign(new Error('bad_date'), { code: 'bad_date', status: 400 });
  const need = Math.max(1, Math.min(99, Math.floor(num(b.needSlots, 1))));
  const area = pickEnum(b.area, AREA_KEYS, '');
  if (!area) throw Object.assign(new Error('bad_area'), { code: 'bad_area', status: 400 });
  const id = newId('dem');
  const rec = {
    id,
    companyId: b.companyId || '',
    date: b.date, needSlots: need,
    containerTypes: normalizeTypes(b.containerTypes),
    area, areaName: AREAS[area],
    from: String(b.from || '').slice(0, 120),
    to: String(b.to || '').slice(0, 120),
    priceCap: b.priceCap == null ? null : Math.max(0, num(b.priceCap)),
    currency: String(b.currency || 'CNY').toUpperCase(),
    note: String(b.note || '').slice(0, 200),
    status: 'OPEN', bids: [], matchedSlotId: '',
    createdAt: Date.now(), updatedAt: Date.now(), deleted: false
  };
  if (!data.capacityDemands) data.capacityDemands = {};
  data.capacityDemands[id] = rec;
  return rec;
}

function listDemands(q) {
  q = q || {};
  const rows = [];
  Object.values(data.capacityDemands || {}).forEach(d => {
    if (!d || d.deleted) return;
    if (q.status ? d.status !== q.status : ['CLOSED', 'CANCELLED'].includes(d.status)) return;
    if (q.companyId && d.companyId !== q.companyId) return;
    if (q.date && d.date !== q.date) return;
    if (q.area && d.area !== String(q.area).toUpperCase()) return;
    rows.push(d);
  });
  rows.sort((a, b) => (a.date < b.date ? -1 : 1));
  return { total: rows.length, demands: rows };
}

/** 车队对需求投标 */
function bid(demandId, providerId, input) {
  const d = data.capacityDemands && data.capacityDemands[demandId];
  if (!d || d.deleted) throw Object.assign(new Error('not_found'), { code: 'not_found', status: 404 });
  if (d.status !== 'OPEN') throw Object.assign(new Error('not_open'), { code: 'not_open', status: 409 });
  const b = input || {};
  // 车队名优先沿用它已发布档期里用的名字：同一家车队在市场里不该出现两个名字，
  // 否则货代侧看到的是一堆无法归集的"陌生车队"。
  let pname = String(b.providerName || '').trim();
  if (!pname) {
    const own = Object.values(data.capacitySlots || {}).find(s => s && !s.deleted && s.providerId === providerId && s.providerName);
    pname = (own && own.providerName) ||
      (data.suppliers && data.suppliers[providerId] && data.suppliers[providerId].name) || providerId;
  }
  const bidRec = {
    id: newId('cbid'), demandId, providerId,
    providerName: pname,
    slots: Math.max(1, Math.min(99, Math.floor(num(b.slots, 1)))),
    pricePerTrip: b.pricePerTrip == null ? null : Math.max(0, num(b.pricePerTrip)),
    currency: String(b.currency || d.currency || 'CNY').toUpperCase(),
    status: 'PENDING', note: String(b.note || '').slice(0, 200),
    createdAt: Date.now()
  };
  d.bids = d.bids || [];
  d.bids.push(bidRec);
  d.updatedAt = Date.now();
  return bidRec;
}

/** 选定投标 → 状态转 MATCHED，并可同步占用车队档期 */
function acceptBid(demandId, bidId, slotId) {
  const d = data.capacityDemands && data.capacityDemands[demandId];
  if (!d || d.deleted) throw Object.assign(new Error('not_found'), { code: 'not_found', status: 404 });
  if (d.status !== 'OPEN') throw Object.assign(new Error('not_open'), { code: 'not_open', status: 409 });
  const b = (d.bids || []).find(x => x.id === bidId);
  if (!b) throw Object.assign(new Error('bid_not_found'), { code: 'bid_not_found', status: 404 });
  (d.bids || []).forEach(x => { if (x.status === 'PENDING' && x.id !== bidId) x.status = 'REJECTED'; });
  b.status = 'ACCEPTED';
  d.status = 'MATCHED';
  d.matchedBidId = bidId;
  d.matchedSlotId = slotId || '';
  d.updatedAt = Date.now();
  return { demand: d, bid: b };
}

function closeDemand(demandId, status) {
  const d = data.capacityDemands && data.capacityDemands[demandId];
  if (!d || d.deleted) throw Object.assign(new Error('not_found'), { code: 'not_found', status: 404 });
  const s = pickEnum(status, ['CLOSED', 'CANCELLED'], 'CLOSED');
  d.status = s; d.updatedAt = Date.now();
  return d;
}

// ================= 匹配与信用 =================
/** 给一个需求找可用档期：按 日期 + 区域 + 箱型 硬匹配，再按 履约分 与 价格 排序 */
function match(demandId) {
  const d = data.capacityDemands && data.capacityDemands[demandId];
  if (!d || d.deleted) throw Object.assign(new Error('not_found'), { code: 'not_found', status: 404 });
  const pool = listSlots({ date: d.date, area: d.area, includeFull: false }).slots;
  const scored = pool.map(s => {
    const typesOk = d.containerTypes.length === 0 ||
      d.containerTypes.some(t => (s.containerTypes || []).includes(t));
    const capOk = s.pricePerTrip == null || d.priceCap == null || s.pricePerTrip <= d.priceCap;
    const rel = reliabilityOf(s.providerId);
    return {
      slotId: s.id, providerId: s.providerId, providerName: s.providerName,
      available: s.available, pricePerTrip: s.pricePerTrip, currency: s.currency,
      typesMatch: typesOk, withinPriceCap: capOk,
      reliability: rel.status === 'ok' ? rel.score : null,
      reliabilityStatus: rel.status,
      sampleSize: rel.sampleSize || 0
    };
  }).filter(x => x.typesMatch);
  // 排序：有履约分的优先（可验证 > 不可验证），再按价格
  scored.sort((a, b) => {
    const ra = a.reliability == null ? -1 : a.reliability;
    const rb = b.reliability == null ? -1 : b.reliability;
    if (rb !== ra) return rb - ra;
    return num(a.pricePerTrip) - num(b.pricePerTrip);
  });
  return {
    demandId, date: d.date, area: d.areaName, needSlots: d.needSlots,
    total: scored.length,
    candidates: scored.slice(0, 20)
  };
}

/**
 * 某车队的档期履约分。口径刻意简单可解释：
 *   准时率 100 分制，样本不足给 insufficient_data。
 * 这是车队最想被看见的东西——好车队凭它拿溢价，而不是被随机派单压价。
 */
function reliabilityOf(providerId) {
  const bookings = [];
  Object.values(data.capacitySlots || {}).forEach(s => {
    if (!s || s.deleted || s.providerId !== providerId) return;
    (s.bookings || []).forEach(bk => { if (bk.fulfillment) bookings.push(bk); });
  });
  // 口径（2026-11-03 修正）：取消类结果（CANCELLED_BY_PROVIDER/BUYER）不是车队的履约表现，
  // 不计入分母——否则车队会因买家取消被白扣分。分母 = ONTIME + LATE + NOSHOW（爽约仍扣分）。
  const decided = bookings.filter(b => !String(b.fulfillment || '').startsWith('CANCELLED')).length;
  if (decided < 3) {
    return { providerId, status: 'insufficient_data', sampleSize: bookings.length, minSample: 3 };
  }
  const ontime = bookings.filter(b => b.fulfillment === 'ONTIME').length;
  const late = bookings.filter(b => b.fulfillment === 'LATE').length;
  const score = Math.round(100 * (ontime + 0.5 * late) / decided);
  return {
    providerId, status: 'ok', score,
    sampleSize: bookings.length,
    ontime, late,
    noshow: bookings.filter(b => b.fulfillment === 'NOSHOW').length,
    cancelled: bookings.length - decided,
    onTimeRate: Math.round(100 * ontime / decided),
    evidenceHash: sha256(bookings.map(b => b.id + b.fulfillment).join('|'))
  };
}

/** 某日全市场可用运力总览（给货代：明天还有没有车、什么价） */
function capacityBoard(date, area) {
  const res = listSlots({ date, area, includeFull: false });
  const byArea = {};
  let priceMin = null, priceMax = null;
  res.slots.forEach(s => {
    byArea[s.area] = byArea[s.area] || { area: s.area, areaName: s.areaName, slots: 0, providers: new Set() };
    byArea[s.area].slots += num(s.available);
    byArea[s.area].providers.add(s.providerId);
    if (s.pricePerTrip != null) {
      priceMin = priceMin == null ? s.pricePerTrip : Math.min(priceMin, s.pricePerTrip);
      priceMax = priceMax == null ? s.pricePerTrip : Math.max(priceMax, s.pricePerTrip);
    }
  });
  const areas = Object.values(byArea).map(x => ({ area: x.area, areaName: x.areaName, availableSlots: x.slots, providers: x.providers.size }));
  return {
    date: date || '',
    status: res.total === 0 ? 'insufficient_data' : 'ok',
    totalSlots: res.slots.reduce((s, x) => s + num(x.available), 0),
    providers: new Set(res.slots.map(s => s.providerId)).size,
    priceMin, priceMax, currency: 'CNY',
    areas,
    asOf: new Date().toISOString()
  };
}

module.exports = {
  AREAS, AREA_KEYS, CONTAINER_TYPES, SLOT_STATUS, DEMAND_STATUS, BID_STATUS, FULFILLMENT,
  publishSlot, listSlots, bookSlot, fulfill,
  publishDemand, listDemands, bid, acceptBid, closeDemand,
  match, reliabilityOf, capacityBoard
};
