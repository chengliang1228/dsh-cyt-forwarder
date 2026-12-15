'use strict';
// quote-gen.js —— 报价生成核心（2026-12-15 从 server.js endpoint 抽出）。
// 背景：POST /api/projects/:pid/quotes/generate 是 async（await getProviderRates），
//       ai-ops 同步的 autoAdvance 无法直接复用；抽成模块后 server endpoint 与
//       ai-ops 自动报价共用同一套口径，避免两套算法漂移。
//
// 行为契约（与抽取前 endpoint 逐字一致）：
//   · 有关联询价且询价已有 quoteItems → 同步到订单，返回 { provider:'inquiry', skipped:true }
//   · 有关联询价但无 quoteItems       → 按与询价侧相同口径算一遍回写询价再同步
//   · 无关联询价                      → 按运单字段算，autoGen 标记；**会软删该单既有费用行再重建**
//     —— 因此 opts.onlyEmpty=true 时，无询价分支若该单已有非删费用行直接跳过不覆盖
//        （ai-ops 自动档专用护栏：绝不抹掉人已编辑过的报价）
const { data, persist, newId } = require('./store');
const price = require('./price');
const inquiryRoutes = require('./routes-inquiry');

// 广播：server.js 装配后暴露 global.__broadcast（与 ai-ops 同模式）；未装配时静默跳过。
function broadcast(pid, payload) {
  try { global.__broadcast && global.__broadcast(pid, payload); } catch (e) { /* ignore */ }
}

/**
 * 为订单生成报价。
 * @param {string} pid
 * @param {object} [opts]
 * @param {boolean} [opts.onlyEmpty] 仅当零非删费用行时才在无询价分支生成（ai-ops 自动档护栏；人工端点不传）
 * @param {string} [opts.by]        审计来源标记（inquiry/auto 等），当前仅用于返回值透传
 * @returns {{saved:boolean, skipped?:boolean, reason?:string, items?:Array, provider?:string, inquiry?:object|null}}
 *   saved=false 且 skipped=true 时不写任何数据（含不 persist）。
 */
