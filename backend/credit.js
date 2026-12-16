'use strict';
// 第二期 · 可信层加固：客户信用额度与垫资红线（Credit & Advance Guard）
//
// 为什么做这个（docs/research-industry-painpoints.md 第二章第 4 条 —— 唯一会让公司死掉的问题）：
//   「货代先付船公司运费、后收客户款，账期错配；运价暴涨时垫资成倍放大，
//    2021–22 高峰后多家资金链断裂。」
//   【避红海】阶段 7 动作 1 给的防线很明确：
//   「设定单月最大垫资额（如不超过流动资金的 50%），超了宁可不接。」
//   调研同时确认：竞品海管家的「信用额度预警 + 信控管理」是成熟系统标配，
//   而辰运通这两块是缺的 —— **「这个客户最多能垫多少」今天几乎全是老板拍脑袋**。
//
// 货主侧的同一枚硬币（第一章第 6 条）：
//   中小工厂在合作初期必然被要求预付或见提单付款，且「货主不知道自己在货代眼里属于哪一档信用、
//   授信额度多少」。好客户坏客户一个待遇，于是好客户没有留下来的理由。
//   把信用分级显式化，货代能留住好客户，货主知道怎么争取更好账期 —— 两边都赢。
//
// 设计取舍：
//   - 不建风控模型。中小货代的历史数据量撑不起模型，硬上模型只会给出看似精确的错误。
//     本模块做的是「把账算清楚 + 把红线画出来 + 把决策留给人」，这比假装能评分诚实得多。
//   - 额度建议基于历史合作规模，且明确标注为「建议」，不是授信。
//
// 集合依赖：creditProfiles / creditSettings（写）；bills / writeOffs / projects（只读）

const { data, newId } = require('./store');
// 逾期判定必须按本地日：dueDate 是本地日字符串，拿 UTC 日去比会在上午把未逾期判成逾期（或反之）。
const { todayStr, dayOf } = require('./notify');

const GRADES = ['A', 'B', 'C', 'D'];
const GRADE_NAMES = { A: '优质（可按账期）', B: '良好（标准账期）', C: '观察（缩短账期或预付）', D: '限制（预付或拒接）' };

// 默认红线：不超过流动资金的 50%（【避红海】阶段 7 动作 1 的经验值）
const DEFAULT_MAX_ADVANCE_RATIO = 0.5;

function num(v, dflt) { const n = Number(v); return isFinite(n) ? n : (dflt === undefined ? 0 : dflt); }
function r2(x) { return Math.round(x * 100) / 100; }
function clamp(x, a, b) { return Math.max(a, Math.min(b, x)); }

/** 客户标识：同一客户在不同单据上写法不同，统一按名称归一（去空白 + 小写） */
function customerKeyOf(name) {
  return String(name || '').replace(/\s/g, '').toLowerCase();
}

// ================= 公司级垫资风控设置 =================
function setSettings(companyId, patch) {
  if (!companyId) throw Object.assign(new Error('company_required'), { code: 'company_required', status: 400 });
  if (!data.creditSettings) data.creditSettings = {};
  const s = data.creditSettings[companyId] || {
    companyId, workingCapital: 0, maxAdvanceRatio: DEFAULT_MAX_ADVANCE_RATIO,
    currency: 'CNY', updatedAt: Date.now()
  };
  const p = patch || {};
  if (p.workingCapital !== undefined) s.workingCapital = Math.max(0, num(p.workingCapital));
  if (p.maxAdvanceRatio !== undefined) s.maxAdvanceRatio = clamp(num(p.maxAdvanceRatio, DEFAULT_MAX_ADVANCE_RATIO), 0.05, 1);
  if (p.currency) s.currency = String(p.currency).toUpperCase();
  s.updatedAt = Date.now();
  data.creditSettings[companyId] = s;
  return s;
}

function getSettings(companyId) {
  const s = data.creditSettings && data.creditSettings[companyId];
  return s || { companyId: companyId || '', workingCapital: 0, maxAdvanceRatio: DEFAULT_MAX_ADVANCE_RATIO, currency: 'CNY', configured: false };
}

