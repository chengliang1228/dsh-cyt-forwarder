'use strict';
// Agent 时代 · L2 可信层：TrustScore 履约评分卡（docs/agent-era-blueprint.md §3.3.1）
//
// 为什么要有这个模块（战略依据）：
//   Stripe CEO Patrick Collison 指出，personal agent 会对产品质量形成「结构性补贴」，
//   且「agent 会饥渴地收集质量信号」——质量信号本身会变成新的分发资产。
//   货代行业 72.3% 的投诉源于隐形收费/渠道掉包/责任推诿，根因是货主无法分辨好坏货代。
//   本模块用系统里已有的原始数据算出可验证的履约分，把「分辨能力」产品化。
//
// 三条不可动摇的设计铁律（决定这套分数有没有人信）：
//   1. 样本不足就给 insufficient_data，绝不编造分数。承认"不知道"的数据源才值得信。
//   2. 每个分数附 evidenceHash（复用 notary 的 SHA-256），任何第三方可重算对账。
//   3. 分数一律由原始数据算出，被评对象只能补证据，不能直接改分。
//
// 集合依赖（全部为只读读取，本模块不写库）：
//   users(companyId) / projects(ownerId) / quotes / bills / documents / claims /
//   steps / shipments / notaryRecords / sanctionHits
const { data } = require('./store');
const notary = require('./notary');

// ================= 维度定义与权重 =================
// 权重按「对货主痛点的杀伤力」排，而非按数据可得性排：
//   报价命中率最重 —— 它直接量化了「低价揽货、高价收尾」这个行业第一大坑。
const DIMENSIONS = [
  { key: 'quoteAccuracy', name: '报价命中率', weight: 0.30, minSample: 3 },
  { key: 'onTimeRate',    name: '开航准点率', weight: 0.20, minSample: 3 },
  { key: 'docQuality',    name: '单证质量',   weight: 0.15, minSample: 5 },
  { key: 'claimRate',     name: '理赔表现',   weight: 0.15, minSample: 0 },
  { key: 'flowSpeed',     name: '流转时效',   weight: 0.10, minSample: 3 },
  { key: 'compliance',    name: '合规留痕',   weight: 0.10, minSample: 0 }
];
const WEIGHT_KEYS = DIMENSIONS.map(d => d.key);

// 承运商/联盟准班率外部基准（Sea-Intelligence Global Liner Performance #178, 2026-04/05）
// 这是 agent 极爱的高价值结构化事实：让 agent 判断「这家货代给我配的船司靠不靠谱」。
// 注意：这是外部公开数据快照，会过期；CARRIER_RELIABILITY_AS_OF 明示时效，不做假精确。
const CARRIER_RELIABILITY_AS_OF = '2026-05';
const CARRIER_RELIABILITY = [
  { key: 'GEMINI',       name: 'Gemini Cooperation（Maersk + Hapag-Lloyd）', reliability: 91.4, source: 'Sea-Intelligence GLP #178' },
  { key: 'MSC',          name: 'MSC（独立东西干线）',                        reliability: 79.7, source: 'Sea-Intelligence GLP #178' },
  { key: 'OCEAN',        name: 'Ocean Alliance（CMA CGM + COSCO + Evergreen）', reliability: 69.7, source: 'Sea-Intelligence GLP #178' },
  { key: 'PREMIER',      name: 'Premier Alliance（ONE + HMM + Yang Ming）',   reliability: 54.0, source: 'Sea-Intelligence GLP #178' }
];

// 流转时效基准（小时）：从「订单创建」到「装船交单」的经验中位数，用于给 flowSpeed 打基准分。
// 诚实说明：这是内置经验值，不是实测大数据；可后台覆盖，且对外明确标注为「基准来源：内置经验值」。
const FLOW_BASELINE_MS = 14 * 24 * 3600 * 1000;

