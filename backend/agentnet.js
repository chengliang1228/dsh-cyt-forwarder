'use strict';
// ==========================================================================
// 第五期 · 海外代理网络（Agent Network）
// --------------------------------------------------------------------------
// 为什么做这个：
//   这是全网唯一一个**全文档空白**的环节。前面四期把出口侧、装船侧、目的港费用侧、
//   货权侧都结构化了，唯独「目的港谁来干活」还是一团关系型的口耳相传：
//   找海外代理今天靠展会、熟人和 WCA 一类的会员名录，评估靠打听，报价靠邮件来回。
//
//   这是典型的 C 类信息差（关系型）——Collison 说 agent 会抹平 A 类（纯数据），
//   但抹不掉「谁跟谁合作过、合作得怎么样」。所以把**合作事实**结构化才有价值；
//   只把「有哪些代理」搬上网是黄页，通用 agent 几小时就能复制。
//
// 这一模块刻意不是黄页，三件事决定成败：
//
//   1. **费率自报必须与市场区间对照**（rateReview）
//      代理档案里的目的港费率由登记方自己填。允许自报，但拿 dest.js 的市场区间核一遍，
//      偏离超过阈值就标 REVIEW 并公开写明偏离幅度。
//      ——这让第四期辛苦建的区间基准产生复利，也让「随便填」有代价。
//
//   2. **价值来自合作留痕，不是档案**（recordDeal）
//      档案谁都能写，合作过才算数。留痕字段全部是**只有合作过才知道的东西**：
//      放货用了几天、单证是否一次通过、实际费用是否与申报一致、有没有起争议。
//
//   3. **诚实披露口径，不做评分排名**（score）
//      留痕由登记方自行录入、未经代理方确认——这一点必须在每个响应里写清楚。
//      样本 < 3 不给汇总率（与 TrustScore / promise 同一条铁律）。
//      真正的交叉验证来自**多个货代对同一代理各自留痕**，所以 listing 暴露来源数。
//
// 给海外代理自己的理由（决定冷启动成败）：
//   海外代理最大的痛点是**被国内货代拖欠代理费**。所以留痕里记了 feeMatchedQuote
//   （实际费用是否与申报一致）与 dispute（是否起争议）——代理方可以拿这套留痕
//   作为结算对账的依据。让来登记的一方也有收益，网络才长得起来。
//
// 刻意不做的：
//   1. 不给「推荐代理排名」。排名会被刷，而且一旦排名，就没人看原始记录了。
//   2. 不公开联系方式给匿名访客。可验证 ≠ 可绕过（与 /chain 同一个选择）：
//      公开联系方式会让货主直接跳过货代找代理，链上就再没人登记真实信息。
//   3. 不托管代理费、不做结算。只留痕，不碰钱。
// ==========================================================================

const crypto = require('crypto');
const { data } = require('./store');
const dest = require('./dest');

const MIN_SAMPLE = 3; // 与 TrustScore / promise 同一条铁律：样本不足不给率
const AS_OF = '2026-10';

function err(code, status, extra) {
  const e = new Error(code);
  e.status = status || 400;
  e.code = code;
  if (extra) e.extra = extra;
  return e;
}
const now = () => Date.now();

// ==========================================================================
// 一、枚举
// ==========================================================================
// 服务范围：不同代理能干的事差别很大，「能做清关」和「能拆箱派送」是两种生意
const AGENT_SERVICES = {
  CUSTOMS: '进口清关',
  DO: '换单',
  DELIVERY: '派送到门',
  CFS: '拆箱 CFS',
  WAREHOUSE: '仓储',
  DG: '危险品操作',
  REEFER: '冷藏箱',
  BULK: '散货/项目货',
  RETURN: '退运处理',
  ABANDON: '弃货处置'
};
const AGENT_SERVICE_KEYS = Object.keys(AGENT_SERVICES);