// ================= 客户信用档案 =================
function upsertProfile(companyId, input) {
  if (!companyId) throw Object.assign(new Error('company_required'), { code: 'company_required', status: 400 });
  const b = input || {};
  const name = String(b.customerName || '').trim();
  if (!name) throw Object.assign(new Error('customer_name_required'), { code: 'customer_name_required', status: 400 });
  const key = customerKeyOf(name);
  if (!data.creditProfiles) data.creditProfiles = {};
  const exist = Object.values(data.creditProfiles).find(p => p && !p.deleted && p.companyId === companyId && p.customerKey === key);
  const id = exist ? exist.id : newId('cred');
  const rec = exist || {
    id, companyId, customerKey: key, customerName: name,
    limit: 0, termDays: 0, grade: 'C', blacklist: false, note: '',
    createdAt: Date.now()
  };
  if (b.limit !== undefined) rec.limit = Math.max(0, num(b.limit));
  if (b.termDays !== undefined) rec.termDays = Math.max(0, Math.min(365, Math.floor(num(b.termDays))));
  if (b.grade !== undefined) {
    const g = String(b.grade).toUpperCase();
    if (!GRADES.includes(g)) throw Object.assign(new Error('bad_grade'), { code: 'bad_grade', status: 400 });
    rec.grade = g;
  }
  if (b.blacklist !== undefined) rec.blacklist = !!b.blacklist;
  if (b.note !== undefined) rec.note = String(b.note).slice(0, 300);
  rec.customerName = name;
  rec.updatedAt = Date.now();
  data.creditProfiles[id] = rec;
  return rec;
}

function profileOf(companyId, customerName) {
  const key = customerKeyOf(customerName);
  const p = Object.values(data.creditProfiles || {}).find(x => x && !x.deleted && x.companyId === companyId && x.customerKey === key);
  return p || null;
}

function listProfiles(companyId) {
  return Object.values(data.creditProfiles || {})
    .filter(p => p && !p.deleted && p.companyId === companyId)
    .sort((a, b) => (b.limit - a.limit) || a.customerName.localeCompare(b.customerName));
}

// ================= 敞口计算 =================
/** 取某公司可见的账单（按项目归属） */
function billsOfCompany(companyId) {
  const userIds = new Set();
  Object.values(data.users || {}).forEach(u => { if (u && !u.deleted && u.companyId === companyId) userIds.add(u.id); });
  const pids = new Set();
  Object.values(data.projects || {}).forEach(p => {
    if (!p || p.deleted) return;
    if (userIds.has(p.ownerId)) pids.add(p.id);
  });
  Object.values(data.members || {}).forEach(m => {
    if (m && !m.deleted && userIds.has(m.userId)) pids.add(m.projectId);
  });
  return Object.values(data.bills || {}).filter(b => b && !b.deleted && pids.has(b.projectId));
}

/** 已收 / 已付：优先用核销单的 cnyAmount（核销日汇率折算），无核销时退回账单上的 paidAmount */
function settledOf(bill) {
  const wos = Object.values(data.writeOffs || {}).filter(w => w && !w.deleted && w.billId === bill.id);
  if (wos.length) return wos.reduce((s, w) => s + num(w.cnyAmount != null ? w.cnyAmount : w.amount), 0);
  return num(bill.paidAmount);
}

/**
 * 公司整体垫资敞口。
 * 口径（写清楚，否则没人敢信）：
 *   已付应付 = Σ AP 账单已付金额（折 CNY）—— 钱已经给船公司/车队/报关行了
 *   已收应收 = Σ AR 账单已收金额（折 CNY）
 *   净垫资   = max(0, 已付应付 − 已收应收) —— 自己垫出去还没收回来的钱
 *   应收敞口 = Σ AR 未收 —— 还没变成现金的部分（风险，但不是已发生的垫资）
 */
