'use strict';
// 专精矩阵 Specialization · 只读聚合（P7）
// --------------------------------------------------------------------------
// 解决货主最大痛点：找不到"懂自己这批货"的货代。现有 TrustScore 只有公司级
// 6 维单总分，没有「货类 × 航线 × 箱型」的专精维度。本模块把每家公司做过的
// 订单，按 (cargoType|origin|destPort|containerType) 切成"专精格"，逐格累计
// 票数并算三项专精指标（报价命中率 / 准点率 / 零事故率）。
//
// 铁律（继承 TrustScore 的"样本不足不给分"哲学）：
//   某格 shipmentCount < 5 票 → 三项指标全为 null 且 scoreStatus='insufficient_data'，
//   绝不硬排、绝不编造分数。
//
// 数据来源（全部只读：绝不调用 persist()，绝不写 data）：
//   store.projects（ownerId → 公司，状态机 statusKey 判定终态）
//   store.shipments（订舱/货描，字段白名单见 server.js:553）
//   store.quotes / store.bills（报价命中率，与原 TrustScore 同口径）
//   store.steps（准点率，stepIndex=9 = 第 10 步"装船交单"）
//   store.claims（零事故率）
//   公司名 / 认证：沿用 trustscore.leaderboard() 口径
//     （data.companies 或 data.companyCerts 中 status==='APPROVED' 的 name）
//
// 枚举复用：cargoType / containerType 沿用 routes-rfq.js 的 CARGO_TYPES /
//   CONTAINER_TYPES 权威定义（本文件在顶部逐字镜像，避免引入 routes 层循环依赖；
//   若 routes-rfq 调整枚举，此处需同步）。起运港/目的港在订单层为自由文本港口代码，
//   无既有固定枚举，故只做 trim + 大写的归一化，不臆造港口表。
const { data } = require('./store');
const trustscore = require('./trustscore');

// —— 复用既有枚举（与 routes-rfq.js 一致，不得新造）——
const CARGO_TYPES = ['普货', '敏感货', '危险品', '冷冻货', '超限货', '散货/拼箱'];
const CONTAINER_TYPES = ['20GP', '40GP', '40HQ', '45HQ', 'LCL'];

// 订单终态：statusKey 进入以下任一即视为"已出运/已完成"，才计入专精样本。
// 来源：status.js 种子节点 CREATED→QUOTED→BOOKED→SAILED(已离港)→ARRIVED(已到港)→CLOSED(已结单)。
// SAILED 是"已出运"的最早可靠信号（状态机强制 SAILED 前置必须是 BOOKED），
// 故取 SAILED / ARRIVED / CLOSED 三者；这是本系统里唯一可靠的结构化终态。
const TERMINAL_STATUS = ['SAILED', 'ARRIVED', 'CLOSED'];

// 某格低于 5 票不给分（与 TrustScore 同一量级门槛，避免小样本冒充专精）
const MIN_SAMPLE = 5;

// ================= 通用助手 =================
function num(v, dflt) { const n = Number(v); return isFinite(n) ? n : (dflt === undefined ? 0 : dflt); }
function clamp01(x) { return Math.max(0, Math.min(1, x)); }

function normCargoType(v) { return String(v == null ? '' : v).trim(); }
function normPort(v) { return String(v == null ? '' : v).trim().toUpperCase(); }
function normContainer(v) { return String(v == null ? '' : v).trim().toUpperCase(); }

function getShipment(pid) {
  const sh = data.shipments && data.shipments[pid];
  return (sh && !sh.deleted) ? sh : null;
}

// 公司名 / 认证（沿用 trustscore.leaderboard 口径）
function companyMeta(cid) {
  const company = Object.values(data.companies || {}).find(c => c && c.id === cid);
  const cert = Object.values(data.companyCerts || {}).find(c => c && c.companyId === cid && c.status === 'APPROVED');
  return { companyName: (company && company.name) || (cert && cert.name) || '', certified: !!cert };
}

// ================= 单票样本提取（与 trustscore 同口径，逐票取，再按格聚合）=================

// 报价命中率单票偏差：|AR（应收账单） - 初始报价| / 初始报价；无报价或无 AR 账单返回 null（不计入）
function quoteDeviation(pid) {
  const qs = Object.values(data.quotes || {}).filter(q => q && !q.deleted && q.projectId === pid);
  if (!qs.length) return null;
  const quoted = qs.reduce((s, q) => s + trustscore.quoteBillingAmount(q), 0);
  if (quoted <= 0) return null;
  const ar = Object.values(data.bills || {})
    .filter(b => b && !b.deleted && b.projectId === pid && b.direction === 'AR')
    .reduce((s, b) => s + num(b.amount), 0);
  if (ar <= 0) return null; // 还没出账，不算样本（不能把"未开票"误判为"零偏差"）
  return Math.abs(ar - quoted) / quoted; // 0..∞
}

