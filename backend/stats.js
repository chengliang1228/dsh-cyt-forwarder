// 数据看板聚合层（第三期 · site-spec-v3-delta §5.2 组 S / §6.7 / §8.1）
// 设计原点：只做「看」，不做「交易」。一切统计先剔除 deleted，再按 visibleProjectIds 过滤 projectId。
// 依赖单向：store ← notify ← stats（不反向、不碰路由、不引第三方）。
//
// ⚠️ 决策 D1（已拍板）：利润类字段仅管理员可见。裁剪只在本文件的出口函数 overview() / detail() 内做，
//    且发生在「读缓存之后、响应之前」—— 同一份缓存同时服务管理员与非管理员，不按角色分桶。
//    月度快照（dashCache）落盘时照常写入 profit，否则管理员反而读不到历史利润。
const { data, persist } = require('./store');
const notify = require('./notify');
const { httpError, logOp, round2, validDate, dayOf, visibleProjectIds, parsePage } = notify;

// ================= §6.7 非持久化模块常量（改常量 → 重启服务生效）=================
const PROFIT_ADMIN_ONLY = true;   // 决策 D1：利润类字段仅管理员可见（2026-10-16 拍板）
const CACHE_TTL_MS = 60000;       // 统计结果内存缓存有效期
const UNINVOICED_ALERT_DAYS = 7;  // 「长期未开票」预警阈值（天）
// §5.2.4 把同一阈值写作 OVERDUE_UNINVOICED_DAYS，此处以别名对齐，避免两处引用漂移
const OVERDUE_UNINVOICED_DAYS = UNINVOICED_ALERT_DAYS;
const ORDER_STUCK_DAYS = 14;      // 「订单卡单」预警阈值（天）
const CREDIT_WARN_RATIO = 0.8;    // 信控临界预警比例
const AGING_BUCKETS = [
  { label: '0-30 天', from: 0, to: 30 },
  { label: '31-60 天', from: 31, to: 60 },
  { label: '61-90 天', from: 61, to: 90 },
  { label: '91-180 天', from: 91, to: 180 },
  { label: '181 天以上', from: 181, to: null }
];
const OPEN_RATE_PER_MIN_DEFAULT = 60; // 密钥默认限流（次/分钟），供 routes-openapi 复用
const MAX_EXPORT_ROWS = 5000;         // 报表导出行数上限，供 routes-report 复用
// 月度快照与内存缓存共用同一个陈旧上限：快照比这更旧就退回实时聚合，
// 保证 trend 与 kpi.range 不会给出互相矛盾的数字（见 §10 R1 / R4）
const SNAPSHOT_MAX_AGE_MS = CACHE_TTL_MS;
const DAY_MS = 86400000;

// ================= 缓存（仅 dataScope='all' 生效）=================
const cache = new Map(); // cacheKey -> { at, payload }

/** 读缓存：refresh=1 直接重算；visIds 为 Set（v5 的 ALL/OWN/dept）时把「可见项目集」并入缓存键——
 *  项目增减即换键，不会 Serve 陈旧，从而让有 companyId 的账户也能吃上缓存（此前仅 visIds=null 的 legacy 全局才缓存）。 */
function withCache(key, refresh, visIds, compute) {
  const fp = visIds ? ('#' + Array.from(visIds).sort().join(',')) : '';
  const ck = key + fp;
  if (refresh) return { payload: compute(), cached: false };
  const hit = cache.get(ck);
  const now = Date.now();
  if (hit && (now - hit.at) < CACHE_TTL_MS) return { payload: hit.payload, cached: true };
  const payload = compute();
  cache.set(ck, { at: now, payload });
  return { payload, cached: false };
}

// ================= 通用小工具 =================
function today() { return dayOf(Date.now()); }
function ratioOf(part, total) { return total > 0 ? round2(part / total * 100) / 100 : 0; }
function pad2(n) { return String(n).padStart(2, '0'); }

/** 未核销余额（CNY）：决策 D3 之外的通用口径，amount<=0 视为 0 */
function balanceCny(b) {
  const amt = Number((b && b.amount) || 0);
  if (!(amt > 0)) return 0;
  const paid = Number((b && b.paidAmount) || 0);
  const cny = Number((b && b.cnyAmount) || 0);
  return round2(cny * (1 - Math.min(1, paid / amt)));
}

function collectProjects(visIds) {
  return Object.values(data.projects || {}).filter(p => p && !p.deleted && p.stage !== 'QUOTE' && (!visIds || visIds.has(p.id)));
}
function collectBills(visIds) {
  return Object.values(data.bills || {}).filter(b => b && !b.deleted && (!visIds || visIds.has(b.projectId)));
}
function collectWriteOffs(visIds) {
  return Object.values(data.writeOffs || {}).filter(w => w && !w.deleted && (!visIds || visIds.has(w.projectId)));
}
function statusNodesSorted() {
  return Object.values(data.statusNodes || {}).filter(n => n && !n.deleted).sort((a, b) => (a.sort || 0) - (b.sort || 0));
}
function statusCnOf(key) {
  const n = Object.values(data.statusNodes || {}).find(x => x && x.key === key && !x.deleted);
  return n ? n.cnName : (key || '');
}
function destPortOf(pid) {
  const s = (data.shipments || {})[pid];
  return (s && s.destPort) ? String(s.destPort) : '';
}
/** P2 同款：某往来单位未核销应收（CNY），用于信控预警 */
function arTotalOf(name) {
  let sum = 0;
  Object.values(data.bills || {}).forEach(b => {
    if (!b || b.deleted) return;
    if (b.direction !== 'AR') return;
    if (b.status === 'WRITEOFF') return;
    if ((b.partyName || '') !== name) return;
    sum += Number(b.cnyAmount || b.amount || 0);
  });
  return round2(sum);
}