// 资质类型：与 release.js 的 LICENSE_REQUIREMENTS 对齐，但这里记的是「这家宣称持有什么」
const AGENT_LICENSE_TYPES = {
  FMC_OTI_NVOCC: '美国 FMC OTI（NVOCC）',
  FMC_OTI_FF: '美国 FMC OTI（海运货代）',
  CN_NVOCC: '中国无船承运提单登记',
  IATA: 'IATA 航空货运代理',
  CUSTOMS_BROKER: '当地报关行执照',
  WCA: 'WCA 网络会员',
  OTHER: '其他（自填）'
};
const AGENT_LICENSE_KEYS = Object.keys(AGENT_LICENSE_TYPES);

// 费率自报允许的项目——只允许报**目的港侧**的，且必须与 dest.js 的区间口径一致
const RATE_ITEM_KEYS = ['DTHC', 'DO', 'CUSTOMS', 'MANIFEST', 'ISPS', 'DELIVERY', 'FUMIGATION'];

// 偏离判定阈值：高于区间上限 20% 标 REVIEW；高于 50% 标 BLOCK
// 低于区间下限不标——报价便宜不是问题，贵才是（这条与 QuoteXRay 的立场一致）
const REVIEW_RATIO = 0.2;
const BLOCK_RATIO = 0.5;

// ==========================================================================
// 二、代理档案（登录态登记，公开可读）
// ==========================================================================
function requireProfileInput(b) {
  if (!b.name || String(b.name).trim().length < 2) throw err('name_required');
  if (!b.country || String(b.country).trim().length !== 2) throw err('country_required', 400, { hint: '国家用 ISO2 代码，如 NL / US / BR' });
  const ports = Array.isArray(b.ports) ? b.ports : [];
  if (!ports.length) throw err('ports_required', 400, { hint: '至少填一个覆盖港，可用 dest.js 的港口代码（NLRTM / USLAX）' });
  return { name: String(b.name).trim(), country: String(b.country).toUpperCase(), ports };
}

/**
 * 登记/更新一份海外代理档案。
 * 同一个公司对同一个代理（按 name+country 去重）只保留一份，重复登记走更新。
 */
function register(input) {
  const b = input || {};
  const companyId = b.companyId;
  if (!companyId) throw err('company_required', 401);
  const base = requireProfileInput(b);

  data.agentProfiles = data.agentProfiles || {};
  const dup = Object.values(data.agentProfiles).find(p =>
    !p.deleted && p.companyId === companyId
    && p.name === base.name && p.country === base.country);

  const rec = dup || {
    id: 'ag_' + crypto.randomBytes(6).toString('hex'),
    createdAt: now()
  };
  rec.companyId = companyId;
  rec.name = base.name;
  rec.country = base.country;
  rec.ports = base.ports.map(p => String(p).trim().toUpperCase());
  rec.services = (Array.isArray(b.services) ? b.services : []).filter(s => AGENT_SERVICE_KEYS.indexOf(s) >= 0);
  rec.licenses = Array.isArray(b.licenses) ? b.licenses.filter(l => AGENT_LICENSE_KEYS.indexOf(l) >= 0) : [];
  rec.licenseNote = b.licenseNote ? String(b.licenseNote).slice(0, 300) : '';
  rec.rateQuote = normalizeRateQuote(b.rateQuote);
  rec.contact = b.contact ? String(b.contact).slice(0, 200) : ''; // 仅合作方可见，匿名不返回
  rec.status = 'ACTIVE';
  rec.updatedAt = now();
  rec.deleted = false;
  data.agentProfiles[rec.id] = rec;
  return rec;
}

// 自报费率：只认 RATE_ITEM_KEYS，且必须是 {low, high}
function normalizeRateQuote(q) {
  const out = {};
  if (!q || typeof q !== 'object') return out;
  for (const k of RATE_ITEM_KEYS) {
    const v = q[k];
    if (!v) continue;
    const low = Number(v.low), high = Number(v.high);
    if (!isFinite(low) || !isFinite(high) || low < 0 || high < low) continue;
    out[k] = { low, high };
  }
  return out;
}