async function generateQuoteForProject(pid, opts) {
  const o = opts || {};
  const s = data.shipments[pid];
  if (!s) throw Object.assign(new Error('no shipment'), { code: 'no_shipment', status: 400 });

  const now = Date.now();
  const linkedInq = Object.values(data.inquiries || {})
    .filter(q => !q.deleted && q.projectId === pid)
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];

  if (linkedInq) {
    if (!Array.isArray(linkedInq.quoteItems) || !linkedInq.quoteItems.length) {
      const flags = price.resolveQuoteFlags({
        tradeTerm: s.tradeTerm || linkedInq.tradeTerm,
        originCity: linkedInq.originCity || s.originCity,
        cargoValue: s.cargoValue != null ? s.cargoValue : linkedInq.cargoValue,
        needTruck: s.needTruck, needCustoms: s.needCustoms, needInsurance: s.needInsurance
      });
      const qs = {
        containerType: s.containerType || linkedInq.containerType || '',
        containerMode: String(s.containerMode || '').toUpperCase() === 'LCL' ? 'LCL' : 'FCL',
        quantity: Number(s.quantity || linkedInq.quantity) || 1,
        containerMix: Array.isArray(s.containerMix) ? s.containerMix : (Array.isArray(linkedInq.containerMix) ? linkedInq.containerMix : undefined),
        volume: s.volume != null ? Number(s.volume) : (linkedInq.volume != null ? Number(linkedInq.volume) : undefined),
        cargoValue: s.cargoValue != null ? Number(s.cargoValue) : undefined,
        destPort: s.destPort || linkedInq.destPort || '',
        insuranceType: s.insuranceType != null ? s.insuranceType : linkedInq.insuranceType,
        needTruck: flags.needTruck, needCustoms: flags.needCustoms, needInsurance: flags.needInsurance
      };
      const provider = await price.getProviderRates(qs);
      const items = price.computeQuote(qs, provider, {
        surchargeKeys: price.surchargeKeysFor(qs.destPort),
        includeDestination: ['CIF', 'DDP'].indexOf(String(s.tradeTerm || linkedInq.tradeTerm || '').toUpperCase()) >= 0
      });
      linkedInq.quoteItems = items.map(it => ({
        id: newId('qi'), label: it.label || '',
        qty: Number(it.qty) > 0 ? Number(it.qty) : 1,
        unit: it.unit || '票',
        price: Math.round((Number(it.price != null ? it.price : it.amount) || 0) * 100) / 100,
        currency: 'CNY', note: it.note || ''
      }));
      if (linkedInq.status === 'OPEN') linkedInq.status = 'QUOTED';
      linkedInq.updatedAt = now;
    }
    inquiryRoutes.syncInquiryQuoteToOrder(linkedInq, { force: true });
    persist();
    broadcast(pid, { type: 'changed', projectId: pid, entity: 'quotes', id: pid, at: now });
    broadcast(pid, { type: 'changed', projectId: pid, entity: 'inquiry', id: linkedInq.id, at: now });
    const rows = Object.values(data.quotes).filter(q => !q.deleted && q.projectId === pid);
    return {
      saved: true, provider: 'inquiry', items: rows,
      inquiry: { id: linkedInq.id, inquiryNo: linkedInq.inquiryNo, quoteItems: linkedInq.quoteItems },
      skipped: true, reason: 'inquiry_quote_exists'
    };
  }

  // 无关联询价分支：人工端点保持原行为（软删重建）；ai-ops 自动档传 onlyEmpty 防抹人改过的报价。
  if (o.onlyEmpty) {
    const has = Object.values(data.quotes || {}).some(q => !q.deleted && q.projectId === pid);
    if (has) return { saved: false, skipped: true, reason: 'quotes_exist' };
  }

  const flags = price.resolveQuoteFlags({
    tradeTerm: s.tradeTerm, originCity: s.originCity, cargoValue: s.cargoValue,
    needTruck: s.needTruck, needCustoms: s.needCustoms, needInsurance: s.needInsurance
  });
  const qs = {
    containerType: s.containerType || '',
    containerMode: String(s.containerMode || '').toUpperCase() === 'LCL' ? 'LCL' : 'FCL',
    quantity: Number(s.quantity) || 1,
    containerMix: Array.isArray(s.containerMix) ? s.containerMix : undefined,
    volume: s.volume != null ? Number(s.volume) : undefined,
    cargoValue: s.cargoValue != null ? Number(s.cargoValue) : undefined,
    destPort: s.destPort || '',
    insuranceType: s.insuranceType,
    needTruck: flags.needTruck, needCustoms: flags.needCustoms, needInsurance: flags.needInsurance
  };
  const provider = await price.getProviderRates(qs);
  const items = price.computeQuote(qs, provider, {
    surchargeKeys: price.surchargeKeysFor(qs.destPort),
    includeDestination: ['CIF', 'DDP'].indexOf(String(s.tradeTerm || '').toUpperCase()) >= 0
  });
  Object.values(data.quotes).forEach(q => { if (q.projectId === pid) { q.deleted = true; q.updatedAt = Date.now(); } });
  const ct = qs.containerType;
  const saved = items.map(it => {
    const id = newId('qte');
    const q = {
      id, projectId: pid, key: it.key, label: it.label, amount: it.amount, basisUrl: it.basisUrl,
      editable: it.editable, source: it.source, note: it.note, updatedAt: now, deleted: false,
      autoGen: true,
      containerType: ct, unitPrice: it.amount, ratioPct: 100, minAmount: '', maxAmount: '', currency: 'CNY',
      serviceKind: ct ? 'FCL' : 'LCL', billingAmount: Math.round((Number(it.amount) || 0) * 100) / 100
    };
    data.quotes[id] = q;
    return q;
  });
  persist();
  broadcast(pid, { type: 'changed', projectId: pid, entity: 'quotes', id: pid, at: now });
  return { saved: true, items: saved, provider: provider.source, inquiry: null };
}

module.exports = { generateQuoteForProject };