// ================= 区间与校验 =================
/** 默认区间：当月 1 日往前推 11 个月 → 含当月共 12 个月桶（满足 G02「点数=12」） */
function defaultRange() {
  const d = new Date();
  let y = d.getFullYear(), m = d.getMonth() + 1; // 1–12
  m -= 11;
  while (m < 1) { m += 12; y -= 1; }
  return { from: y + '-' + pad2(m) + '-01', to: today() };
}
function resolveRange(q) {
  const def = defaultRange();
  const from = q && q.from !== undefined && q.from !== '' ? String(q.from) : def.from;
  const to = q && q.to !== undefined && q.to !== '' ? String(q.to) : def.to;
  if (!validDate(from) || !validDate(to)) throw httpError(400, 'invalid_date');
  if (from > to) throw httpError(400, 'invalid_date');
  return { from, to };
}
function inRange(dateStr, from, to) {
  const s = String(dateStr || '');
  return s >= from && s <= to; // YYYY-MM-DD 字典序即时间序
}
function limitOf(v, def) {
  if (v === undefined || v === null || v === '') return def;
  const n = parseInt(v, 10);
  if (!(n >= 1 && n <= 50)) throw httpError(400, 'invalid_limit');
  return n;
}

function monthLabels(from, to) {
  const out = [];
  let y = parseInt(from.slice(0, 4), 10), m = parseInt(from.slice(5, 7), 10);
  const ey = parseInt(to.slice(0, 4), 10), em = parseInt(to.slice(5, 7), 10);
  while (y < ey || (y === ey && m <= em)) {
    out.push(y + '-' + pad2(m));
    m += 1;
    if (m > 12) { m = 1; y += 1; }
  }
  return out;
}
function dayLabels(from, to) {
  const out = [];
  const d = new Date(from + 'T00:00:00');
  const end = new Date(to + 'T00:00:00');
  while (d.getTime() <= end.getTime()) { out.push(dayOf(d.getTime())); d.setDate(d.getDate() + 1); }
  return out;
}
function daysBetween(fromStr, toStr) {
  const a = new Date(String(fromStr) + 'T00:00:00').getTime();
  const b = new Date(String(toStr) + 'T00:00:00').getTime();
  return Math.floor((b - a) / DAY_MS);
}

// ================= 决策 D1：利润字段裁剪（唯一出口）=================
/** 当前用户能否看到利润类字段。
 *  2026-11-30：口径与 auth.adminOnly / 前端 isCompanyAdmin 对齐——公司主账户(isMain)
 *  与平台超管(role=ADMIN)都可见，子账户不可见。历史上这里只认 role==='ADMIN'，
 *  导致注册主账户(FORWARDER+isMain)在「数据服务」看到「无权限查看」。 */
function canSeeProfit(user) {
  if (!user) return false;
  // 公司主账户（isMain）与平台超管（role=ADMIN）均可见；租户子账户不可见。
  // 租户提子账号为 ADMIN 的提权漏洞已在 routes-system.js 用 platform_admin_forbidden 堵住，
  // 这里保留 role==='ADMIN' 以兼容平台超管与历史种子账号。
  return !PROFIT_ADMIN_ONLY || user.role === 'ADMIN' || user.isMain === true;
}
/** 利润值出口：无权限一律显式 null（不是 0、不是省略字段）。报表 R1 的 profitCny 也走这里 */
function profitOrNull(value, user) { return canSeeProfit(user) ? value : null; }
function clonePayload(o) { return JSON.parse(JSON.stringify(o)); }

// ================= KPI =================
function buildKpi(bills, projects, writeOffs, from, to) {
  let arTotal = 0, arBalance = 0, apTotal = 0, apBalance = 0, overdueTotal = 0, overdueCount = 0;
  const td = today();
  bills.forEach(b => {
    if (b.direction === 'AR') {
      arTotal += Number(b.cnyAmount || 0);
      const bal = balanceCny(b);
      arBalance += bal;
      // 决策 D3：有 dueDate 用 dueDate，没有则退化为账单创建日（不强制、不改 P1 冻结契约）
      if (b.dueDate && String(b.dueDate) < td && bal > 0) { overdueTotal += bal; overdueCount += 1; }
    } else if (b.direction === 'AP') {
      apTotal += Number(b.cnyAmount || 0);
      apBalance += balanceCny(b);
    }
  });
  arTotal = round2(arTotal); apTotal = round2(apTotal);
  arBalance = round2(arBalance); apBalance = round2(apBalance);
  // 差额口径：arReceived = arTotal − arBalance，保证三者自洽（与 P1 /api/finance/summary 核销累加口径不同）
  const arReceived = round2(arTotal - arBalance);
  const apPaid = round2(apTotal - apBalance);
  const grossProfit = round2(arTotal - apTotal);
  const profitMargin = arTotal > 0 ? round2(grossProfit / arTotal * 100) / 100 : 0;

  // 平均结单天数
  const closed = projects.filter(p => p.statusKey === 'CLOSED');
  let closeSum = 0;
  closed.forEach(p => { closeSum += (Number(p.statusAt || 0) - Number(p.createdAt || 0)) / DAY_MS; });
  const avgCloseDays = closed.length ? round2(closeSum / closed.length) : 0;

  // 平均回款天数：已核销 AR 账单（最后核销 settledAt − 账单 createdAt）
  const wosByBill = {};
  writeOffs.forEach(w => {
    if (!w.billId) return;
    if (!wosByBill[w.billId] || String(w.settledAt || '') > String(wosByBill[w.billId].settledAt || '')) wosByBill[w.billId] = w;
  });
  let recSum = 0, recN = 0;
  bills.forEach(b => {
    if (b.direction !== 'AR' || b.status !== 'WRITEOFF') return;
    const w = wosByBill[b.id];
    if (!w || !w.settledAt) return;
    recSum += (new Date(String(w.settledAt) + 'T00:00:00').getTime() - Number(b.createdAt || 0)) / DAY_MS;
    recN += 1;
  });
  const avgReceiptDays = recN ? round2(recSum / recN) : 0;

  // 区间段
  const ordersIn = projects.filter(p => inRange(dayOf(p.createdAt), from, to));
  const closedCount = ordersIn.filter(p => p.statusKey === 'CLOSED').length;
  const inTransitCount = ordersIn.length - closedCount;
  const billCount = bills.filter(b => inRange(dayOf(b.createdAt), from, to)).length;

  return {
    snapshot: {
      arTotal, arReceived, arBalance,
      apTotal, apPaid, apBalance,
      grossProfit, profitMargin,
      overdueTotal: round2(overdueTotal), overdueCount,
      avgCloseDays, avgReceiptDays
    },
    range: {
      orderCount: ordersIn.length, closedCount, inTransitCount,
      closeRate: ordersIn.length > 0 ? round2(closedCount / ordersIn.length * 100) / 100 : 0,
      billCount
    }
  };
}