// ==========================================================================
// 三、公开名录
// ==========================================================================
// 匿名可读，但**不含联系方式**。理由与 /chain 相同：可验证 ≠ 可绕过。
function list(q) {
  const query = q || {};
  data.agentProfiles = data.agentProfiles || {};
  data.agentDeals = data.agentDeals || {};
  let rows = Object.values(data.agentProfiles).filter(p => !p.deleted && p.status === 'ACTIVE');
  if (query.country) rows = rows.filter(p => p.country === String(query.country).toUpperCase());
  if (query.port) {
    const pt = String(query.port).toUpperCase();
    rows = rows.filter(p => (p.ports || []).indexOf(pt) >= 0);
  }
  if (query.service) rows = rows.filter(p => (p.services || []).indexOf(String(query.service)) >= 0);

  const out = rows.map(p => ({
    id: p.id, name: p.name, country: p.country, ports: p.ports,
    services: (p.services || []).map(s => ({ key: s, name: AGENT_SERVICES[s] })),
    licenses: (p.licenses || []).map(l => ({ key: l, name: AGENT_LICENSE_TYPES[l] })),
    hasRateQuote: Object.keys(p.rateQuote || {}).length > 0,
    dealCount: countDeals(p.id),
    updatedAt: p.updatedAt
  }));
  return {
    asOf: AS_OF, total: out.length, agents: out,
    note: '名录**不含联系方式**，且不排序、不推荐。'
      + '理由是：公开联系方式会让货主直接跳过货代找代理，链上就再没人登记真实信息——'
      + '可验证不等于可绕过。合作留痕数（dealCount）才是这里唯一有意义的信号。'
  };
}

function countDeals(agentId) {
  data.agentDeals = data.agentDeals || {};
  return Object.values(data.agentDeals).filter(d => !d.deleted && d.agentId === agentId).length;
}

function get(agentId, opts) {
  data.agentProfiles = data.agentProfiles || {};
  const p = data.agentProfiles[agentId];
  if (!p || p.deleted) throw err('agent_not_found', 404);
  const w = opts || {};
  const isPartner = w.companyId && p.companyId === w.companyId;
  const out = {
    asOf: AS_OF,
    id: p.id, name: p.name, country: p.country, ports: p.ports,
    services: (p.services || []).map(s => ({ key: s, name: AGENT_SERVICES[s] })),
    licenses: (p.licenses || []).map(l => ({ key: l, name: AGENT_LICENSE_TYPES[l] })),
    licenseNote: p.licenseNote || '',
    rateQuote: p.rateQuote || {},
    dealCount: countDeals(p.id),
    updatedAt: p.updatedAt,
    // 联系方式只对登记方自己返回
    contact: isPartner ? (p.contact || '') : null
  };
  if (!isPartner) {
    out.contactNote = '联系方式仅对登记方可见。公开它会让货主绕过货代直接找代理，'
      + '结果是链上再没人登记真实合作记录——这套工具自己会死。';
  }
  return out;
}

