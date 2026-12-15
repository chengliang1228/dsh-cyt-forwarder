'use strict';
/**
 * 订舱/舱位查询接入层。
 * - queryExternalCabins：调用外部订舱/运价 API（需在 .env 配置 BOOKING_API_URL / BOOKING_API_KEY）。
 *   未配置或解析为空时返回空数组，**绝不返回虚构数据**。
 * - queryPool：复用站内「舱位协同池」(peerload.bookingPool) 的真实挂牌作为兜底真实源，
 *   保证即使未接入外部 API，订舱查询拿到的也是真实存在的舱位（谁挂牌谁负责）。
 *
 * 可配置项（详见 .env.example）：
 *   BOOKING_API_URL        外部接口地址（与 KEY 同时非空才视为已配置）
 *   BOOKING_API_KEY        Bearer Token
 *   BOOKING_API_METHOD     POST（默认）| GET
 *   BOOKING_API_RESP_KEY   响应里承载数组的字段名；缺省自动尝试 data/list/result/根数组
 *   BOOKING_API_FIELD_MAP  JSON：canonical→[候选源字段]，覆盖默认别名，解决不同平台字段命名差异
 */
const peerload = require('./peerload');

const BOOKING_API_URL = process.env.BOOKING_API_URL || '';
const BOOKING_API_KEY = process.env.BOOKING_API_KEY || '';
const BOOKING_API_METHOD = (process.env.BOOKING_API_METHOD || 'POST').toUpperCase() === 'GET' ? 'GET' : 'POST';
const BOOKING_API_RESP_KEY = process.env.BOOKING_API_RESP_KEY || '';

// 默认字段别名（canonical → 候选源字段，按序取第一个非空值）
const DEFAULT_FIELD_MAP = {
  carrier: ['carrier', 'carr', 'shippingLine', 'line'],
  vessel: ['vessel', 'vesselName', 'ship', 'vesselNameEn'],
  voyage: ['voyage', 'voyageNo', 'voyageNumber', 'voyageNoEn'],
  etd: ['etd', 'etdDate', 'departure', 'sailDate', 'departureDate'],
  eta: ['eta', 'etaDate', 'arrival', 'arriveDate', 'arrivalDate'],
  containerType: ['containerType', 'ctSize', 'container'],
  quantity: ['quantity', 'spaceTeu', 'teu', 'qty'],
  price: ['pricePerTeu', 'price', 'rate', 'pricePerBox', 'oceanFreight'],
  currency: ['currency', 'cur']
};

let FIELD_MAP = DEFAULT_FIELD_MAP;
if (process.env.BOOKING_API_FIELD_MAP) {
  try {
    const custom = JSON.parse(process.env.BOOKING_API_FIELD_MAP);
    if (custom && typeof custom === 'object') {
      FIELD_MAP = Object.assign({}, DEFAULT_FIELD_MAP, custom);
    }
  } catch (e) {
    // 解析失败不影响启动，回退默认映射并告警
    console.warn('[booking-api] BOOKING_API_FIELD_MAP 解析失败，使用默认字段映射：', e.message);
  }
}