// ================= 趋势 =================
function buildTrend(labels, granularity, bills, projects, visIds) {
  const n = labels.length;
  const idx = new Map(); labels.forEach((l, i) => idx.set(l, i));
  const arLive = new Array(n).fill(0), apLive = new Array(n).fill(0), ordersLive = new Array(n).fill(0);
  const keyOf = ts => (granularity === 'MONTH' ? dayOf(ts).slice(0, 7) : dayOf(ts));
  bills.forEach(b => {
    const i = idx.get(keyOf(b.createdAt));
    if (i === undefined) return;
    if (b.direction === 'AR') arLive[i] += Number(b.cnyAmount || 0);
    else if (b.direction === 'AP') apLive[i] += Number(b.cnyAmount || 0);
  });
  projects.forEach(p => {
    const i = idx.get(keyOf(p.createdAt));
    if (i === undefined) return;
    ordersLive[i] += 1;
  });
  // 历史月优先读 dashCache 快照（§10 R1 缓解②）；仅全量范围 + MONTH 粒度 + 快照未超过陈旧上限
  if (granularity === 'MONTH' && !visIds) {
    const now = Date.now();
    labels.forEach((l, i) => {
      const s = (data.dashCache || {})['monthly:' + l];
      if (!s || !s.payload) return;
      if ((now - Number(s.computedAt || 0)) >= SNAPSHOT_MAX_AGE_MS) return;
      arLive[i] = Number(s.payload.arCny) || 0;
      apLive[i] = Number(s.payload.apCny) || 0;
      ordersLive[i] = Number(s.payload.orderCount) || 0;
    });
  }
  const ar = [], ap = [], profit = [];
  for (let i = 0; i < n; i++) {
    ar.push(round2(arLive[i]));
    ap.push(round2(apLive[i]));
    profit.push(round2(arLive[i] - apLive[i]));
  }
  return { labels: labels.slice(), ar, ap, profit, orders: ordersLive.slice() };
}

// ================= 订单状态分布 =================
function buildStatusFunnel(projects) {
  const now = Date.now();
  const nodes = statusNodesSorted();
  const buckets = [];
  const byKey = {};
  nodes.forEach(nd => {
    const b = { key: nd.key, cnName: nd.cnName || nd.key, enName: nd.enName || nd.key, count: 0, avgDays: 0, sort: nd.sort || 0, _sum: 0 };
    byKey[nd.key] = b; buckets.push(b);
  });
  // 兜底：状态机里没有的 statusKey 也要落桶，保证 count 之和 = 可见未删订单总数（G03）
  projects.forEach(p => {
    const k = p.statusKey || '';
    let b = byKey[k];
    if (!b) {
      b = { key: k, cnName: k || '未指定', enName: k || 'Unspecified', count: 0, avgDays: 0, sort: 999, _sum: 0 };
      byKey[k] = b; buckets.push(b);
    }
    b.count += 1;
    b._sum += (now - Number(p.statusAt || p.createdAt || now)) / DAY_MS;
  });
  buckets.forEach(b => {
    b.avgDays = b.count > 0 ? round2(b._sum / b.count) : 0;
    delete b._sum;
  });
  return buckets.sort((a, b) => (a.sort || 0) - (b.sort || 0) || (b.count - a.count));
}

// ================= 账龄 =================
/** 原币未核销余额（与 balanceCny 同构，但保留原始币种金额，用于账龄按币别拆分） */
function balanceOf(b) {
  const amt = Number((b && b.amount) || 0);
  if (!(amt > 0)) return 0;
  const paid = Number((b && b.paidAmount) || 0);
  return round2(amt * (1 - Math.min(1, paid / amt)));
}
/** 把一笔余额累加进「按币种」Map：cur -> { amount(原币), cny, count }。
 *  空币种按 CNY 计入，保证币别构成覆盖全部 CNY 合计（不会出现「合计对不上」的差额）。 */