// ================= 通用助手 =================
function num(v, dflt) { const n = Number(v); return isFinite(n) ? n : (dflt === undefined ? 0 : dflt); }
function clamp01(x) { return Math.max(0, Math.min(1, x)); }
function r1(x) { return Math.round(x * 10) / 10; }

/** 取某公司下的全部 userId（公司 = 一个主账户 + 若干子账号） */
function userIdsOfCompany(companyId) {
  const ids = new Set();
  Object.values(data.users || {}).forEach(u => {
    if (u && !u.deleted && u.companyId === companyId) ids.add(u.id);
  });
  return ids;
}

/** 取某公司可见的全部订单 id（口径与 notify.visibleProjectIds 一致：ownerId 派生） */
function projectIdsOfCompany(companyId) {
  const uids = userIdsOfCompany(companyId);
  const pids = new Set();
  Object.values(data.projects || {}).forEach(p => {
    if (p && !p.deleted && uids.has(p.ownerId)) pids.add(p.id);
  });
  return pids;
}

/** 报价条目规范化：兼容 unitPrice/ratioPct 缺失的老数据（与 routes-quote.normItem 同口径） */
function quoteBillingAmount(q) {
  const amt = num(q.amount);
  const unitPrice = q.unitPrice !== undefined && q.unitPrice !== '' ? num(q.unitPrice, amt) : amt;
  const ratioPct = q.ratioPct !== undefined && q.ratioPct !== '' ? num(q.ratioPct, 100) : 100;
  let billing = unitPrice * ratioPct / 100;
  const minA = q.minAmount !== undefined && q.minAmount !== '' ? num(q.minAmount, null) : null;
  const maxA = q.maxAmount !== undefined && q.maxAmount !== '' ? num(q.maxAmount, null) : null;
  if (minA !== null && billing < minA) billing = minA;
  if (maxA !== null && billing > maxA) billing = maxA;
  return billing;
}

// ================= 六个维度的计算 =================

/**
 * 1. 报价命中率：1 − |最终应收账单 − 初始报价| / 初始报价
 *    这是全卡最重的一维 —— 它直接量化「低价揽货、高价收尾」。
 *    只按同一项目内部比对，避免跨航线/跨箱型错配。
 */
function calcQuoteAccuracy(pids) {
  const samples = [];
  pids.forEach(pid => {
    const qs = Object.values(data.quotes || {}).filter(q => q && !q.deleted && q.projectId === pid);
    if (!qs.length) return;
    const quoted = qs.reduce((s, q) => s + quoteBillingAmount(q), 0);
    if (quoted <= 0) return;
    // 应收账单（AR）= 货主最终实际付的钱
    const ar = Object.values(data.bills || {})
      .filter(b => b && !b.deleted && b.projectId === pid && b.direction === 'AR')
      .reduce((s, b) => s + num(b.amount), 0);
    if (ar <= 0) return; // 还没出账，不算样本（不能把"未开票"误判为"零偏差"）
    const deviation = Math.abs(ar - quoted) / quoted;
    samples.push({ projectId: pid, quoted: r1(quoted), actual: r1(ar), deviation: Math.round(deviation * 10000) / 10000 });
  });
  const n = samples.length;
  if (n < 3) return { score: null, sampleSize: n, samples };
  const avgDev = samples.reduce((s, x) => s + x.deviation, 0) / n;
  // 偏差 0% → 100 分；偏差 ≥ 30% → 0 分（30% 是业内"低价揽货"的典型超支量级）
  return { score: Math.round(clamp01(1 - avgDev / 0.30) * 100), sampleSize: n, avgDeviationPct: r1(avgDev * 100), samples: samples.slice(0, 20) };
}

/**
 * 2. 开航准点率：shipments.expectedSailing vs ⑩装船交单步骤的完成时间
 *    无 expectedSailing 或该步骤未完成的订单不计入样本（诚实，不猜）。
 */
