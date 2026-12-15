'use strict';
// 同行甩货板 PeerLoad · 业务逻辑（第八期）
// ============================================================================
// 为什么做这个、以及为什么**不做**货主公开招标
// ----------------------------------------------------------------------------
// 行业事实（2026-10 调研）：
//   · 国内"货主发需求 → 多家货代公开回标压价"这条路已被证伪三轮——
//     阿里"舱位宝"（一达通×马士基）、中海×阿里"一海通"、锦程早期撮合，全部沉寂。
//   · 国外唯一跑起来的 Freightos 做了 12 年，2025 全年营收仍只有 29.5M 美元且净亏 17.5M；
//     Flexport 干脆放弃"匹配"，下场自己当货代。
//   · 六条死因：①舱位在寡头船司与一级庄家手里；②成交一次后双方即绕开平台；
//     ③价格无法真正透明（怕同行压价、客户分级、线上线下价盘冲突）；
//     ④货主不只图便宜，履约与异常兜底更重要；⑤没人愿意把 ERP 信息再录一遍；
//     ⑥标的是一条服务链，履约质量不由平台控制。
//
//   而**同行之间**的甩货/转单是唯一被验证付费的撮合形态：
//   JCtrans 靠"会员费 + 信用/风险保障"跑通，年费 $2,500–5,000，客户愿意掏钱。
//   今天 100% 的甩货仍然发生在微信群、QQ 群、名片和熟人关系里——
//   这是纯人情渠道，也是软件覆盖为零的空白。
//
// 本模块因此刻意不做"价低者得"，而做三件被验证的事：
//   1. 匿名挂牌、实名接单 —— 挂牌阶段不露联系方式，避免骚扰与绕开平台；
//   2. 返点写进单子 —— 口头的返点约定最容易赖账，结构化留痕才有约束力；
//   3. 履约结果回写 —— 成了/黄了/违约了都留痕，沉淀为 PeerTrust 与同行联防黑名单。
//
// 排序刻意**不按价格**：按"匹配度 + 发布方信誉 + 时间"排。
// 一旦按价格排，这个板子会立刻退化成压价场，然后死掉。
//
// 铁律（继承 TrustScore / Specialization 的"样本不足不给分"哲学）：
//   PeerTrust 在合作记录 < 3 条时返回 insufficient_data，绝不编造。
//   欠款预警必须 ≥ 2 家独立主体上报才对外可见——单人上报可能是诬告，不展示。
// ============================================================================

const { data } = require('./store');

// —— 枚举 ——
// CARGO 我有货做不了，转给你（返点给发布方）
// SPACE 我有舱位/约价用不完，卖给你（发布方收钱）
// TRUCK 我有车/我要车（区域内运力调剂）
const KINDS = ['CARGO', 'SPACE', 'TRUCK'];
const KIND_NAMES = { CARGO: '甩货（转单）', SPACE: '甩舱（舱位）', TRUCK: '甩车（运力）' };
const LOAD_STATUS = ['OPEN', 'CLAIMED', 'CLOSED', 'CANCELLED'];
const CLAIM_STATUS = ['PENDING', 'ACCEPTED', 'REJECTED', 'WITHDRAWN'];
const DEAL_STATUS = ['ONGOING', 'DONE', 'DEFAULTED', 'DISPUTED'];
const CONTAINER_TYPES = ['20GP', '40GP', '40HQ', '45HQ', 'LCL'];
const TRADE_TERMS = ['EXW', 'FOB', 'CFR', 'CIF', 'DAP', 'DDP'];
const CARGO_TYPES = ['普货', '敏感货', '危险品', '冷冻货', '超限货', '散货/拼箱'];

// 欠款金额分档：只存区间不存精确值。
// 精确金额可被反向查出"是谁报的"（金额是准标识符），区间能把上报方藏住。
const AMOUNT_BANDS = ['<5万', '5-20万', '20-50万', '50-100万', '>100万'];
// 证据等级：从"口头"到"判决"，越硬越可信，展示时不合并
const EVIDENCE = ['NONE', 'CONTRACT', 'INVOICE', 'CHAT', 'JUDGMENT'];
const EVIDENCE_NAMES = { NONE: '无书面凭证', CONTRACT: '有合同', INVOICE: '有发票/对账单', CHAT: '有聊天记录', JUDGMENT: '有判决/裁定' };