function accCur(map, cur, amount, cny) {
  const k = cur || 'CNY';
  const e = map[k] || (map[k] = { amount: 0, cny: 0, count: 0 });
  e.amount += amount; e.cny += cny; e.count += 1;
}
function buildAging(direction, bills, asOf) {
  const buckets = AGING_BUCKETS.map(b => ({
    label: b.label, from: b.from, to: b.to, count: 0, cny: 0, ratio: 0,
    byCurrency: {} // cur -> { amount(原币), cny, count }
  }));
  let totalCny = 0, totalCount = 0;
  const curTotals = {}; // cur -> { amount, cny, count }
  const asOfMs = new Date(String(asOf) + 'T00:00:00').getTime();
  bills.forEach(b => {
    if (b.direction !== direction) return;
    const bal = balanceCny(b);
    if (!(bal > 0)) return;
    const orig = balanceOf(b); // 原币未核销余额
    const cur = String(b.currency || 'CNY');
    // 决策 D3：无 dueDate 退化为账单创建日
    const base = b.dueDate ? String(b.dueDate) : dayOf(b.createdAt);
    const ageDays = Math.floor((asOfMs - new Date(base + 'T00:00:00').getTime()) / DAY_MS);
    // ageDays < 0（未到期）归入第一桶；最后一桶 to=null 兜住 181 天以上
    let bi = 0;
    for (let i = 0; i < AGING_BUCKETS.length; i++) {
      const bk = AGING_BUCKETS[i];
      if (ageDays >= bk.from && (bk.to === null || ageDays <= bk.to)) { bi = i; break; }
    }
    const bucket = buckets[bi];
    bucket.cny += bal; bucket.count += 1;
    accCur(bucket.byCurrency, cur, orig, bal);
    totalCny += bal; totalCount += 1;
    accCur(curTotals, cur, orig, bal);
  });
  buckets.forEach(b2 => {
    b2.cny = round2(b2.cny);
    b2.ratio = ratioOf(b2.cny, totalCny);
    Object.keys(b2.byCurrency).forEach(c => {
      b2.byCurrency[c].amount = round2(b2.byCurrency[c].amount);
      b2.byCurrency[c].cny = round2(b2.byCurrency[c].cny);
    });
  });
  const byCurrency = {};
  Object.keys(curTotals).forEach(c => {
    byCurrency[c] = { amount: round2(curTotals[c].amount), cny: round2(curTotals[c].cny), count: curTotals[c].count };
  });
  return { direction, asOf, buckets, total: { count: totalCount, cny: round2(totalCny) }, byCurrency };
}

// ================= TOP 榜 =================
/** P4-2 / 决策 D7：CUSTOMER 维度按订单归属归集的键构造函数。
 *  入参必须是「已按数据范围（visibleProjectIds）过滤过的 projects」—— 与 collectProjects 同源，
 *  不能用全局 data.projects，否则不可见订单的客户名会漏进响应（越权）。
 *  aggregate()（S2 的 CUSTOMER 维度）与 overview() 的 buildTop（S1 TOP 客户卡）共用这一个构造函数，
 *  从机制上保证 S1 与 S2 是同一套键空间 —— 曾因两处各写各的导致「点 TOP 客户行下钻得到空表」。 */
function customerNameResolver(projects) {
  const projById = new Map();
  projects.forEach(p => { if (p && p.id != null) projById.set(p.id, p); });
  return pid => {
    const p = projById.get(pid);
    return (p && String(p.customerName || '').trim()) || '未指定';
  };
}
function buildTop(direction, bills, limit, customerNameOf) {
  const map = new Map();
  bills.forEach(b => {
    if (b.direction !== direction) return;
    // AR（TOP 客户）按订单归属取客户名，与 S2 的 CUSTOMER 维度同一套键空间（P4-2 / D7）：
    // 现实里「订单客户名 ≠ 账单对方名」是常态（建单用简称、开票用全称），若这里仍用 partyName，
    // 用户点 S1 的行、拿它的 key 去 S2 下钻会匹配落空、得到一张空表（team-lead 实测复现）。
    // AP（TOP 供应商）仍按 partyName —— 与 S2 的 SUPPLIER 维度一致，一行不动。
    const k = direction === 'AR' && customerNameOf ? customerNameOf(b.projectId)
      : (String(b.partyName || '').trim() || '未指定');
    let r = map.get(k);
    if (!r) { r = { key: k, label: k, cny: 0, amount: 0, currency: '', orderCount: 0, billCount: 0, share: 0, _cur: {}, _p: new Set(), _b: new Set() }; map.set(k, r); }
    r.cny += Number(b.cnyAmount || 0);
    const cur = String(b.currency || '');
    r._cur[cur] = (r._cur[cur] || 0) + Number(b.amount || 0);
    r._p.add(b.projectId); r._b.add(b.id);
  });
  // 主币种：原币合计最大的那个（跨币种时前端只展示 cny）
  let sum = 0;
  map.forEach(r => {
    let bestCur = '', bestAmt = -1;
    Object.keys(r._cur).forEach(c => { if (r._cur[c] > bestAmt) { bestAmt = r._cur[c]; bestCur = c; } });
    r.currency = bestCur; r.amount = round2(bestAmt > 0 ? bestAmt : 0);
    r.orderCount = r._p.size; r.billCount = r._b.size;
    r.cny = round2(r.cny); sum += r.cny;
  });
  const rows = Array.from(map.values()).sort((a, b) => b.cny - a.cny || String(a.key).localeCompare(String(b.key)));
  rows.forEach(r => { r.share = ratioOf(r.cny, sum); delete r._cur; delete r._p; delete r._b; });
  return rows.slice(0, limit);
}

// ================= 服务类型分布 =================
function buildServiceTypes(projects) {
  const map = new Map();
  let total = 0;
  projects.forEach(p => {
    const arr = Array.isArray(p.serviceTypes) ? p.serviceTypes.filter(s => typeof s === 'string' && s) : [];
    if (arr.length === 0) {
      const k = '未指定';
      const r = map.get(k) || { key: k, label: k, orderCount: 0, share: 0 };
      r.orderCount += 1; map.set(k, r); total += 1;
      return;
    }
    arr.forEach(s => { // 一单多类型各计一次
      const r = map.get(s) || { key: s, label: s, orderCount: 0, share: 0 };
      r.orderCount += 1; map.set(s, r); total += 1;
    });
  });
  const rows = Array.from(map.values()).sort((a, b) => b.orderCount - a.orderCount || String(a.key).localeCompare(String(b.key)));
  rows.forEach(r => { r.share = ratioOf(r.orderCount, total); });
  return rows;
}