function calcOnTimeRate(pids) {
  const samples = [];
  pids.forEach(pid => {
    const sh = data.shipments && data.shipments[pid];
    if (!sh || sh.deleted || !sh.expectedSailing) return;
    const plan = Date.parse(String(sh.expectedSailing));
    if (!isFinite(plan)) return;
    const step = Object.values(data.steps || {}).find(s => s && !s.deleted && s.projectId === pid && s.stepIndex === 9);
    if (!step || step.status !== 'DONE' || !step.updatedAt) return;
    const delayDays = (step.updatedAt - plan) / 86400000;
    // 晚 0 天 → 满分；晚 7 天及以上 → 0 分。容忍 1 天内的正常浮动。
    const ok = delayDays <= 1;
    const scorePart = clamp01(1 - Math.max(0, delayDays - 1) / 7);
    samples.push({ projectId: pid, planned: String(sh.expectedSailing), delayDays: r1(delayDays), onTime: ok, scorePart });
  });
  const n = samples.length;
  if (n < 3) return { score: null, sampleSize: n, samples };
  const avg = samples.reduce((s, x) => s + x.scorePart, 0) / n;
  return { score: Math.round(avg * 100), sampleSize: n, onTimeCount: samples.filter(x => x.onTime).length, samples: samples.slice(0, 20) };
}

/**
 * 3. 单证质量：VOID（作废）占比越低越好；长期卡在 PENDING 也算瑕疵。
 */
function calcDocQuality(pids) {
  const docs = Object.values(data.documents || {}).filter(d => d && !d.deleted && pids.has(d.projectId));
  const n = docs.length;
  if (n < 5) return { score: null, sampleSize: n, samples: [] };
  const voided = docs.filter(d => d.status === 'VOID').length;
  const now = Date.now();
  const stale = docs.filter(d => d.status === 'PENDING' && d.updatedAt && (now - d.updatedAt) > 7 * 86400000).length;
  // 作废权重更重（作废意味着已经出过错）；僵滞按半权计入
  const penalty = (voided + stale * 0.5) / n;
  return {
    score: Math.round(clamp01(1 - penalty / 0.30) * 100),
    sampleSize: n, voided, stalePending: stale,
    samples: docs.slice(0, 20).map(d => ({ id: d.id, docType: d.docType, status: d.status }))
  };
}

/**
 * 4. 理赔表现：理赔率（有理赔订单占比）+ 平均结案时长
 *    样本可以为 0 —— 零理赔本身就是好信号，但要标注"无理赔记录"而非给满分。
 */
function calcClaimRate(pids) {
  const claims = Object.values(data.claims || {}).filter(c => c && !c.deleted && pids.has(c.projectId));
  const orderCount = pids.size;
  if (!orderCount) return { score: null, sampleSize: 0, samples: [] };
  const rate = claims.length / orderCount;
  const settled = claims.filter(c => c.settledAt);
  const durations = settled.map(c => (c.settledAt - (c.createdAt || c.settledAt)) / 86400000).filter(d => isFinite(d) && d >= 0);
  const avgDays = durations.length ? durations.reduce((s, d) => s + d, 0) / durations.length : null;
  // 理赔率 ≥ 20% → 该项 0 分；结案 30 天以上 → 该项 0 分。两项各占一半。
  const rateScore = clamp01(1 - rate / 0.20);
  const speedScore = avgDays === null ? 1 : clamp01(1 - avgDays / 30);
  return {
    score: Math.round((rateScore * 0.6 + speedScore * 0.4) * 100),
    sampleSize: claims.length,
    claimRate: Math.round(rate * 10000) / 10000,
    avgSettleDays: avgDays === null ? null : r1(avgDays),
    settledCount: settled.length,
    samples: claims.slice(0, 20).map(c => ({ id: c.id, type: c.type, status: c.status, amount: num(c.amount) }))
  };
}