/** 从对象里按候选字段顺序取第一个非空值 */
function pick(obj, keys) {
  if (!obj || !Array.isArray(keys)) return undefined;
  for (const k of keys) {
    const v = obj[k];
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return undefined;
}

/** 从响应体里取出舱位数组：优先 BOOKING_API_RESP_KEY，否则自动探测常见包裹结构 */
function resolveArray(j) {
  if (Array.isArray(j)) return j;
  if (j && typeof j === 'object') {
    if (BOOKING_API_RESP_KEY && Array.isArray(j[BOOKING_API_RESP_KEY])) return j[BOOKING_API_RESP_KEY];
    if (Array.isArray(j.data)) return j.data;
    if (Array.isArray(j.list)) return j.list;
    if (Array.isArray(j.result)) return j.result;
  }
  return null;
}

/**
 * @param {{originPort?:string,destPort?:string,etaBefore?:string,containerType?:string,quantity?:number}} q
 * @returns {Promise<{configured:boolean, items:Array}>}
 */
async function queryExternalCabins(q) {
  if (!BOOKING_API_URL || !BOOKING_API_KEY) {
    return { configured: false, items: [] };
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const body = {
      pol: q.originPort || undefined,
      pod: q.destPort || undefined,
      etaBefore: q.etaBefore || undefined,
      containerType: q.containerType || undefined,
      quantity: q.quantity || undefined
    };
    let resp;
    if (BOOKING_API_METHOD === 'GET') {
      const qs = new URLSearchParams();
      Object.keys(body).forEach(k => { if (body[k] !== undefined) qs.set(k, String(body[k])); });
      const sep = BOOKING_API_URL.includes('?') ? '&' : '?';
      resp = await fetch(BOOKING_API_URL + sep + qs.toString(), {
        method: 'GET',
        headers: { 'Authorization': 'Bearer ' + BOOKING_API_KEY },
        signal: ctrl.signal
      });
    } else {
      resp = await fetch(BOOKING_API_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + BOOKING_API_KEY },
        body: JSON.stringify(body),
        signal: ctrl.signal
      });
    }
    if (!resp.ok) return { configured: true, items: [] };
    const j = await resp.json();
    const arr = resolveArray(j);
    if (!arr) return { configured: true, items: [] };
    const items = arr.map(normalizeExternal).filter(Boolean);
    return { configured: true, items };
  } catch (e) {
    return { configured: true, items: [] };
  } finally {
    clearTimeout(timer);
  }
}

/** 通用归一化：按 FIELD_MAP 取字段，未识别的留空，不臆造；缺价格视为无效行直接丢弃 */
function normalizeExternal(r) {
  if (!r || typeof r !== 'object') return null;
  const priceRaw = pick(r, FIELD_MAP.price);
  const pricePerTeu = Number(priceRaw);
  if (priceRaw == null || !isFinite(pricePerTeu) || pricePerTeu <= 0) return null;
  return {
    carrier: String(pick(r, FIELD_MAP.carrier) || ''),
    vessel: String(pick(r, FIELD_MAP.vessel) || ''),
    voyage: String(pick(r, FIELD_MAP.voyage) || ''),
    etd: String(pick(r, FIELD_MAP.etd) || ''),
    eta: String(pick(r, FIELD_MAP.eta) || ''),
    containerType: String(pick(r, FIELD_MAP.containerType) || ''),
    quantity: Number(pick(r, FIELD_MAP.quantity) || 0),
    pricePerTeu: Math.round(pricePerTeu * 100) / 100,
    currency: String(pick(r, FIELD_MAP.currency) || 'USD').toUpperCase(),
    source: 'external'
  };
}

/**
 * 协同池真实挂牌兜底。
 * @returns {{total:number, items:Array}}
 */
function queryPool(q) {
  const pool = peerload.bookingPool({
    origin: q.originPort, destPort: q.destPort,
    containerType: q.containerType, quantity: q.quantity,
    etaBefore: q.etaBefore
  });
  const items = [];
  for (const route of (pool.byRoute || [])) {
    for (const it of (route.items || [])) {
      const pricePerTeu = Number(it.price);
      if (!pricePerTeu || isNaN(pricePerTeu)) continue;
      items.push({
        carrier: String(it.carrier || ''),
        vessel: '',
        voyage: '',
        etd: String(it.etd || ''),
        eta: String(it.eta || ''),
        containerType: String(it.containerType || ''),
        quantity: Number(it.quantity || 0),
        pricePerTeu: Math.round(pricePerTeu * 100) / 100,
        currency: String(it.currency || 'CNY').toUpperCase(),
        source: 'pool',
        publisherCertified: !!it.publisherCertified,
        peerTrust: it.peerTrust || null,
        expiresAt: it.expiresAt || null
      });
    }
  }
  return { total: pool.total, items };
}

/** 暴露当前适配层配置状态（供管理端排查，不泄露密钥） */
function describeConfig() {
  return {
    configured: !!(BOOKING_API_URL && BOOKING_API_KEY),
    method: BOOKING_API_METHOD,
    respKey: BOOKING_API_RESP_KEY || '(auto: data/list/result/root)',
    fields: Object.keys(FIELD_MAP)
  };
}

module.exports = { queryExternalCabins, queryPool, normalizeExternal, describeConfig };