// ================= 预警（§5.2.4）=================
function buildAlerts(bills, projects, limit) {
  const td = today();
  const out = [];
  const money = v => String(round2(v));

  // AR_OVERDUE / AR_UNINVOICED
  bills.forEach(b => {
    if (b.direction !== 'AR') return;
    const bal = balanceCny(b);
    const p = (data.projects || {})[b.projectId] || {};
    const ref = { billId: b.id, billNo: b.billNo || '', projectId: b.projectId || '', orderNo: p.orderNo || '' };
    if (b.dueDate && String(b.dueDate) < td && bal > 0) {
      const days = daysBetween(String(b.dueDate), td);
      out.push({ type: 'AR_OVERDUE', level: 'red', title: '应收逾期',
        detail: '账单 ' + (b.billNo || '') + ' 已逾期 ' + days + ' 天，未收 ¥' + money(bal),
        ref, at: new Date(String(b.dueDate) + 'T00:00:00').getTime() });
      return;
    }
    if (b.status === 'UNINVOICED') {
      const days = daysBetween(dayOf(b.createdAt), td);
      if (days > UNINVOICED_ALERT_DAYS) {
        out.push({ type: 'AR_UNINVOICED', level: 'amber', title: '长期未开票',
          detail: '账单 ' + (b.billNo || '') + ' 已生成 ' + days + ' 天仍未开票',
          ref, at: Number(b.createdAt || 0) });
      }
    }
  });

  // CREDIT_OVER / CREDIT_NEAR
  Object.values(data.contacts || {}).forEach(c => {
    if (!c || c.deleted) return;
    const limitAmt = Number(c.creditLimit || 0);
    if (!(limitAmt > 0)) return;
    const name = c.name || c.company || '';
    const ar = arTotalOf(name);
    if (ar > limitAmt) {
      out.push({ type: 'CREDIT_OVER', level: 'red', title: '信控超限',
        detail: name + ' 应收 ¥' + money(ar) + ' 超出信用额度 ¥' + money(limitAmt) + '（' + money(ar / limitAmt * 100) + '%）',
        ref: { partnerId: c.id }, at: Date.now() });
    } else if (ar / limitAmt >= CREDIT_WARN_RATIO) {
      out.push({ type: 'CREDIT_NEAR', level: 'amber', title: '信控临界',
        detail: name + ' 信用额度已用 ' + money(ar / limitAmt * 100) + '%，接近上限',
        ref: { partnerId: c.id }, at: Date.now() });
    }
  });

  // INTEGRATION_DEGRADED
  Object.values(data.integrations || {}).forEach(cfg => {
    if (!cfg || !cfg.enabled || cfg.mode !== 'real') return;
    const logs = Object.values(data.integrationLogs || {}).filter(l => l && l.key === cfg.key).sort((a, b) => (b.at || 0) - (a.at || 0));
    if (logs.length && logs[0].degraded) {
      out.push({ type: 'INTEGRATION_DEGRADED', level: 'amber', title: '集成降级',
        detail: (cfg.name || cfg.key) + ' 真实接口调用降级，当前返回演示数据',
        ref: { key: cfg.key }, at: logs[0].at || Date.now() });
    }
  });

  // ORDER_STUCK
  projects.forEach(p => {
    if (p.statusKey === 'CLOSED') return;
    const at = Number(p.statusAt || p.createdAt || 0);
    const days = Math.floor((Date.now() - at) / DAY_MS);
    if (days > ORDER_STUCK_DAYS) {
      out.push({ type: 'ORDER_STUCK', level: 'amber', title: '订单卡单',
        detail: '订单 ' + (p.orderNo || '') + ' 停留在「' + statusCnOf(p.statusKey) + '」已 ' + days + ' 天',
        ref: { projectId: p.id, orderNo: p.orderNo || '' }, at });
    }
  });

  out.sort((a, b) => (a.level === b.level ? 0 : (a.level === 'red' ? -1 : 1)) || (b.at || 0) - (a.at || 0));
  return out.slice(0, limit);
}

// ================= S1 出口 =================
/**
 * GET /api/stats/overview
 * 裁剪发生在读缓存之后：缓存里始终是全量（含 profit），出口按角色 clone 后替换（决策 D1）
 */
function overview(user, q) {
  q = q || {};
  let visIds = visibleProjectIds(user);
  const range = resolveRange(q);

  // projectId：只看单个订单，仍需可见且未删，否则 403 forbidden
  if (q.projectId !== undefined && q.projectId !== '') {
    const pid = String(q.projectId);
    const p = (data.projects || {})[pid];
    if (!p || p.deleted || (visIds && !visIds.has(pid))) throw httpError(403, 'forbidden');
    visIds = new Set([pid]);
  }

  const granularity = q.trendGranularity === undefined || q.trendGranularity === '' ? 'MONTH' : String(q.trendGranularity).toUpperCase();
  if (granularity !== 'MONTH' && granularity !== 'DAY') throw httpError(400, 'invalid_granularity');
  if (granularity === 'DAY' && daysBetween(range.from, range.to) + 1 > 92) throw httpError(400, 'invalid_granularity');
  const direction = q.agingDirection === undefined || q.agingDirection === '' ? 'AR' : String(q.agingDirection).toUpperCase();
  if (direction !== 'AR' && direction !== 'AP') throw httpError(400, 'invalid_direction');
  const topLimit = limitOf(q.topLimit, 10);
  const alertLimit = limitOf(q.alertLimit, 8);
  const refresh = String(q.refresh || '0') === '1';

  const labels = granularity === 'MONTH' ? monthLabels(range.from, range.to) : dayLabels(range.from, range.to);
  const cacheKey = ['ov', range.from, range.to, q.projectId || '', granularity, direction, topLimit, alertLimit].join('|');

  const { payload, cached } = withCache(cacheKey, refresh, visIds, () => {
    const projects = collectProjects(visIds);
    const bills = collectBills(visIds);
    const writeOffs = collectWriteOffs(visIds);
    return {
      range: { from: range.from, to: range.to, granularity },
      kpi: buildKpi(bills, projects, writeOffs, range.from, range.to),
      trend: buildTrend(labels, granularity, bills, projects, visIds),
      statusFunnel: buildStatusFunnel(projects),
      aging: buildAging(direction, bills, range.to),
      topCustomers: buildTop('AR', bills, topLimit, customerNameResolver(projects)),
      topSuppliers: buildTop('AP', bills, topLimit),
      serviceTypes: buildServiceTypes(projects),
      alerts: buildAlerts(bills, projects, alertLimit),
      generatedAt: 0
    };
  });

  const out = clonePayload(payload);
  out.generatedAt = Date.now();
  out.cached = cached;
  if (!canSeeProfit(user)) {
    out.kpi.snapshot.grossProfit = null;
    out.kpi.snapshot.profitMargin = null;
    out.trend.profit = out.trend.profit.map(() => null); // 长度不变
  }
  return out;
}