// 准点率单票分（0..1）：expectedSailing vs 第 9 步"装船交单"完成时间；缺则 null
function onTimePart(pid) {
  const sh = data.shipments && data.shipments[pid];
  if (!sh || sh.deleted || !sh.expectedSailing) return null;
  const plan = Date.parse(String(sh.expectedSailing));
  if (!isFinite(plan)) return null;
  const step = Object.values(data.steps || {}).find(s => s && !s.deleted && s.projectId === pid && s.stepIndex === 9);
  if (!step || step.status !== 'DONE' || !step.updatedAt) return null;
  const delayDays = (step.updatedAt - plan) / 86400000;
  // 晚 0 天 → 1 分；晚 1 天内容忍；晚 7 天及以上 → 0 分（与 TrustScore 同公式）
  return clamp01(1 - Math.max(0, delayDays - 1) / 7);
}

function hasClaim(pid) {
  return Object.values(data.claims || {}).some(c => c && !c.deleted && c.projectId === pid);
}

// ================= 按公司构建专精格 =================
function buildCompanyCells(companyId) {
  const pids = trustscore.projectIdsOfCompany(companyId); // Set<pid>
  const cellMap = new Map();
  pids.forEach(pid => {
    const project = data.projects[pid];
    if (!project || project.deleted) return;
    // 仅已出运 / 已结单计入样本（未出运的货不算"做过这类货"的经验）
    if (TERMINAL_STATUS.indexOf(project.statusKey || 'CREATED') < 0) return;
    const sh = getShipment(pid);
    if (!sh) return;
    const ct = normCargoType(sh.cargoType);
    const origin = normPort(sh.origin);
    const destPort = normPort(sh.destPort);
    const ctn = normContainer(sh.containerType);
    if (!ct || !origin || !destPort || !ctn) return; // 四要素缺一无法落格
    const key = [ct, origin, destPort, ctn].join('|');
    let cell = cellMap.get(key);
    if (!cell) {
      cell = {
        key, cargoType: ct, origin, destPort, containerType: ctn,
        shipmentCount: 0, quoteDevs: [], onTimeParts: [], claimCount: 0, lastCompletedAt: 0
      };
      cellMap.set(key, cell);
    }
    cell.shipmentCount++;
    const qd = quoteDeviation(pid); if (qd !== null) cell.quoteDevs.push(qd);
    const ot = onTimePart(pid); if (ot !== null) cell.onTimeParts.push(ot);
    if (hasClaim(pid)) cell.claimCount++;
    const ts = (project.statusAt) || sh.updatedAt || 0;
    if (ts > cell.lastCompletedAt) cell.lastCompletedAt = ts;
  });
  return cellMap;
}

// 把原始格聚合转成对外指标（含 insufficient_data 铁律）
function toCellOutput(raw) {
  const enough = raw.shipmentCount >= MIN_SAMPLE;
  let quoteAccuracy = null, onTimeRate = null, incidentFreeRate = null;
  if (enough) {
    if (raw.quoteDevs.length) {
      const avgDev = raw.quoteDevs.reduce((s, x) => s + x, 0) / raw.quoteDevs.length;
      quoteAccuracy = Math.round(clamp01(1 - avgDev / 0.30) * 100);
    }
    if (raw.onTimeParts.length) {
      const avg = raw.onTimeParts.reduce((s, x) => s + x, 0) / raw.onTimeParts.length;
      onTimeRate = Math.round(avg * 100);
    }
    // 零事故率：分母就是格内票数，永远可算
    incidentFreeRate = Math.round((raw.shipmentCount - raw.claimCount) / raw.shipmentCount * 100);
  }
  return {
    key: raw.key,
    cargoType: raw.cargoType,
    origin: raw.origin,
    destPort: raw.destPort,
    containerType: raw.containerType,
    shipmentCount: raw.shipmentCount,
    quoteAccuracy,
    onTimeRate,
    incidentFreeRate,
    lastCompletedAt: (enough && raw.lastCompletedAt) ? new Date(raw.lastCompletedAt).toISOString() : null,
    scoreStatus: enough ? 'OK' : 'insufficient_data'
  };
}