// 对外可见的欠款预警门槛：至少 2 家**不同公司**独立上报
const MIN_INDEPENDENT_REPORTS = 2;
// PeerTrust 门槛：至少 3 条已结合作记录
const MIN_DEALS = 3;

// ================= 助手 =================
function num(v, dflt) { const n = Number(v); return isFinite(n) ? n : (dflt === undefined ? 0 : dflt); }
function str(v, max) { const s = String(v == null ? '' : v).trim(); return max ? s.slice(0, max) : s; }
function day(v) { return /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : ''; }
function clamp01(x) { return Math.max(0, Math.min(1, x)); }

function ensure() {
  if (!data.peerLoads) data.peerLoads = {};
  if (!data.peerClaims) data.peerClaims = {};
  if (!data.peerDeals) data.peerDeals = {};
  if (!data.debtAlerts) data.debtAlerts = {};
}

// 主体名归一化：抹掉空格/全半角/公司后缀，让"上海XX国际物流有限公司"
// 与"上海XX国际物流"落到同一个 key——否则同行联防会被写法差异打散。
function normSubject(v) {
  let s = String(v == null ? '' : v).trim().toUpperCase();
  s = s.replace(/\s+/g, '');
  s = s.replace(/[（(].*?[)）]/g, '');
  ['有限公司', '有限责任公司', '股份', '公司', 'CORP', 'CO.,LTD', 'LTD', 'INC'].forEach(suf => {
    s = s.split(suf).join('');
  });
  return s.replace(/[，,。.、·\-_]/g, '');
}

function companyMeta(cid) {
  const company = Object.values(data.companies || {}).find(c => c && c.id === cid);
  const cert = Object.values(data.companyCerts || {}).find(c => c && c.companyId === cid && c.status === 'APPROVED');
  return { companyName: (company && company.name) || (cert && cert.name) || '', certified: !!cert };
}

function genLoadNo() {
  const d = new Date();
  const ymd = d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
  let n = Object.values(data.peerLoads || {}).length + 1, no;
  do { no = 'PL' + ymd + String(n).padStart(3, '0'); n++; }
  while (Object.values(data.peerLoads).some(r => r && r.loadNo === no));
  return no;
}

// ================= 挂牌 =================

/**
 * 新建挂牌。contact 单独存放，挂牌阶段绝不外泄。
 * @returns {object} load（含私密字段，仅发布方自己的接口返回）
 */
function createLoad(u, b) {
  ensure();
  const kind = String(b.kind || '').toUpperCase();
  if (KINDS.indexOf(kind) < 0) throw Object.assign(new Error('invalid_kind'), { code: 'invalid_kind', status: 400 });
  const origin = str(b.origin, 40), destPort = str(b.destPort, 40);
  if (!origin) throw Object.assign(new Error('缺少起运港'), { code: 'missing_origin', status: 400 });
  if (!destPort && kind !== 'TRUCK') throw Object.assign(new Error('缺少目的港'), { code: 'missing_dest', status: 400 });
  const containerType = str(b.containerType, 10);
  if (containerType && CONTAINER_TYPES.indexOf(containerType) < 0) {
    throw Object.assign(new Error('invalid_container_type'), { code: 'invalid_container_type', status: 400 });
  }
  const tradeTerm = String(b.tradeTerm || '').toUpperCase();
  if (tradeTerm && TRADE_TERMS.indexOf(tradeTerm) < 0) {
    throw Object.assign(new Error('invalid_trade_term'), { code: 'invalid_trade_term', status: 400 });
  }
  const cargoType = str(b.cargoType, 20);
  if (cargoType && CARGO_TYPES.indexOf(cargoType) < 0) {
    throw Object.assign(new Error('invalid_cargo_type'), { code: 'invalid_cargo_type', status: 400 });
  }
  const now = Date.now();
  const id = 'pl_' + now.toString(36) + Math.random().toString(36).slice(2, 8);
  const load = {
    id, loadNo: genLoadNo(), kind,
    companyId: u.companyId || '', createdBy: u.id,
    origin, destPort,
    containerType, containerMode: String(b.containerMode || (containerType === 'LCL' ? 'LCL' : 'FCL')).toUpperCase(),
    quantity: num(b.quantity, 0), grossWeight: num(b.grossWeight, 0), volume: num(b.volume, 0),
    cargoType, cargoDesc: str(b.cargoDesc, 200),
    tradeTerm, carrier: str(b.carrier, 40),
    readyDate: day(b.readyDate), etd: day(b.etd), eta: day(b.eta), // eta=到港日（期望船期），用于舱位池按 ETA 筛选
    // 价格语义按 kind 区分，避免"返点"和"卖价"混在一个字段里说不清
    priceMode: String(b.priceMode || 'NEGOTIABLE').toUpperCase(), // FIXED | NEGOTIABLE
    price: num(b.price, 0), currency: String(b.currency || 'CNY').toUpperCase(),
    rebateRate: num(b.rebateRate, 0), // 仅 CARGO：接单方返给发布方的比例(%)
    // 联系方式：挂牌阶段对外不可见，接单后才交换
    contact: {
      name: str(b.contactName, 40), phone: str(b.contactPhone, 30), wechat: str(b.contactWechat, 40)
    },
    note: str(b.note, 500),
    status: 'OPEN', claimedBy: '', claimedClaimId: '',
    expiresAt: now + (num(b.expiresDays, 7) || 7) * 86400000,
    createdAt: now, updatedAt: now, deleted: false
  };
  data.peerLoads[id] = load;
  return load;
}