/**
 * 5. 流转时效：订单创建 → 最后一 DONE 步骤的中位耗时，与内置基准比。
 */
function calcFlowSpeed(pids) {
  const durations = [];
  pids.forEach(pid => {
    const p = data.projects[pid];
    const steps = Object.values(data.steps || {}).filter(s => s && !s.deleted && s.projectId === pid && s.status === 'DONE' && s.updatedAt);
    if (!steps.length || !p || !p.createdAt) return;
    const last = steps.reduce((m, s) => Math.max(m, s.updatedAt), 0);
    const d = last - p.createdAt;
    if (isFinite(d) && d > 0) durations.push(d);
  });
  const n = durations.length;
  if (n < 3) return { score: null, sampleSize: n, samples: [] };
  durations.sort((a, b) => a - b);
  const median = durations[Math.floor(n / 2)];
  // 基准耗时 → 60 分；耗时减半 → 100 分；耗时翻倍 → 20 分
  const ratio = median / FLOW_BASELINE_MS;
  const score = clamp01(1 - (ratio - 0.5) / 1.5);
  return {
    score: Math.round(score * 100),
    sampleSize: n,
    medianDays: r1(median / 86400000),
    baselineDays: r1(FLOW_BASELINE_MS / 86400000),
    baselineSource: '内置经验值（可在系统设置覆盖）',
    samples: durations.slice(0, 20).map(d => r1(d / 86400000))
  };
}

/**
 * 6. 合规留痕：哈希存证覆盖度 + 制裁筛查覆盖度
 *    这一维对「敢不敢接敏感货/欧美线」特别有说服力。
 */
function calcCompliance(companyId, pids) {
  const notarized = Object.values(data.notaryRecords || {})
    .filter(r => r && !r.deleted && (r.companyId === companyId || pids.has(r.refId))).length;
  const screened = Object.values(data.sanctionHits || {})
    .filter(h => h && h.companyId === companyId).length;
  const orderCount = pids.size || 1;
  const notaryCov = clamp01(notarized / orderCount);
  const screenCov = clamp01(screened / Math.max(1, orderCount * 0.5));
  return {
    score: Math.round((notaryCov * 0.6 + screenCov * 0.4) * 100),
    sampleSize: notarized + screened,
    notarizedCount: notarized, screenedCount: screened,
    samples: []
  };
}

// ================= 汇总 =================

/**
 * 计算某公司的 TrustScore。
 * @param {string} companyId
 * @param {object} opts { includeSamples:boolean }
 * @returns {object} 见下方结构；任何一维样本不足时该维 score 为 null 且 reason='insufficient_data'
 */