// 可用指标综合分（用于排序 tiebreak）：三项里取非 null 的均值
function composite(c) {
  const vals = [c.quoteAccuracy, c.onTimeRate, c.incidentFreeRate].filter(v => v !== null && v !== undefined);
  return vals.length ? vals.reduce((s, x) => s + x, 0) / vals.length : 0;
}

// ================= 对外函数 =================

/**
 * 计算某公司的专精矩阵：按 (货类|起运港|目的港|箱型) 切格，逐格给指标。
 * @param {string} companyId
 * @returns {object} { companyId, cells:[...], coverage }
 *   coverage = 已出分格数 / 总格数（0..1）；无格则为 0。
 */
function computeForCompany(companyId) {
  const cellMap = buildCompanyCells(companyId);
  const cells = [];
  cellMap.forEach(raw => cells.push(toCellOutput(raw)));
  cells.sort((a, b) => {
    if (b.shipmentCount !== a.shipmentCount) return b.shipmentCount - a.shipmentCount;
    return composite(b) - composite(a);
  });
  const scored = cells.filter(c => c.scoreStatus === 'OK').length;
  const coverage = cells.length ? Math.round(scored / cells.length * 100) / 100 : 0;
  return { companyId: companyId || '', cells, coverage };
}

/**
 * 按查询匹配专精货代（货主侧核心入口）。
 * 至少需要 cargoType + destPort 才能查；origin / containerType 可选缩小范围。
 * 只返回 shipmentCount ≥ 5（已出分）的格，剔除 insufficient_data 的格。
 * @returns {object} { total, rows:[ {companyId, companyName, certified, shipmentCount, quoteAccuracy, onTimeRate, incidentFreeRate, lastCompletedAt} ] }
 */
function search(opts) {
  opts = opts || {};
  const cargoType = normCargoType(opts.cargoType);
  const destPort = normPort(opts.destPort);
  if (!cargoType || !destPort) {
    const e = new Error('cargoType 与 destPort 为必填查询条件');
    e.code = 'invalid_params'; e.status = 400;
    throw e;
  }
  const origin = opts.origin ? normPort(opts.origin) : null;
  const containerType = opts.containerType ? normContainer(opts.containerType) : null;
  const limit = Math.max(1, Math.min(50, Number(opts.limit) || 20));

  // 收集所有公司 id（与 trustscore.leaderboard 同口径）
  const companyIds = new Set();
  Object.values(data.users || {}).forEach(u => { if (u && u.companyId) companyIds.add(u.companyId); });

  const rows = [];
  companyIds.forEach(cid => {
    const cellMap = buildCompanyCells(cid);
    cellMap.forEach(raw => {
      if (raw.cargoType !== cargoType) return;
      if (raw.destPort !== destPort) return;
      if (origin && raw.origin !== origin) return;
      if (containerType && raw.containerType !== containerType) return;
      const out = toCellOutput(raw);
      if (out.scoreStatus !== 'OK') return; // 剔除 insufficient_data 的格
      const meta = companyMeta(cid);
      rows.push({
        companyId: cid,
        companyName: meta.companyName,
        certified: meta.certified,
        shipmentCount: out.shipmentCount,
        quoteAccuracy: out.quoteAccuracy,
        onTimeRate: out.onTimeRate,
        incidentFreeRate: out.incidentFreeRate,
        lastCompletedAt: out.lastCompletedAt
      });
    });
  });

  // 排序：先按票数降序，再按可用指标综合分降序
  rows.sort((a, b) => {
    if (b.shipmentCount !== a.shipmentCount) return b.shipmentCount - a.shipmentCount;
    return composite(b) - composite(a);
  });
  const total = rows.length;
  return { total, rows: rows.slice(0, limit) };
}

/**
 * 给前端下拉用的分类法：复用既有枚举（货类 / 箱型），港口代码从已出运订单动态汇总。
 * @returns {object} { cargoTypes, origins, destPorts, containerTypes }
 */
function taxonomy() {
  const origins = new Set(), destPorts = new Set();
  Object.values(data.projects || {}).forEach(p => {
    if (!p || p.deleted) return;
    if (TERMINAL_STATUS.indexOf(p.statusKey || 'CREATED') < 0) return;
    const sh = getShipment(p.id);
    if (!sh) return;
    if (sh.origin) origins.add(normPort(sh.origin));
    if (sh.destPort) destPorts.add(normPort(sh.destPort));
  });
  return {
    cargoTypes: CARGO_TYPES.slice(),
    origins: [...origins].sort(),
    destPorts: [...destPorts].sort(),
    containerTypes: CONTAINER_TYPES.slice()
  };
}

module.exports = { computeForCompany, search, taxonomy, MIN_SAMPLE, TERMINAL_STATUS };