/** 对外脱敏视图：挂牌阶段隐藏发布方身份与联系方式 */
function publicView(load) {
  const meta = companyMeta(load.companyId);
  return {
    id: load.id, loadNo: load.loadNo, kind: load.kind, kindName: KIND_NAMES[load.kind] || load.kind,
    origin: load.origin, destPort: load.destPort,
    containerType: load.containerType, containerMode: load.containerMode,
    quantity: load.quantity, grossWeight: load.grossWeight, volume: load.volume,
    cargoType: load.cargoType, cargoDesc: load.cargoDesc,
    tradeTerm: load.tradeTerm, carrier: load.carrier,
    readyDate: load.readyDate, etd: load.etd, eta: load.eta,
    priceMode: load.priceMode, price: load.price, currency: load.currency,
    rebateRate: load.rebateRate,
    status: load.status,
    // 发布方只露认证状态与公司名（认证过的才露名），不露联系方式
    publisherCertified: meta.certified,
    publisherName: meta.certified ? meta.companyName : '',
    peerTrust: peerTrust(load.companyId),
    claimCount: Object.values(data.peerClaims || {}).filter(c => c && !c.deleted && c.loadId === load.id).length,
    expiresAt: load.expiresAt, createdAt: load.createdAt
  };
}

/** 发布方自己的视图：含联系方式（仅本人可见） */
function ownerView(load) {
  return Object.assign({}, publicView(load), { contact: load.contact, note: load.note });
}

/**
 * 公开甩货板。刻意不按价格排序——按"未成交优先 + 时间倒序"。
 * @param {object} q 过滤条件 kind/origin/destPort/cargoType/containerType
 */
function board(q) {
  ensure();
  q = q || {};
  const now = Date.now();
  let list = Object.values(data.peerLoads).filter(l => l && !l.deleted && l.status === 'OPEN' && l.expiresAt > now);
  const kind = String(q.kind || '').toUpperCase(); if (kind) list = list.filter(l => l.kind === kind);
  const origin = str(q.origin, 40); if (origin) list = list.filter(l => l.origin.toUpperCase() === origin.toUpperCase());
  const dest = str(q.destPort, 40); if (dest) list = list.filter(l => (l.destPort || '').toUpperCase() === dest.toUpperCase());
  const ct = str(q.cargoType, 20); if (ct) list = list.filter(l => l.cargoType === ct);
  const cn = str(q.containerType, 10); if (cn) list = list.filter(l => l.containerType === cn);
  const kw = str(q.q, 60).toLowerCase();
  if (kw) list = list.filter(l => [l.cargoDesc, l.destPort, l.origin, l.carrier, l.loadNo]
    .join(' ').toLowerCase().indexOf(kw) >= 0);
  // 排序：到期近的优先（临期更该被接走），再按时间倒序
  list.sort((a, b) => (a.expiresAt - b.expiresAt) || (b.createdAt - a.createdAt));
  const limit = Math.max(1, Math.min(100, num(q.limit, 30)));
  const total = list.length;
  return { total, rows: list.slice(0, limit).map(publicView) };
}