function exposure(companyId) {
  const bills = billsOfCompany(companyId);
  let apPaid = 0, apTotal = 0, arReceived = 0, arTotal = 0;
  bills.forEach(b => {
    const total = num(b.cnyAmount != null ? b.cnyAmount : b.amount);
    const settled = settledOf(b);
    if (b.direction === 'AP') { apTotal += total; apPaid += settled; }
    else { arTotal += total; arReceived += settled; }
  });
  const advance = Math.max(0, apPaid - arReceived);
  const st = getSettings(companyId);
  const redLine = num(st.workingCapital) * num(st.maxAdvanceRatio);
  return {
    companyId,
    currency: 'CNY',
    apTotal: r2(apTotal), apPaid: r2(apPaid),
    arTotal: r2(arTotal), arReceived: r2(arReceived),
    arOutstanding: r2(Math.max(0, arTotal - arReceived)),
    advance: r2(advance),
    workingCapital: r2(num(st.workingCapital)),
    maxAdvanceRatio: num(st.maxAdvanceRatio),
    advanceRedLine: r2(redLine),
    // 红线未配置流动资金时给 unknown —— 没设红线不等于没风险，不能假装安全
    redLineStatus: num(st.workingCapital) > 0 ? (advance > redLine ? 'EXCEEDED' : (advance > redLine * 0.8 ? 'NEAR' : 'SAFE')) : 'unknown',
    advanceRatio: redLine > 0 ? r2(advance / redLine) : null,
    asOf: new Date().toISOString()
  };
}

/** 单个客户的敞口 */
function customerExposure(companyId, customerName) {
  const key = customerKeyOf(customerName);
  const bills = billsOfCompany(companyId).filter(b => customerKeyOf(b.partyName) === key);
  let arOutstanding = 0, arTotal = 0, paid = 0;
  bills.forEach(b => {
    const total = num(b.cnyAmount != null ? b.cnyAmount : b.amount);
    const settled = settledOf(b);
    if (b.direction === 'AR') { arTotal += total; arOutstanding += Math.max(0, total - settled); paid += settled; }
  });
  const overdue = bills.filter(b => b.direction === 'AR' && b.dueDate && b.dueDate < todayStr() && (num(b.cnyAmount) - settledOf(b)) > 1);
  return {
    companyId, customerName,
    billCount: bills.length,
    arTotal: r2(arTotal), arOutstanding: r2(arOutstanding), arSettled: r2(paid),
    overdueCount: overdue.length,
    overdueAmount: r2(overdue.reduce((s, b) => s + Math.max(0, num(b.cnyAmount) - settledOf(b)), 0))
  };
}

// ================= 接单决策 =================
/**
 * 这票能不能接。这是整个模块唯一会直接影响钱的动作，所以结论必须附带完整理由 ——
 * 拦截一个订单是大事，说不出理由的拦截第二天就会被人绕过。
 */