// ================= S2 出口 =================
const DIMS = ['CUSTOMER', 'SUPPLIER', 'SERVICE_TYPE', 'CURRENCY', 'MONTH', 'ORDER', 'PORT'];
const METRICS = ['AR', 'AP', 'PROFIT', 'ORDERS', 'RECEIPT', 'PAYMENT'];
const DIM_METRIC = {
  // P4-2 / 决策 D7（2026-10-17）：CUSTOMER 维度改为按订单归属归集 —— key = projects[bill.projectId].customerName || '未指定'，
// AR 与 AP 都用这个 key（见 aggregate() 内 customerNameOf）。一单只有一个客户、一笔账单只属一个订单，
// 每笔账单必然落进恰好一个客户行，重复计数在结构上不可能发生，「各客户毛利之和 === S1.grossProfit」自动成立，
// 因此 PROFIT 重新开放（D-02 的契约层关闭自此解除，site-spec-v3-delta §5.2 矩阵）。
// SUPPLIER 仍按账单 partyName 单边归集 AP（AR/AP 两个命名空间对不上的问题依旧），继续不开放 PROFIT。
CUSTOMER: ['AR', 'PROFIT', 'ORDERS', 'RECEIPT'],
  SUPPLIER: ['AP', 'PAYMENT'],
  SERVICE_TYPE: ['ORDERS'],
  CURRENCY: ['AR', 'AP', 'RECEIPT', 'PAYMENT'],
  MONTH: ['AR', 'AP', 'PROFIT', 'ORDERS', 'RECEIPT', 'PAYMENT'],
  ORDER: ['AR', 'AP', 'PROFIT', 'ORDERS', 'RECEIPT', 'PAYMENT'],
  PORT: ['AR', 'PROFIT', 'ORDERS']
};

function newRow(key, label) {
  return {
    key, label, cny: 0, amount: 0, currency: '', orderCount: 0, billCount: 0, share: 0,
    // 金额按「指标口径」分桶累计：否则 AR 指标会把 AP 的原币金额也算进 amount，出现 cny 与 amount 对不上
    _ar: 0, _ap: 0, _rec: 0, _pay: 0,
    _curAr: {}, _curAp: {}, _curRec: {}, _curPay: {},
    _p: new Set(), _b: new Set()
  };
}
function addCur(bucket, cur, amt) {
  const c = String(cur || '');
  bucket[c] = (bucket[c] || 0) + Number(amt || 0);
}
/** 取主币种：原币合计最大的那个（PROFIT 按对冲后的绝对值取） */
function pickCurrency(bucket) {
  let bestCur = '', best = 0;
  Object.keys(bucket).forEach(c => {
    const v = Math.abs(bucket[c]);
    if (v > best) { best = v; bestCur = c; }
  });
  return { currency: bestCur, amount: round2(bucket[bestCur] || 0) };
}
function rowOf(map, key, label) {
  let r = map.get(key);
  if (!r) { r = newRow(key, label === undefined ? key : label); map.set(key, r); }
  return r;
}
function finalizeRows(map, metric) {
  let sumCny = 0;
  const rows = Array.from(map.values());
  rows.forEach(r => {
    let cny = 0;
    if (metric === 'AR') cny = r._ar;
    else if (metric === 'AP') cny = r._ap;
    else if (metric === 'PROFIT') cny = r._ar - r._ap;
    else if (metric === 'RECEIPT') cny = r._rec;
    else if (metric === 'PAYMENT') cny = r._pay;
    r.cny = round2(cny);
    if (metric === 'ORDERS') { r.cny = 0; r.amount = 0; r.currency = ''; }
    else {
      let bucket;
      if (metric === 'AR') bucket = r._curAr;
      else if (metric === 'AP') bucket = r._curAp;
      else if (metric === 'RECEIPT') bucket = r._curRec;
      else if (metric === 'PAYMENT') bucket = r._curPay;
      else { // PROFIT：同币种 AR − AP 对冲后取主币种
        bucket = {};
        Object.keys(r._curAr).forEach(c => { bucket[c] = (bucket[c] || 0) + r._curAr[c]; });
        Object.keys(r._curAp).forEach(c => { bucket[c] = (bucket[c] || 0) - r._curAp[c]; });
      }
      const pk = pickCurrency(bucket);
      r.currency = pk.currency; r.amount = pk.amount;
    }
    r.orderCount = r._p.size; r.billCount = r._b.size;
    sumCny += r.cny;
  });
  rows.forEach(r => {
    r.share = ratioOf(r.cny, sumCny);
    delete r._ar; delete r._ap; delete r._rec; delete r._pay;
    delete r._curAr; delete r._curAp; delete r._curRec; delete r._curPay;
    delete r._p; delete r._b;
  });
  const byCount = metric === 'ORDERS';
  rows.sort((a, b) => (byCount ? (b.orderCount - a.orderCount) : (b.cny - a.cny)) || String(a.key).localeCompare(String(b.key)));
  const total = {
    cny: round2(rows.reduce((s, r) => s + r.cny, 0)),
    amount: round2(rows.reduce((s, r) => s + Number(r.amount || 0), 0)),
    orderCount: rows.reduce((s, r) => s + r.orderCount, 0),
    billCount: rows.reduce((s, r) => s + r.billCount, 0)
  };
  return { rows, total };
}