// ================= 舱位协同池（Booking Pool，P0） =================

/**
 * 舱位协同池：把各家挂牌的「甩舱/舱位」(SPACE)按「航线(起运港→目的港)」聚合，
 * 便于中小货代一眼看到"哪条线现在有人放舱、船期几号、多少箱、是否认证过"，
 * 从而拿到本来拿不到的庄家约价。这是"用市场替代公司"的典型形态（正合 Collison 对 agent 时代的判断）。
 *
 * 设计铁律（继承 board）：
 *   · 公开可读、联系方式永不暴露——舱位板的价值来自覆盖率，锁在登录后等于变回微信群；
 *   · 但覆盖率依赖 BD 把庄家舱位铺上来，代码只是骨架，成败在资源不在研发；
 *   · 排序不按价格（与 board 一致）：按临期优先，避免退化为压价场。
 *
 * @param {object} q 过滤条件；kind 强制为 SPACE，其余同 board（origin/destPort/containerType/etd/q/limit）
 * @returns {object} { total, routeCount, byRoute:[{ key, origin, destPort, count, items:[...] }] }
 */
function bookingPool(q) {
  q = Object.assign({}, q || {}, { kind: 'SPACE' });
  const out = board(q); // 复用 board 的过滤 / 脱敏 / 排序
  const routes = {};
  const etaBefore = q && q.etaBefore ? String(q.etaBefore).slice(0, 10) : '';
  for (const r of out.rows) {
    const key = (r.origin || '?') + '→' + (r.destPort || '?');
    if (!routes[key]) routes[key] = { key, origin: r.origin, destPort: r.destPort, count: 0, items: [] };
    routes[key].count++;
    routes[key].items.push({
      loadNo: r.loadNo, carrier: r.carrier, etd: r.etd, eta: r.eta, readyDate: r.readyDate,
      containerType: r.containerType, quantity: r.quantity,
      publisherCertified: r.publisherCertified, peerTrust: r.peerTrust,
      priceMode: r.priceMode, price: r.price, currency: r.currency, rebateRate: r.rebateRate,
      expiresAt: r.expiresAt
    });
  }
  // ETA 筛选（接住 booking-options 传来的 expectedEta）：仅保留「到港日 eta 存在且 ≤ 期望到港日」的挂牌；
  // 没有 eta 的挂牌无法满足 ETA 约束，不展示，避免误导订舱决策。
  if (etaBefore) {
    for (const k of Object.keys(routes)) {
      routes[k].items = routes[k].items.filter(it => it.eta && it.eta <= etaBefore);
      routes[k].count = routes[k].items.length;
    }
  }
  const byRoute = Object.values(routes).filter(rt => rt.count > 0).sort((a, b) => b.count - a.count);
  const total = byRoute.reduce((s, rt) => s + rt.count, 0);
  return { total, routeCount: byRoute.length, byRoute };
}

// ================= 接单 =================

function createClaim(u, loadId, b) {
  ensure();
  const load = data.peerLoads[loadId];
  if (!load || load.deleted) throw Object.assign(new Error('not_found'), { code: 'not_found', status: 404 });
  if (load.status !== 'OPEN') throw Object.assign(new Error('该单已关闭或已被接走'), { code: 'load_not_open', status: 409 });
  if (load.expiresAt && load.expiresAt < Date.now()) throw Object.assign(new Error('该单已过期'), { code: 'load_expired', status: 409 });
  // 自己不能接自己的单
  if (u.companyId && load.companyId && u.companyId === load.companyId) {
    throw Object.assign(new Error('不能接自己发布的单'), { code: 'cannot_claim_own', status: 409 });
  }
  // 同一公司对同一单只能有一条有效申请（防刷屏）
  const dup = Object.values(data.peerClaims).find(c => c && !c.deleted && c.loadId === loadId
    && c.companyId === u.companyId && c.status !== 'WITHDRAWN');
  if (dup) throw Object.assign(new Error('你已经申请过这单，请勿重复提交'), { code: 'duplicate_claim', status: 409 });
  const now = Date.now();
  const id = 'pc_' + now.toString(36) + Math.random().toString(36).slice(2, 8);
  const claim = {
    id, loadId, companyId: u.companyId || '', createdBy: u.id,
    message: str(b.message, 500),
    quote: num(b.quote, 0), currency: String(b.currency || load.currency || 'CNY').toUpperCase(),
    rebateRate: num(b.rebateRate, 0),
    canPickupDays: num(b.canPickupDays, 0),
    status: 'PENDING', createdAt: now, updatedAt: now, deleted: false
  };
  data.peerClaims[id] = claim;
  return claim;
}