function checkOrder(companyId, input) {
  const b = input || {};
  const customerName = String(b.customerName || '').trim();
  const amount = Math.max(0, num(b.cnyAmount));
  // 防绕过：advanceCnyAmount 传 0/非法时回落到订单额，不能靠传 0 逃过垫资红线
  const rawAdvance = num(b.advanceCnyAmount, NaN);
  const advanceNeeded = (isFinite(rawAdvance) && rawAdvance > 0) ? rawAdvance : amount; // 这票需要垫多少
  const reasons = [];
  let allowed = true;
  let level = 'SAFE';

  const prof = customerName ? profileOf(companyId, customerName) : null;
  if (prof && prof.blacklist) {
    allowed = false; level = 'BLOCKED';
    reasons.push({ code: 'BLACKLIST', severity: 'CRITICAL', message: '客户在黑名单中，禁止接单。' });
  }

  // 1. 客户信用额度
  if (prof && num(prof.limit) > 0) {
    const ce = customerExposure(companyId, customerName);
    const after = ce.arOutstanding + amount;
    if (after > num(prof.limit)) {
      allowed = false; level = 'BLOCKED';
      reasons.push({
        code: 'CREDIT_LIMIT', severity: 'HIGH',
        message: '本单将使该客户应收敞口达 ' + r2(after) + ' 元，超出授信额度 ' + r2(prof.limit) + ' 元。',
        suggestion: '要么先收款再走单，要么临时提额（需主账户确认）'
      });
    } else if (after > num(prof.limit) * 0.8) {
      if (level === 'SAFE') level = 'WARN';
      reasons.push({ code: 'CREDIT_NEAR', severity: 'MEDIUM', message: '本单后应收敞口将用掉授信额度的 ' + Math.round(100 * after / num(prof.limit)) + '%。', suggestion: '留意后续订单' });
    }
  } else if (prof && num(prof.limit) === 0) {
    reasons.push({ code: 'NO_LIMIT_SET', severity: 'LOW', message: '该客户未设授信额度，本模块不做拦截。', suggestion: '建议按历史合作规模设一个额度，否则等于无风控' });
  }

  // 2. 垫资红线
  const ex = exposure(companyId);
  if (ex.redLineStatus === 'unknown') {
    reasons.push({ code: 'NO_CAPITAL_CONFIGURED', severity: 'MEDIUM', message: '未配置流动资金与垫资红线，无法判断本单是否超出承受范围。', suggestion: '去「垫资风控设置」填写流动资金，否则本模块只能提醒不能拦截' });
  } else {
    const after = ex.advance + advanceNeeded;
    if (after > ex.advanceRedLine) {
      allowed = false; level = 'BLOCKED';
      reasons.push({
        code: 'ADVANCE_REDLINE', severity: 'CRITICAL',
        message: '本单后净垫资将达 ' + r2(after) + ' 元，超过红线 ' + r2(ex.advanceRedLine) + ' 元（流动资金的 ' + Math.round(ex.maxAdvanceRatio * 100) + '%）。',
        suggestion: '【避红海】阶段 7 动作 1：超了宁可不接。要么收预付款，要么放弃这单'
      });
    } else if (after > ex.advanceRedLine * 0.8) {
      if (level === 'SAFE') level = 'WARN';
      reasons.push({ code: 'ADVANCE_NEAR', severity: 'MEDIUM', message: '本单后净垫资将用掉红线的 ' + Math.round(100 * after / ex.advanceRedLine) + '%。', suggestion: '旺季运价上涨时垫资会成倍放大，预留余量' });
    }
  }

  // 3. 历史回款表现
  const behavior = customerName ? paymentBehavior(companyId, customerName) : null;
  if (behavior && behavior.status === 'ok' && behavior.overdueRate >= 30) {
    if (level === 'SAFE') level = 'WARN';
    reasons.push({ code: 'POOR_PAYMENT', severity: 'MEDIUM', message: '该客户历史逾期率 ' + behavior.overdueRate + '%，平均回款 ' + behavior.avgDays + ' 天。', suggestion: '建议改预付或见提单付款' });
  }

  return {
    allowed, level,
    companyId, customerName, orderAmount: r2(amount), advanceNeeded: r2(advanceNeeded),
    profile: prof ? { grade: prof.grade, gradeName: GRADE_NAMES[prof.grade], limit: prof.limit, termDays: prof.termDays, blacklist: prof.blacklist } : null,
    current: ex,
    behavior,
    reasons,
    summary: allowed
      ? (reasons.length ? '可以接，但有 ' + reasons.length + ' 条提示：' + reasons[0].message : '可以接，未触发任何风控规则。')
      : '不建议接：' + reasons.filter(r => r.severity === 'CRITICAL' || r.severity === 'HIGH').map(r => r.message).join('；')
  };
}

// ================= 回款表现与自动评级 =================
/**
 * 某客户的历史回款表现。
 * 口径：AR 账单从开单到核销的天数。样本不足给 insufficient_data。
 */