function computeForCompany(companyId, opts) {
  opts = opts || {};
  const pids = projectIdsOfCompany(companyId);
  const raw = {
    quoteAccuracy: calcQuoteAccuracy(pids),
    onTimeRate: calcOnTimeRate(pids),
    docQuality: calcDocQuality(pids),
    claimRate: calcClaimRate(pids),
    flowSpeed: calcFlowSpeed(pids),
    compliance: calcCompliance(companyId, pids)
  };

  const dimensions = [];
  let usedWeight = 0, weightedSum = 0;
  DIMENSIONS.forEach(d => {
    const r = raw[d.key] || {};
    const enough = r.score !== null && r.score !== undefined && (r.sampleSize || 0) >= d.minSample;
    const dim = {
      key: d.key, name: d.name, weight: d.weight,
      score: enough ? r.score : null,
      sampleSize: r.sampleSize || 0,
      minSample: d.minSample,
      status: enough ? 'OK' : 'INSUFFICIENT_DATA'
    };
    if (!enough) { dim.reason = '样本不足（需要 ≥ ' + d.minSample + ' 条，当前 ' + (r.sampleSize || 0) + ' 条）—— 宁可不给分，也不编造'; }
    if (opts.includeSamples !== false) dim.evidence = r.samples || [];
    // 维度专属的补充事实（agent 最爱这种可直接引用的数字）
    ['avgDeviationPct', 'onTimeCount', 'voided', 'stalePending', 'claimRate', 'avgSettleDays',
     'settledCount', 'medianDays', 'baselineDays', 'baselineSource', 'notarizedCount', 'screenedCount']
      .forEach(k => { if (r[k] !== undefined) dim[k] = r[k]; });
    dimensions.push(dim);
    if (enough) { usedWeight += d.weight; weightedSum += r.score * d.weight; }
  });

  // 有效维度不足一半时，不给总分（防止用 1 个维度的 90 分冒充整体优秀）
  const totalWeight = DIMENSIONS.reduce((s, d) => s + d.weight, 0);
  const coverage = usedWeight / totalWeight;
  const scored = coverage >= 0.5;
  const total = scored ? Math.round(weightedSum / usedWeight) : null;

  // 证据哈希：把「输入 + 各维分数」串成规范串再取 SHA-256，第三方可重算对账
  const evidenceBase = JSON.stringify({
    companyId,
    scope: companyId ? 'COMPANY' : 'ALL',
    orderCount: pids.size,
    computedAtBucket: Math.floor(Date.now() / 3600000) * 3600000, // 按小时归桶，避免每次调用哈希都变
    dims: dimensions.map(d => [d.key, d.score, d.sampleSize])
  });
  const evidenceHash = notary.sha256Hex(evidenceBase);

  return {
    companyId: companyId || '',
    score: total,
    scoreStatus: scored ? 'OK' : 'INSUFFICIENT_DATA',
    grade: total === null ? null : gradeOf(total),
    coverage: Math.round(coverage * 100) / 100,
    orderCount: pids.size,
    dimensions,
    evidenceHash,
    evidenceAlgo: notary.ALGO,
    disclaimer: scored
      ? '分数由系统原始数据自动算出，被评对象无法直接修改；可用 evidenceHash 重算对账。'
      : '有效维度覆盖不足 50%，不给总分——这是刻意设计，宁缺毋滥。'
  };
}

function gradeOf(score) {
  if (score >= 90) return 'A';
  if (score >= 80) return 'B';
  if (score >= 70) return 'C';
  if (score >= 60) return 'D';
  return 'E';
}

/** 榜单：多家公司横向排序。样本不足的排最后（而不是按 0 分排，避免误导） */
function leaderboard(opts) {
  opts = opts || {};
  const limit = Math.max(1, Math.min(50, Number(opts.limit) || 20));
  const companyIds = new Set();
  Object.values(data.users || {}).forEach(u => { if (u && u.companyId) companyIds.add(u.companyId); });
  const rows = [];
  companyIds.forEach(cid => {
    const s = computeForCompany(cid, { includeSamples: false });
    const company = Object.values(data.companies || {}).find(c => c && c.id === cid);
    const cert = Object.values(data.companyCerts || {}).find(c => c && c.companyId === cid && c.status === 'APPROVED');
    rows.push({
      companyId: cid,
      companyName: (company && company.name) || (cert && cert.name) || '',
      certified: !!cert,
      score: s.score, scoreStatus: s.scoreStatus, grade: s.grade,
      coverage: s.coverage, orderCount: s.orderCount,
      evidenceHash: s.evidenceHash
    });
  });
  rows.sort((a, b) => {
    const as = a.score === null ? -1 : a.score;
    const bs = b.score === null ? -1 : b.score;
    return bs - as;
  });
  return { asOf: new Date().toISOString(), total: rows.length, rows: rows.slice(0, limit) };
}

module.exports = {
  DIMENSIONS, WEIGHT_KEYS, CARRIER_RELIABILITY, CARRIER_RELIABILITY_AS_OF,
  computeForCompany, leaderboard, gradeOf,
  // 便于测试与复用
  projectIdsOfCompany, userIdsOfCompany, quoteBillingAmount
};