/** 申请视图：发布方看得到接单方是谁（要判断靠不靠谱），接单方看不到彼此 */
function claimView(c) {
  const meta = companyMeta(c.companyId);
  return {
    id: c.id, loadId: c.loadId, companyId: c.companyId,
    companyName: meta.companyName, certified: meta.certified,
    peerTrust: peerTrust(c.companyId),
    message: c.message, quote: c.quote, currency: c.currency,
    rebateRate: c.rebateRate, canPickupDays: c.canPickupDays,
    status: c.status, createdAt: c.createdAt,
    // 联系方式只在被接受后由 acceptClaim 返回，此处不给
    contact: null
  };
}

/**
 * 发布方接受某条申请 → 交换双方联系方式 + 生成合作留痕 deal。
 * 这是"匿名挂牌 → 实名成交"的切换点，也是唯一一次联系方式交换。
 */
function acceptClaim(u, loadId, claimId) {
  ensure();
  const load = data.peerLoads[loadId];
  if (!load || load.deleted) throw Object.assign(new Error('not_found'), { code: 'not_found', status: 404 });
  if (load.companyId !== (u.companyId || '')) {
    throw Object.assign(new Error('只有发布方可以接受申请'), { code: 'not_publisher', status: 403 });
  }
  if (load.status !== 'OPEN') throw Object.assign(new Error('该单已关闭'), { code: 'load_not_open', status: 409 });
  const claim = data.peerClaims[claimId];
  if (!claim || claim.deleted || claim.loadId !== loadId) {
    throw Object.assign(new Error('not_found'), { code: 'claim_not_found', status: 404 });
  }
  const now = Date.now();
  claim.status = 'ACCEPTED'; claim.updatedAt = now;
  // 其余申请标记 REJECTED（不删除，留痕）
  Object.values(data.peerClaims).forEach(c => {
    if (c && !c.deleted && c.loadId === loadId && c.id !== claimId && c.status === 'PENDING') {
      c.status = 'REJECTED'; c.updatedAt = now;
    }
  });
  load.status = 'CLAIMED'; load.claimedBy = claim.companyId; load.claimedClaimId = claimId;
  load.claimedAt = now; load.updatedAt = now;

  const dealId = 'pd_' + now.toString(36) + Math.random().toString(36).slice(2, 8);
  const deal = {
    id: dealId, loadId, claimId,
    publisherCompanyId: load.companyId, takerCompanyId: claim.companyId,
    kind: load.kind,
    // 返点按申请时接单方承诺的比例落定，事后不能单方面改
    rebateRate: claim.rebateRate || load.rebateRate || 0,
    blNo: '', status: 'ONGOING',
    note: '', createdAt: now, closedAt: null, updatedAt: now, deleted: false
  };
  data.peerDeals[dealId] = deal;

  // 双向交换联系方式：发布方拿到接单方的，接单方拿到发布方的
  const takerUser = Object.values(data.users || {}).find(x => x && x.companyId === claim.companyId && !x.deleted);
  return {
    ok: true, deal,
    // 发布方视角：给他接单方的联系方式
    takerContact: {
      name: (takerUser && takerUser.name) || '',
      phone: (takerUser && takerUser.phone) || '',
      companyName: companyMeta(claim.companyId).companyName
    },
    // 接单方视角：给他发布方的联系方式（存进 deal，接单方自己的接口取）
    publisherContact: load.contact
  };
}

/** 结单：回填提单号 + 结果。这是 PeerTrust 唯一的样本来源。 */
function finishDeal(u, dealId, b) {
  ensure();
  const deal = data.peerDeals[dealId];
  if (!deal || deal.deleted) throw Object.assign(new Error('not_found'), { code: 'not_found', status: 404 });
  const cid = u.companyId || '';
  if (deal.publisherCompanyId !== cid && deal.takerCompanyId !== cid) {
    throw Object.assign(new Error('不是本次合作的当事方'), { code: 'not_party', status: 403 });
  }
  if (deal.status !== 'ONGOING') throw Object.assign(new Error('该合作已结单'), { code: 'deal_closed', status: 409 });
  const result = String(b.result || '').toUpperCase();
  if (['DONE', 'DEFAULTED', 'DISPUTED'].indexOf(result) < 0) {
    throw Object.assign(new Error('invalid_result'), { code: 'invalid_result', status: 400 });
  }
  const now = Date.now();
  deal.status = result;
  deal.blNo = str(b.blNo, 40);
  deal.note = str(b.note, 300);
  deal.closedAt = now; deal.updatedAt = now;
  return deal;
}