/** 按维度归集：bill → 行；project → 行（ORDER/SERVICE_TYPE/MONTH 需要） */
function aggregate(dim, metric, bills, projects, writeOffs, from, to) {
  const map = new Map();
  // P4-2 / 决策 D7：CUSTOMER 维度按订单归属归集，不再按账单 partyName。
  // 键构造函数提为模块级 customerNameResolver()，与 S1 的 buildTop 共用同一个映射来源
  // （都是入参里已按 visibleProjectIds 过滤的 projects），从机制上杜绝两处键空间漂移。
  const customerNameOf = customerNameResolver(projects);
  const keyOfBill = b => {
    if (dim === 'CUSTOMER') return customerNameOf(b.projectId); // AR/AP 都收：一单一客户，账单必落进恰好一个客户行
    if (dim === 'SUPPLIER') return b.direction === 'AP' ? (String(b.partyName || '').trim() || '未指定') : null;
    if (dim === 'CURRENCY') return String(b.currency || '未指定');
    if (dim === 'MONTH') return dayOf(b.createdAt).slice(0, 7);
    if (dim === 'ORDER') return b.projectId || '未指定';
    if (dim === 'PORT') return destPortOf(b.projectId) || '未填写';
    return null;
  };
  const keyOfProject = p => {
    if (dim === 'ORDER') return p.id;
    if (dim === 'MONTH') return dayOf(p.createdAt).slice(0, 7);
    if (dim === 'PORT') return destPortOf(p.id) || '未填写';
    return null;
  };
  const labelOfProject = p => {
    if (dim === 'ORDER') return (p.orderNo || p.name || p.id);
    return null;
  };

  // 账单（AR/AP/PROFIT）
  bills.forEach(b => {
    if (!inRange(dayOf(b.createdAt), from, to)) return;
    const k = keyOfBill(b);
    if (k === null) return;
    const r = rowOf(map, k, dim === 'ORDER' ? (((data.projects || {})[b.projectId] || {}).orderNo || ((data.projects || {})[b.projectId] || {}).name || k) : k);
    if (b.direction === 'AR') { r._ar += Number(b.cnyAmount || 0); addCur(r._curAr, b.currency, b.amount); }
    else if (b.direction === 'AP') { r._ap += Number(b.cnyAmount || 0); addCur(r._curAp, b.currency, b.amount); }
    r._p.add(b.projectId); r._b.add(b.id);
  });

  // 订单（ORDERS 计数；同时给 MONTH/ORDER/PORT 补上没有账单的行）
  projects.forEach(p => {
    if (!inRange(dayOf(p.createdAt), from, to)) return;
    if (dim === 'SERVICE_TYPE') {
      const arr = Array.isArray(p.serviceTypes) ? p.serviceTypes.filter(s => typeof s === 'string' && s) : [];
      if (arr.length === 0) { const r = rowOf(map, '未指定'); r._p.add(p.id); return; }
      arr.forEach(s => { const r = rowOf(map, s); r._p.add(p.id); });
      return;
    }
    const k = keyOfProject(p);
    if (k === null) return;
    const r = rowOf(map, k, labelOfProject(p));
    r._p.add(p.id);
  });

  // 核销（RECEIPT/PAYMENT），按 settledAt 落区间
  if (metric === 'RECEIPT' || metric === 'PAYMENT') {
    writeOffs.forEach(w => {
      if (!inRange(String(w.settledAt || ''), from, to)) return;
      const bill = (data.bills || {})[w.billId];
      if (!bill) return;
      let k = null;
      // CUSTOMER 的 RECEIPT 与账单侧同键（D7）：核销挂在账单下，账单挂在订单下，订单只有一个客户名
      if (dim === 'CUSTOMER') k = customerNameOf(w.projectId != null && w.projectId !== '' ? w.projectId : bill.projectId);
      else if (dim === 'SUPPLIER') k = bill.direction === 'AP' ? (String(bill.partyName || '').trim() || '未指定') : null;
      else if (dim === 'CURRENCY') k = String(w.currency || '未指定');
      else if (dim === 'MONTH') k = String(w.settledAt || '').slice(0, 7);
      else if (dim === 'ORDER') k = w.projectId || '未指定';
      else if (dim === 'PORT') k = destPortOf(w.projectId) || '未填写';
      if (k === null) return;
      const r = rowOf(map, k, dim === 'ORDER' ? (((data.projects || {})[w.projectId] || {}).orderNo || k) : k);
      if (w.direction === 'AR' || w.type === 'RECEIPT') { r._rec += Number(w.cnyAmount || 0); addCur(r._curRec, w.currency, w.amount); }
      else { r._pay += Number(w.cnyAmount || 0); addCur(r._curPay, w.currency, w.amount); }
      r._p.add(w.projectId);
    });
  }

  // SERVICE_TYPE 的 billCount：把区间内账单按其订单的服务类型摊进去
  if (dim === 'SERVICE_TYPE') {
    bills.forEach(b => {
      if (!inRange(dayOf(b.createdAt), from, to)) return;
      const p = (data.projects || {})[b.projectId];
      const arr = (p && Array.isArray(p.serviceTypes)) ? p.serviceTypes.filter(s => typeof s === 'string' && s) : [];
      if (arr.length === 0) { const r = map.get('未指定'); if (r) r._b.add(b.id); return; }
      arr.forEach(s => { const r = map.get(s); if (r) r._b.add(b.id); });
    });
  }
  return map;
}