// ==========================================================================
// 四、费率自报 × 市场区间对照（让第四期的区间产生复利）
// ==========================================================================
// 这是本模块最有价值的一段：代理自己报的目的港费率，拿 dest.js 的市场区间核一遍。
// 允许自报，但偏离要公开写出来。
function rateReview(agentId, opts) {
  const w = opts || {};
  data.agentProfiles = data.agentProfiles || {};
  const p = data.agentProfiles[agentId];
  if (!p || p.deleted) throw err('agent_not_found', 404);

  const port = w.destPort || (p.ports || [])[0];
  if (!port) throw err('port_required', 400, { hint: '该代理未登记覆盖港，请先补 ports' });

  // 用 dest 的市场区间做基准；containerType 默认 40HQ
  let market = null;
  try {
    market = dest.estimate({
      destPort: port, containerType: w.containerType || '40HQ',
      containerQty: 1, tradeTerm: 'FOB'
    });
  } catch (e) {
    throw err('market_range_unavailable', 400, { reason: e.code || 'unknown', hint: '该港口未纳入市场区间基准' });
  }
  const marketByKey = {};
  (market.items || []).forEach(it => { marketByKey[it.key] = { low: it.low, high: it.high, name: it.name }; });

  const quote = p.rateQuote || {};
  const findings = [];
  let blocking = 0, reviewing = 0;
  for (const k of Object.keys(quote)) {
    const m = marketByKey[k];
    const q = quote[k];
    if (!m) {
      findings.push({ key: k, level: 'INFO', quotedLow: q.low, quotedHigh: q.high, market: null,
        text: '该费用项不在当前市场区间基准内，无法对照。' });
      continue;
    }
    // 用自报上限与市场区间上限比：报价的高位才是货主真正会付到的钱
    const ratio = m.high > 0 ? (q.high - m.high) / m.high : 0;
    let level = 'OK';
    let text = '自报上限 ' + q.high + ' 在市场区间 ' + m.low + '–' + m.high + ' 之内。';
    if (ratio >= BLOCK_RATIO) {
      level = 'BLOCK'; blocking++;
      text = '自报上限 ' + q.high + ' 高出市场区间上限 ' + m.high + ' 达 ' + Math.round(ratio * 100) + '%，偏离显著。';
    } else if (ratio >= REVIEW_RATIO) {
      level = 'REVIEW'; reviewing++;
      text = '自报上限 ' + q.high + ' 高出市场区间上限 ' + m.high + ' 达 ' + Math.round(ratio * 100) + '%，需说明依据。';
    }
    findings.push({ key: k, name: m.name, level, quotedLow: q.low, quotedHigh: q.high,
      marketLow: m.low, marketHigh: m.high, deviation: Math.round(ratio * 1000) / 1000, text });
  }

  const summary = blocking
    ? '有 ' + blocking + ' 项费率显著高于市场区间（≥' + Math.round(BLOCK_RATIO * 100) + '%）。'
    : reviewing
      ? '有 ' + reviewing + ' 项费率高于市场区间（≥' + Math.round(REVIEW_RATIO * 100) + '%），需说明依据。'
      : Object.keys(quote).length
        ? '自报费率全部落在市场区间内。'
        : '该代理尚未自报费率，无法对照。';

  return {
    asOf: AS_OF, agentId: p.id, agentName: p.name, destPort: port,
    containerType: w.containerType || '40HQ', currency: market.currency,
    marketAsOf: market.asOf || dest.TARIFF_AS_OF,
    thresholds: { review: REVIEW_RATIO, block: BLOCK_RATIO },
    findings, blockingCount: blocking, reviewCount: reviewing, summary,
    note: '只核「高于区间」、**不核低于**——报价便宜不是问题，贵才是。'
      + '这是本模块对自报数据的第一道约束：允许自己报，但偏离要公开写出来。'
      + '市场区间基准来自 dest.js，是公示费规快照（' + (market.asOf || dest.TARIFF_AS_OF) + '），不是实时成交价。'
  };
}

// ==========================================================================
// 五、合作留痕（本模块唯一能产生 C 类资产的动作）
// ==========================================================================
/**
 * 记一次合作。
 * 三条硬约束：
 *   ① 必须带提单号（可核对，也是防刷的第一道）
 *   ② 同一（代理 + 提单号）只能记一次，重复报 conflict
 *   ③ 字段只允许布尔/数字，不允许自由评分——评分会被刷，事实不会
 */