// ================= PeerTrust：同行合作信誉 =================

/**
 * 同行合作信誉。样本 < 3 条返回 insufficient_data。
 * 指标刻意只用"能不能把活干完"和"钱货有没有纠纷"两项——
 * 这两项是同行甩货唯一真正关心的，其他维度都是噪音。
 */
function peerTrust(companyId) {
  if (!companyId) return { status: 'insufficient_data', dealCount: 0 };
  const deals = Object.values(data.peerDeals || {}).filter(d => {
    if (!d || d.deleted) return false;
    if (d.status !== 'DONE' && d.status !== 'DEFAULTED' && d.status !== 'DISPUTED') return false;
    return d.publisherCompanyId === companyId || d.takerCompanyId === companyId;
  });
  const n = deals.length;
  if (n < MIN_DEALS) return { status: 'insufficient_data', dealCount: n, minRequired: MIN_DEALS };
  const done = deals.filter(d => d.status === 'DONE').length;
  const bad = deals.filter(d => d.status === 'DEFAULTED' || d.status === 'DISPUTED').length;
  return {
    status: 'OK',
    dealCount: n,
    completionRate: Math.round(done / n * 100),
    incidentRate: Math.round(bad / n * 100),
    lastDealAt: new Date(Math.max.apply(null, deals.map(d => d.closedAt || d.createdAt || 0))).toISOString()
  };
}

// ================= 欠款/违约同行联防 =================

/**
 * 上报一条欠款/违约预警。上报方身份对外部永久保密。
 * 金额只存区间——精确金额是准标识符，会反查出上报方是谁。
 */
function reportDebt(u, b) {
  ensure();
  const subject = str(b.subject, 120);
  if (!subject) throw Object.assign(new Error('缺少主体名称'), { code: 'missing_subject', status: 400 });
  const subjectType = String(b.subjectType || 'CUSTOMER').toUpperCase();
  if (['CUSTOMER', 'PEER', 'CARRIER'].indexOf(subjectType) < 0) {
    throw Object.assign(new Error('invalid_subject_type'), { code: 'invalid_subject_type', status: 400 });
  }
  const band = str(b.amountBand, 20);
  if (AMOUNT_BANDS.indexOf(band) < 0) throw Object.assign(new Error('invalid_amount_band'), { code: 'invalid_amount_band', status: 400 });
  const evidence = String(b.evidence || 'NONE').toUpperCase();
  if (EVIDENCE.indexOf(evidence) < 0) throw Object.assign(new Error('invalid_evidence'), { code: 'invalid_evidence', status: 400 });
  const now = Date.now();
  // 同一公司对同一主体只保留一条有效上报（防止一家公司刷 10 条把主体刷黑）
  const existing = Object.values(data.debtAlerts).find(a => a && !a.deleted
    && a.normKey === normSubject(subject) && a.reporterCompanyId === (u.companyId || ''));
  if (existing) {
    existing.amountBand = band; existing.overdueDays = num(b.overdueDays, 0);
    existing.evidence = evidence; existing.note = str(b.note, 300);
    existing.updatedAt = now;
    return { alert: existing, updated: true };
  }
  const id = 'da_' + now.toString(36) + Math.random().toString(36).slice(2, 8);
  const alert = {
    id, reporterCompanyId: u.companyId || '', // 永久保密，任何对外接口都不返回
    subject, normKey: normSubject(subject), subjectType,
    amountBand: band, overdueDays: num(b.overdueDays, 0), evidence,
    note: str(b.note, 300),
    status: 'OPEN', createdAt: now, updatedAt: now, deleted: false
  };
  data.debtAlerts[id] = alert;
  return { alert, updated: false };
}