/**
 * GET /api/stats/detail
 * dim × metric 矩阵；metric=PROFIT 且非管理员时金额列置显式 null（决策 D1）
 */
function detail(user, q) {
  q = q || {};
  const dim = String(q.dim || '').toUpperCase();
  if (!dim) throw httpError(400, 'invalid_dim');
  if (DIMS.indexOf(dim) < 0) throw httpError(400, 'invalid_dim');
  const metric = String(q.metric || 'AR').toUpperCase();
  if (METRICS.indexOf(metric) < 0) throw httpError(400, 'invalid_metric');
  if (DIM_METRIC[dim].indexOf(metric) < 0) throw httpError(400, 'invalid_dim_metric');
  const range = resolveRange(q);

  if (q.page !== undefined && q.page !== '' && !(parseInt(q.page, 10) >= 1)) throw httpError(400, 'invalid_page');
  if (q.pageSize !== undefined && q.pageSize !== '') {
    const ps = parseInt(q.pageSize, 10);
    if (!(ps >= 1 && ps <= 100)) throw httpError(400, 'invalid_page');
  }
  const { page, pageSize } = parsePage(q);

  const visIds = visibleProjectIds(user);
  const projects = collectProjects(visIds);
  const bills = collectBills(visIds);
  const writeOffs = collectWriteOffs(visIds);

  const map = aggregate(dim, metric, bills, projects, writeOffs, range.from, range.to);

  // keyword：仅 CUSTOMER / SUPPLIER / ORDER 生效，匹配 label（不区分大小写）
  if (q.keyword !== undefined && q.keyword !== '' && (dim === 'CUSTOMER' || dim === 'SUPPLIER' || dim === 'ORDER')) {
    const kw = String(q.keyword).toLowerCase();
    Array.from(map.keys()).forEach(k => {
      const r = map.get(k);
      if (String(r.label || '').toLowerCase().indexOf(kw) < 0) map.delete(k);
    });
  }

  const { rows, total } = finalizeRows(map, metric);
  const totalRows = rows.length;
  const slice = rows.slice((page - 1) * pageSize, page * pageSize);

  const out = { dim, metric, rows: clonePayload(slice), total: clonePayload(total), totalRows, page, pageSize, generatedAt: Date.now() };
  if (metric === 'PROFIT' && !canSeeProfit(user)) {
    out.rows.forEach(r => { r.cny = null; r.amount = null; r.share = null; });
    out.total.cny = null; out.total.amount = null;
  }
  return out;
}

// ================= S3 月度快照 =================
function monthsBack(n) {
  const out = [];
  const d = new Date();
  let y = d.getFullYear(), m = d.getMonth() + 1;
  for (let i = 0; i < n; i++) {
    out.push(y + '-' + pad2(m));
    m -= 1;
    if (m < 1) { m = 12; y -= 1; }
  }
  return out;
}
/** 单月聚合（全公司口径，快照不按数据范围切分） */
function monthAgg(month) {
  let arCny = 0, apCny = 0, orderCount = 0, billCount = 0;
  Object.values(data.bills || {}).forEach(b => {
    if (!b || b.deleted) return;
    if (dayOf(b.createdAt).slice(0, 7) !== month) return;
    billCount += 1;
    if (b.direction === 'AR') arCny += Number(b.cnyAmount || 0);
    else if (b.direction === 'AP') apCny += Number(b.cnyAmount || 0);
  });
  Object.values(data.projects || {}).forEach(p => {
    if (!p || p.deleted) return;
    if (dayOf(p.createdAt).slice(0, 7) === month) orderCount += 1;
  });
  return { arCny: round2(arCny), apCny: round2(apCny), profit: round2(arCny - apCny), orderCount, billCount };
}

/**
 * POST /api/stats/refresh-cache
 * 落盘时照常写入 profit（§6.4）：快照是缓存不是对外响应，裁剪只在读取出口做
 */
function refreshCache(user, body) {
  body = body || {};
  let months = 12;
  if (body.months !== undefined && body.months !== null && body.months !== '') {
    months = parseInt(body.months, 10);
    if (!(months >= 1 && months <= 36)) throw httpError(400, 'invalid_months');
  }
  const start = Date.now();
  if (!data.dashCache) data.dashCache = {};
  const keys = [];
  monthsBack(months).forEach(month => {
    const key = 'monthly:' + month;
    data.dashCache[key] = { key, month, payload: monthAgg(month), computedAt: Date.now() };
    keys.push(key);
  });
  const all = Object.values(data.dashCache);
  if (all.length > 36) {
    all.sort((a, b) => String(a.month || '').localeCompare(String(b.month || '')));
    const excess = all.length - 36;
    for (let i = 0; i < excess; i++) delete data.dashCache[all[i].key];
  }
  persist();
  logOp(user, { action: 'UPDATE', entity: 'DASH_CACHE', entityId: 'monthly', summary: '重算月度统计快照（' + months + ' 个月）' });
  persist();
  // 快照变了，内存缓存立即失效，避免读到刷新前的旧数
  cache.clear();
  return { ok: true, keys, elapsedMs: Date.now() - start };
}

module.exports = {
  overview, detail, refreshCache,
  // 供报表中心 / 其它模块复用的单一裁剪出口（决策 D1：不得在别处重复判断）
  canSeeProfit, profitOrNull,
  balanceCny, balanceOf, buildAging, arTotalOf,
  AGING_BUCKETS, MAX_EXPORT_ROWS, OPEN_RATE_PER_MIN_DEFAULT,
  PROFIT_ADMIN_ONLY, CACHE_TTL_MS, UNINVOICED_ALERT_DAYS, OVERDUE_UNINVOICED_DAYS,
  ORDER_STUCK_DAYS, CREDIT_WARN_RATIO
};