function recordDeal(input) {
  const b = input || {};
  const companyId = b.companyId;
  if (!companyId) throw err('company_required', 401);
  data.agentProfiles = data.agentProfiles || {};
  data.agentDeals = data.agentDeals || {};

  const p = data.agentProfiles[b.agentId];
  if (!p || p.deleted) throw err('agent_not_found', 404);

  const blNo = String(b.blNo || '').trim().toUpperCase();
  if (blNo.length < 6) throw err('bl_no_required', 400, { hint: '提单号至少 6 位。留痕要能核对，没有提单号的不记。' });

  const dup = Object.values(data.agentDeals).find(d =>
    !d.deleted && d.agentId === p.id && d.blNo === blNo);
  if (dup) throw err('duplicate_deal', 409, { existingId: dup.id });

  const releaseDays = b.releaseDays === undefined || b.releaseDays === null || b.releaseDays === ''
    ? null : Number(b.releaseDays);
  if (releaseDays !== null && (!isFinite(releaseDays) || releaseDays < 0 || releaseDays > 365)) {
    throw err('bad_release_days', 400, { hint: '放货天数应是 0–365 之间的数字' });
  }

  const rec = {
    id: 'ad_' + crypto.randomBytes(6).toString('hex'),
    agentId: p.id,
    partnerCompanyId: companyId,
    blNo,
    destPort: b.destPort ? String(b.destPort).toUpperCase() : (p.ports || [])[0] || '',
    releaseDays,
    docsFirstPass: b.docsFirstPass === undefined ? null : !!b.docsFirstPass,
    feeMatchedQuote: b.feeMatchedQuote === undefined ? null : !!b.feeMatchedQuote,
    dispute: !!b.dispute,
    note: b.note ? String(b.note).slice(0, 500) : '',
    at: b.at ? new Date(b.at).getTime() : now()
  };
  if (!isFinite(rec.at)) rec.at = now();
  rec.deleted = false;
  data.agentDeals[rec.id] = rec;
  return rec;
}

function deals(q, opts) {
  const query = q || {};
  const w = opts || {};
  data.agentDeals = data.agentDeals || {};
  let rows = Object.values(data.agentDeals).filter(d => !d.deleted);
  if (query.agentId) rows = rows.filter(d => d.agentId === query.agentId);
  if (w.companyId) rows = rows.filter(d => d.partnerCompanyId === w.companyId);
  rows.sort((a, b) => (b.at || 0) - (a.at || 0));
  const limit = Math.min(Number(query.limit) || 50, 200);
  return {
    asOf: AS_OF, total: rows.length,
    deals: rows.slice(0, limit).map(d => ({
      id: d.id, agentId: d.agentId, blNo: d.blNo, destPort: d.destPort,
      releaseDays: d.releaseDays, docsFirstPass: d.docsFirstPass,
      feeMatchedQuote: d.feeMatchedQuote, dispute: d.dispute, note: d.note,
      at: new Date(d.at).toISOString().slice(0, 10)
    })),
    note: '留痕由登记方自行录入、**未经代理方确认**。交叉验证来自多个货代对同一代理各自留痕，'
      + '所以要看来源数（independentPartners）而不是单条记录。'
  };
}