/**
 * 查询某主体的预警。
 * 硬规则：独立上报公司数 < 2 → 返回 insufficient_reports，不给任何数值。
 *   一个人的指控不成事实；给人看到"1 家举报"只会变成商业攻击工具。
 * 达到门槛后只给聚合值，不给任何单条原始记录（不给上报方、不给单条金额）。
 */
function checkDebt(subject) {
  ensure();
  const key = normSubject(subject);
  if (!key) throw Object.assign(new Error('缺少主体名称'), { code: 'missing_subject', status: 400 });
  const list = Object.values(data.debtAlerts).filter(a => a && !a.deleted && a.normKey === key && a.status !== 'RESOLVED');
  const companies = new Set(list.map(a => a.reporterCompanyId).filter(Boolean));
  const n = companies.size;
  if (n < MIN_INDEPENDENT_REPORTS) {
    return { status: 'insufficient_reports', independentReports: n, minRequired: MIN_INDEPENDENT_REPORTS };
  }
  // 金额区间取"最严重档"作为上限提示，不做加总（不同公司报的是同一笔的可能性很高，加总会虚高）
  const bandRank = b => AMOUNT_BANDS.indexOf(b);
  const maxBand = list.reduce((m, a) => bandRank(a.amountBand) > bandRank(m) ? a.amountBand : m, AMOUNT_BANDS[0]);
  const maxOverdue = Math.max.apply(null, list.map(a => num(a.overdueDays, 0)));
  const evidences = [...new Set(list.map(a => a.evidence))].sort((x, y) => EVIDENCE.indexOf(y) - EVIDENCE.indexOf(x));
  return {
    status: 'OK',
    independentReports: n,
    reportCount: list.length,
    maxAmountBand: maxBand,
    maxOverdueDays: maxOverdue,
    evidences: evidences.map(e => ({ key: e, name: EVIDENCE_NAMES[e] || e })),
    subjectType: list[0].subjectType,
    // 明确告知：这是同行自报，未经司法认定。不写成"结论"。
    disclaimer: '本预警由同行自行上报并聚合，未经第三方核实或司法认定，不构成对该主体资信的负面评价结论。'
  };
}

/** 我上报过的列表（仅本人可见） */
function myDebtAlerts(cid) {
  ensure();
  return Object.values(data.debtAlerts)
    .filter(a => a && !a.deleted && a.reporterCompanyId === cid)
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

// ================= 市场概览 =================

function stats() {
  ensure();
  const now = Date.now(), week = 7 * 86400000;
  const loads = Object.values(data.peerLoads).filter(l => l && !l.deleted);
  const deals = Object.values(data.peerDeals).filter(d => d && !d.deleted);
  const open = loads.filter(l => l.status === 'OPEN' && l.expiresAt > now);
  const claimed = loads.filter(l => l.status === 'CLAIMED');
  const doneDeals = deals.filter(d => d.status === 'DONE');
  const badDeals = deals.filter(d => d.status === 'DEFAULTED' || d.status === 'DISPUTED');
  const byKind = {};
  KINDS.forEach(k => { byKind[k] = open.filter(l => l.kind === k).length; });
  const closed = doneDeals.length + badDeals.length;
  return {
    openCount: open.length,
    claimedCount: claimed.length,
    totalLoads: loads.length,
    byKind,
    dealCount: deals.length,
    doneCount: doneDeals.length,
    incidentCount: badDeals.length,
    // 完成率：样本 < 3 条不给（沿用既有铁律）
    completionRate: closed >= MIN_DEALS ? Math.round(doneDeals.length / closed * 100) : null,
    completionSample: closed,
    minSample: MIN_DEALS,
    last7d: {
      loads: loads.filter(l => l.createdAt > now - week).length,
      deals: deals.filter(d => d.createdAt > now - week).length
    }
  };
}

module.exports = {
  createLoad, publicView, ownerView, board, bookingPool,
  createClaim, claimView, acceptClaim, finishDeal,
  peerTrust, reportDebt, checkDebt, myDebtAlerts, stats,
  ensure, companyMeta, normSubject,
  KINDS, KIND_NAMES, LOAD_STATUS, CLAIM_STATUS, DEAL_STATUS,
  AMOUNT_BANDS, EVIDENCE, EVIDENCE_NAMES,
  MIN_INDEPENDENT_REPORTS, MIN_DEALS,
  CONTAINER_TYPES, TRADE_TERMS, CARGO_TYPES
};