function paymentBehavior(companyId, customerName) {
  const key = customerKeyOf(customerName);
  const bills = billsOfCompany(companyId).filter(b => b.direction === 'AR' && customerKeyOf(b.partyName) === key);
  if (bills.length === 0) return { status: 'insufficient_data', sampleSize: 0 };
  const days = [], overdueFlags = [];
  bills.forEach(b => {
    const wos = Object.values(data.writeOffs || {}).filter(w => w && !w.deleted && w.billId === b.id);
    if (!wos.length) {
      // 未核销：若已过 dueDate 则计逾期，但不计入平均回款天数（还没发生）
      if (b.dueDate && b.dueDate < todayStr()) overdueFlags.push(1);
      return;
    }
    // settledAt 是 'YYYY-MM-DD' 字符串，需解析；退回 createdAt 兜底
    const last = wos.reduce((m, w) => {
      const t = w.settledAt ? Date.parse(w.settledAt) : 0;
      return Math.max(m, isFinite(t) ? t : num(w.createdAt));
    }, 0);
    if (!last) return;
    const d = Math.round((last - num(b.createdAt)) / 86400000);
    if (d >= 0) days.push(d);
    if (b.dueDate && dayOf(last) > b.dueDate) overdueFlags.push(1);
  });
  const settledCount = days.length;
  if (settledCount === 0 && overdueFlags.length === 0) return { status: 'insufficient_data', sampleSize: bills.length };
  const avgDays = days.length ? Math.round(days.reduce((a, b) => a + b, 0) / days.length) : null;
  const overdueRate = Math.round(100 * overdueFlags.length / bills.length);
  return {
    status: settledCount >= 2 ? 'ok' : 'insufficient_data',
    sampleSize: bills.length, settledCount,
    avgDays, overdueRate,
    // 建议账期：按实际回款天数上浮 15%，给一点缓冲
    suggestedTermDays: avgDays != null ? Math.ceil(avgDays * 1.15 / 5) * 5 : null
  };
}

/** 自动评级：给老板一个「这个客户该给什么待遇」的默认答案 */
function suggestGrade(companyId, customerName) {
  const beh = paymentBehavior(companyId, customerName);
  const prof = profileOf(companyId, customerName);
  const term = prof ? num(prof.termDays) : 30;
  if (beh.status !== 'ok') return { grade: null, status: 'insufficient_data', reason: '历史回款样本不足，暂不自动评级' };
  if (beh.overdueRate >= 50 || (beh.avgDays != null && beh.avgDays > term + 30)) return { grade: 'D', status: 'ok', reason: '逾期率高或回款远超账期' };
  if (beh.overdueRate >= 30 || (beh.avgDays != null && beh.avgDays > term + 15)) return { grade: 'C', status: 'ok', reason: '回款偏慢或有一定逾期' };
  if (beh.avgDays != null && beh.avgDays > term) return { grade: 'B', status: 'ok', reason: '基本按账期回款，偶有超出' };
  return { grade: 'A', status: 'ok', reason: '按账期甚至提前回款' };
}

/**
 * 建议授信额度：按历史合作规模给一个数。
 * 刻意标注为「建议」而非「授信」—— 系统算不出商业判断，只负责把账摆出来。
 */
function suggestLimit(companyId, customerName) {
  const ce = customerExposure(companyId, customerName);
  const beh = paymentBehavior(companyId, customerName);
  const grade = suggestGrade(companyId, customerName);
  if (ce.billCount === 0) return { limit: null, status: 'insufficient_data', reason: '无历史合作记录' };
  // 口径：历史月均应收 × 账期系数。A 级给 1.5 个月，D 级只给 0.3 个月。
  const months = { A: 1.5, B: 1.0, C: 0.6, D: 0.3 }[grade.grade || 'C'];
  const firstAt = Math.min(...billsOfCompany(companyId).filter(b => customerKeyOf(b.partyName) === customerKeyOf(customerName)).map(b => num(b.createdAt, Date.now())));
  const spanMonths = Math.max(1, (Date.now() - firstAt) / (30 * 86400000));
  const monthlyAR = ce.arTotal / spanMonths;
  return {
    limit: Math.round(monthlyAR * months / 1000) * 1000,
    status: 'ok',
    grade: grade.grade, gradeName: grade.grade ? GRADE_NAMES[grade.grade] : '',
    monthlyAR: r2(monthlyAR), spanMonths: Math.round(spanMonths * 10) / 10,
    reason: '按历史月均应收 ' + r2(monthlyAR) + ' 元 × ' + months + ' 个月（' + (grade.grade || 'C') + ' 级系数）测算，仅供参考，最终由主账户确定。',
    behavior: beh
  };
}

module.exports = {
  GRADES, GRADE_NAMES, DEFAULT_MAX_ADVANCE_RATIO,
  setSettings, getSettings,
  upsertProfile, profileOf, listProfiles,
  exposure, customerExposure, checkOrder,
  paymentBehavior, suggestGrade, suggestLimit,
  customerKeyOf, billsOfCompany
};