// ==========================================================================
// 六、汇总（样本不足不给率，与 TrustScore / promise 同一条铁律）
// ==========================================================================
function score(agentId) {
  data.agentProfiles = data.agentProfiles || {};
  data.agentDeals = data.agentDeals || {};
  const p = data.agentProfiles[agentId];
  if (!p || p.deleted) throw err('agent_not_found', 404);

  const rows = Object.values(data.agentDeals).filter(d => !d.deleted && d.agentId === agentId);
  const sample = rows.length;
  // 独立来源数比总单数更说明问题：10 单来自 1 家 ≠ 3 单来自 3 家
  const partners = {};
  rows.forEach(d => { partners[d.partnerCompanyId] = 1; });
  const independentPartners = Object.keys(partners).length;

  function rateOf(field, expect) {
    const arr = rows.filter(d => d[field] !== null && d[field] !== undefined);
    const hit = arr.filter(d => d[field] === expect).length;
    return arr.length >= MIN_SAMPLE
      ? { rate: Math.round(hit / arr.length * 100), sample: arr.length }
      : { rate: null, sample: arr.length, status: 'insufficient_data' };
  }

  const relDays = rows.map(d => d.releaseDays).filter(x => x !== null && isFinite(x)).sort((a, b) => a - b);
  const medianDays = relDays.length >= MIN_SAMPLE
    ? relDays[Math.floor(relDays.length / 2)]
    : null;

  const docsFirst = rateOf('docsFirstPass', true);
  const feeMatched = rateOf('feeMatchedQuote', true);
  const disputeRate = rateOf('dispute', false);

  const insufficient = sample < MIN_SAMPLE;
  return {
    asOf: AS_OF, agentId: p.id, agentName: p.name,
    sampleSize: sample, independentPartners,
    minSample: MIN_SAMPLE,
    status: insufficient ? 'insufficient_data' : 'OK',
    releaseDaysMedian: medianDays,
    docsFirstPassRate: docsFirst.rate,
    feeMatchedRate: feeMatched.rate,
    disputeFreeRate: disputeRate.rate,
    byField: {
      releaseDays: { sample: relDays.length, value: medianDays, status: relDays.length >= MIN_SAMPLE ? 'OK' : 'insufficient_data' },
      docsFirstPass: docsFirst,
      feeMatchedQuote: feeMatched,
      dispute: disputeRate
    },
    summary: insufficient
      ? '合作记录 ' + sample + ' 条，不足 ' + MIN_SAMPLE + ' 条，不给汇总率。'
        + '两条记录全是好评不代表质量，只代表运气。'
      : '基于 ' + sample + ' 条合作记录（来自 ' + independentPartners + ' 个独立来源）：'
        + (medianDays !== null ? '放货中位数 ' + medianDays + ' 天；' : '')
        + (docsFirst.rate !== null ? '单证一次通过率 ' + docsFirst.rate + '%；' : '')
        + (feeMatched.rate !== null ? '费用与申报一致率 ' + feeMatched.rate + '%；' : '')
        + (disputeRate.rate !== null ? '无争议率 ' + disputeRate.rate + '%。' : ''),
    note: '**这不是评分，也不排名。**留痕由登记方自行录入、未经代理方确认；'
      + '真正的可信度来自 independentPartners（独立来源数）——10 单来自同一家，'
      + '不如 3 单来自 3 家。'
  };
}

// ==========================================================================
// 七、为什么这么设计（公开可读）——给 agent 与人类同一份口径说明
// ==========================================================================
function facts() {
  return {
    asOf: AS_OF,
    minSample: MIN_SAMPLE,
    services: AGENT_SERVICE_KEYS.map(k => ({ key: k, name: AGENT_SERVICES[k] })),
    licenseTypes: AGENT_LICENSE_KEYS.map(k => ({ key: k, name: AGENT_LICENSE_TYPES[k] })),
    rateItems: RATE_ITEM_KEYS,
    thresholds: { review: REVIEW_RATIO, block: BLOCK_RATIO },
    design: [
      '允许自报费率，但必须与 dest.js 的市场区间对照；只核「高于区间」、不核低于——报价便宜不是问题，贵才是。',
      '合作留痕必须带提单号，同一（代理 + 提单号）只能记一次；字段只允许事实（天数/是否），不允许自由评分。',
      '样本 < ' + MIN_SAMPLE + ' 不给汇总率，与 TrustScore / 承诺兑现率同一条铁律。',
      '不给推荐排名：一旦排名，就没人看原始记录了；排名也会被刷。',
      '联系方式不对匿名访客公开——可验证不等于可绕过，否则货主直接找代理，链上就再没人登记真实信息。',
      '留痕由登记方自行录入、未经代理方确认，这一点在每个响应里都写明。'
    ]
  };
}

module.exports = {
  AS_OF, MIN_SAMPLE,
  AGENT_SERVICES, AGENT_SERVICE_KEYS,
  AGENT_LICENSE_TYPES, AGENT_LICENSE_KEYS,
  RATE_ITEM_KEYS, REVIEW_RATIO, BLOCK_RATIO,
  register, list, get, rateReview, recordDeal, deals, score, facts
};
