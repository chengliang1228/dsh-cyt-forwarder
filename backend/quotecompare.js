'use strict';
// Agent 时代 · 第九期：QuoteCompare 报价横向比价引擎
//
// 战略依据（Patrick Collison, 2026-10-09）：
//   「如果每个人都能花 10 小时调研每一次采购，市场会怎样不同？」
//   个人 Agent 的承诺是：替货主把三家报价研究透、比出最优解。
//   但在国际货代这一行，这个承诺会**先撞墙**——因为三家货代的报价根本不可比：
//     A 报「海运费 USD 1200」+ 一堆人民币本地费；
//     B 报「ALL-IN ¥18000」一行了事；
//     C 报「海运费 ¥8500，其余实报实销」。
//   口径、币种、包含范围全不一样，Agent 再聪明也加不出一个有意义的总数。
//   **可比性不是 Agent 能解决的，是行业基础设施缺的一环。谁把它补上，谁就是 Agent 的调用对象。**
//
// 本引擎做的事：把 N 份不同口径的报价拉到同一把尺子上，并**明确告诉你什么时候不能比**。
//
// ================= 四条刻意的诚实边界（请勿"优化"掉） =================
// 1. 不替任何一家估价。缺项就是缺项（gap），不猜价格、不套行业均值。
//    一旦开始猜，输出就变成"另一份报价"，而这份报价没有任何人背书。
// 2. allIn 是**已列明项的下限**，不是"你最终要付的钱"，字段即证据：lowerBoundOnly=true。
// 3. 各家 gap 集合不一致时，comparable=false 且 winner=null。
//    这时比价无意义——"缺三项的报价更便宜"是废话。宁可不给答案，也不给错答案。
// 4. 汇率必须由调用方显式提供，不内置默认汇率、不联网取数。
//    汇率是事实不是配置，内置默认值会让结论看起来确定，实际是编的。
//
// 设计原则：纯函数、无 store 依赖，便于单测与 MCP 复用；分类规则复用 QuoteXRay，避免两套词表漂移。

const qx = require('./quotexray');

const CATS = ['BASE', 'SURCHARGE', 'LOCAL', 'DEST', 'SERVICE', 'UNKNOWN'];

// 比对口径：决定"该包含哪些费用类别"。口径不同 = 苹果比橘子，引擎会直接判不可比。
const SCOPES = {
  ORIGIN: { key: 'ORIGIN', label: '起运港口径（海运费 + 附加费 + 起运港本地费 + 服务费）', cats: ['BASE', 'SURCHARGE', 'LOCAL', 'SERVICE'] },
  DOOR: { key: 'DOOR', label: '门到门口径（起运港口径 + 目的港费用）', cats: ['BASE', 'SURCHARGE', 'LOCAL', 'DEST', 'SERVICE'] },
  ALL: { key: 'ALL', label: '全部已列明项（含未分类）', cats: CATS.slice() }
};
const DEFAULT_SCOPE = 'ORIGIN';

// 各类别的"可比对性"权重：目的港费用波动最大，缺了它比出来的价最不可信
const CAT_WEIGHT = { BASE: 5, SURCHARGE: 3, LOCAL: 4, DEST: 4, SERVICE: 1, UNKNOWN: 2 };

function num(v) { const n = Number(v); return isFinite(n) ? n : 0; }
function r2(v) { return Math.round(num(v) * 100) / 100; }

/**
 * 单份报价归一化：换汇 + 分类归集 + 缺口检测。
 * @param {Object} q  { id, name, currency, tradeTerm, containerMode, fxLocked, items:[{label,amount,currency,note,basisUrl}] }
 * @param {String} baseCurrency 目标币种
 * @param {Object} fx  { USD: 7.10 } —— 表示 1 USD = 7.10 baseCurrency
 * @param {Object} scopeDef 口径定义
 */
function normalizeOne(q, baseCurrency, fx, scopeDef) {
  const qCur = String(q.currency || baseCurrency).toUpperCase();
  const items = Array.isArray(q.items) ? q.items : [];
  const fxUsed = {};
  const fxMissing = new Set();

  // 逐项换汇：币种缺失汇率时记下来，绝不静默按 1:1 处理
  const conv = items.map(it => {
    const cur = String(it.currency || qCur).toUpperCase();
    let rate = 1;
    if (cur !== baseCurrency) {
      if (Object.prototype.hasOwnProperty.call(fx, cur) && num(fx[cur]) > 0) {
        rate = num(fx[cur]); fxUsed[cur] = rate;
      } else {
        fxMissing.add(cur); rate = null;   // null = 无法折算，显式标记
      }
    }
    return {
      label: String(it.label || it.key || '').trim(),
      amount: num(it.amount),
      currency: cur,
      rate,
      converted: rate == null ? null : r2(num(it.amount) * rate),
      category: qx.classifyFee(String(it.label || it.key || ''), it.note),
      note: String(it.note || ''),
      basisUrl: it.basisUrl || it.sourceUrl || ''
    };
  });

  const byCat = {};
  conv.forEach(c => {
    if (c.converted == null) return;
    byCat[c.category] = r2((byCat[c.category] || 0) + c.converted);
  });

  // 口径内合计（lower bound：只累加已列明项）
  let subtotal = 0;
  scopeDef.cats.forEach(c => { subtotal = r2(subtotal + (byCat[c] || 0)); });

  // ---- 缺口检测：起运港必发生项（复用 XRay 的权威清单） ----
  const norm = s => String(s || '').toLowerCase().replace(/[\s（）()·・]/g, '');
  const missingItems = qx.MANDATORY_LOCAL
    .filter(m => !conv.some(c => m.words.some(w => norm(c.label).indexOf(norm(w)) >= 0)))
    .map(m => m.label);

  // ---- 缺口检测：口径内应有但完全没有的类别 ----
  const missingCats = scopeDef.cats.filter(c => !(byCat[c] > 0));

  // ---- 缺口检测：口径外却收了钱（范围错配，比价时最容易误导） ----
  const outOfScope = CATS.filter(c => !scopeDef.cats.includes(c) && byCat[c] > 0)
    .map(c => ({ category: c, categoryName: qx.CATEGORY_NAMES[c], amount: byCat[c] }));

  // 是否有海运费（没有海运费的"报价"是残缺的，不该参与比价）
  const hasBase = (byCat.BASE || 0) > 0;

  return {
    id: String(q.id || ''), name: String(q.name || q.id || ''),
    currency: qCur, tradeTerm: String(q.tradeTerm || '').toUpperCase(),
    lineCount: conv.length,
    lines: conv,
    byCategory: byCat,
    subtotal: r2(subtotal),
    fxUsed, fxMissing: Array.from(fxMissing),
    fxIncomplete: fxMissing.size > 0,
    missingItems, missingCats, outOfScope,
    hasBase,
    // 缺口指纹：用于判断各家是否"缺得一样"——这是可比性的核心判据
    gapKey: (missingItems.slice().sort().join('|') + '#' + missingCats.slice().sort().join('|')).toUpperCase()
  };
}

/**
 * 横向比价主入口。
 * @param {Object} input {
 *   quotes: [ 报价对象, ... ],        // 至少 2 份，否则返回 need_more_quotes
 *   baseCurrency: 'CNY',
 *   fx: { USD: 7.10, EUR: 7.80 },     // 必填（用到的币种必须有）
 *   scope: 'ORIGIN' | 'DOOR' | 'ALL',
 *   cargo: { origin, destPort, containerType, containerMode }   // 可选，透传给 XRay 复现
 * }
 */
function compare(input) {
  input = input || {};
  const baseCurrency = String(input.baseCurrency || 'CNY').toUpperCase();
  const fx = input.fx && typeof input.fx === 'object' ? input.fx : {};
  const scopeKey = String(input.scope || DEFAULT_SCOPE).toUpperCase();
  const scopeDef = SCOPES[scopeKey] || SCOPES[DEFAULT_SCOPE];
  const quotes = Array.isArray(input.quotes) ? input.quotes : [];
  const cargo = input.cargo || {};

  if (quotes.length < 2) {
    return { comparable: false, reason: 'need_more_quotes', message: '至少需要 2 份报价才能比价。', quoteCount: quotes.length };
  }

  // ---- 1. 逐份归一化 + 复用 XRay 做单份风险穿透 ----
  const norms = quotes.map(q => {
    const n = normalizeOne(q, baseCurrency, fx, scopeDef);
    n.xray = qx.xray({
      items: q.items || [], currency: q.currency || baseCurrency,
      tradeTerm: q.tradeTerm || cargo.tradeTerm || '',
      containerMode: q.containerMode || cargo.containerMode || '',
      containerType: cargo.containerType || '',
      origin: cargo.origin || '', destPort: cargo.destPort || '',
      fxLocked: q.fxLocked
    });
    n.riskGrade = n.xray.grade;
    n.riskScore = n.xray.riskScore;
    n.highRiskCount = n.xray.highRiskCount;
    n.risks = (n.xray.risks || []).map(r => ({ code: r.code, severity: r.severity, name: r.name }));
    return n;
  });

  // ---- 2. 可比性判定 ----
  const blockers = [];

  // 2.1 汇率缺失：无法折算的报价不参与，但会明确报告
  const fxBroken = norms.filter(n => n.fxIncomplete);
  if (fxBroken.length) {
    blockers.push({
      code: 'FX_MISSING', severity: 'BLOCKER',
      message: '以下报价含未折算币种：' + fxBroken.map(n => n.name + '(' + n.fxMissing.join(',') + ')').join('、') +
        '。请在 fx 参数中提供对应汇率（1 外币 = ? ' + baseCurrency + '）。引擎不内置默认汇率。'
    });
  }

  // 2.2 没有海运费的报价不参与比价
  const noBase = norms.filter(n => !n.hasBase);
  if (noBase.length) {
    blockers.push({
      code: 'NO_BASE_FREIGHT', severity: 'BLOCKER',
      message: '以下报价未列明海运费，不是完整报价，已排除：' + noBase.map(n => n.name).join('、')
    });
  }

  // 2.3 缺口指纹不一致 —— 最核心的诚实判定
  const gapKeys = {};
  norms.forEach(n => { gapKeys[n.gapKey] = (gapKeys[n.gapKey] || 0) + 1; });
  const gapVariants = Object.keys(gapKeys);
  const gapsConsistent = gapVariants.length === 1;
  if (!gapsConsistent) {
    blockers.push({
      code: 'SCOPE_MISMATCH', severity: 'BLOCKER',
      message: '各报价缺失的费用项不一致，横比出的价差没有意义（"少列三项的那家当然便宜"）。' +
        '请让各家补齐下列缺口后再比。',
      detail: norms.map(n => ({ name: n.name, missingItems: n.missingItems, missingCategories: n.missingCats }))
    });
  }

  const comparable = blockers.length === 0;

  // ---- 3. 排序与结论 ----
  const rankable = comparable
    ? norms.slice().sort((a, b) => a.subtotal - b.subtotal)
    : norms.slice().sort((a, b) => b.riskScore - a.riskScore);   // 不可比时按可信度排，不按价格

  const ranking = rankable.map((n, i) => {
    const cheapest = comparable && i === 0;
    return {
      rank: i + 1, id: n.id, name: n.name,
      subtotal: n.subtotal, currency: baseCurrency,
      riskGrade: n.riskGrade, riskScore: n.riskScore, highRiskCount: n.highRiskCount,
      isLowest: cheapest,
      // 低价但有高风险时，明确点出来——这是"便宜"最常见的代价
      caveat: cheapest && n.highRiskCount > 0
        ? '报价最低，但存在 ' + n.highRiskCount + ' 项高风险（' +
          n.risks.filter(r => r.severity === 'HIGH').map(r => r.name).join('、') +
          '），低价可能是缺口造成的，不是真的便宜。'
        : (comparable ? '' : '当前不可比，此排序按可信度而非价格。')
    };
  });

  const lowest = comparable ? rankable[0] : null;
  const highest = comparable ? rankable[rankable.length - 1] : null;
  const spread = lowest && highest ? r2(highest.subtotal - lowest.subtotal) : null;
  const spreadPct = (lowest && highest && lowest.subtotal > 0)
    ? Math.round(spread / lowest.subtotal * 1000) / 10 : null;

  // ---- 4. 人类可读结论 ----
  const human = [];
  if (!comparable) {
    human.push('这 ' + norms.length + ' 份报价目前**不能**直接比：' + blockers.map(b => b.message).join(' '));
    human.push('补齐后重新提交即可得到可比结论。宁可现在不给答案，也不给一个错的答案。');
  } else {
    human.push('口径：' + scopeDef.label + '；币种已统一折算为 ' + baseCurrency + '。');
    human.push('最低：' + lowest.name + ' ' + lowest.subtotal + ' ' + baseCurrency +
      '；最高：' + highest.name + ' ' + highest.subtotal + ' ' + baseCurrency +
      '；价差 ' + spread + ' ' + baseCurrency + '（' + spreadPct + '%）。');
    human.push('注意：上述金额为**已列明项合计的下限**（lowerBoundOnly），不代表最终应付金额；' +
      '各家共同缺失的费用项不参与差异计算，但会实际发生。');
    const risky = rankable.filter(n => n.highRiskCount > 0);
    if (risky.length) {
      human.push('存在高风险项：' + risky.map(n => n.name + '（' + n.risks.filter(r => r.severity === 'HIGH').map(r => r.name).join('、') + '）').join('；') + '。');
    }
  }

  return {
    meta: {
      engine: 'QuoteCompare', version: '1.0',
      generatedAt: new Date().toISOString(),
      baseCurrency, scope: scopeKey, scopeLabel: scopeDef.label,
      cargo: {
        origin: cargo.origin || '', destPort: cargo.destPort || '',
        containerType: cargo.containerType || '', containerMode: cargo.containerMode || ''
      },
      // 边界声明：与项目一贯风格一致，明确写出本引擎不做什么
      disclaimer: '本引擎只做口径归一化与缺口比对，不替任何一方估价、不预测最终费用、不构成议价建议。' +
        '缺项一律标注为缺口，不套用行业均值填充。'
    },
    comparable,
    blockers,
    quoteCount: norms.length,
    quotes: norms.map(n => ({
      id: n.id, name: n.name, currency: n.currency, tradeTerm: n.tradeTerm,
      lineCount: n.lineCount,
      byCategory: n.byCategory,
      subtotal: n.subtotal,
      lowerBoundOnly: true,
      fxUsed: n.fxUsed,
      missingItems: n.missingItems,
      missingCategories: n.missingCats,
      outOfScope: n.outOfScope,
      riskGrade: n.riskGrade, riskScore: n.riskScore, highRiskCount: n.highRiskCount,
      risks: n.risks,
      xray: {
        grade: n.xray.grade, riskScore: n.xray.riskScore,
        summary: n.xray.summary && n.xray.summary.human ? n.xray.summary.human : []
      }
    })),
    ranking,
    verdict: comparable ? {
      winnerId: lowest.id, winnerName: lowest.name,
      winnerSubtotal: lowest.subtotal, currency: baseCurrency,
      spread, spreadPct,
      confidence: gapVariants.length === 1 && norms.every(n => n.highRiskCount === 0) ? 'HIGH' : (norms.some(n => n.highRiskCount > 0) ? 'LOW' : 'MEDIUM'),
      why: '在' + scopeDef.label + '下，各报价缺口一致，最低价为 ' + lowest.name + '。' +
        (norms.some(n => n.highRiskCount > 0) ? '但有报价存在高风险项，建议先补齐再定标。' : '且未发现高风险项。')
    } : {
      winnerId: null, winnerName: null, winnerSubtotal: null,
      confidence: 'NONE',
      why: '报价口径不一致，无法给出可比结论。'
    },
    human
  };
}

module.exports = { SCOPES, CATS, CAT_WEIGHT, DEFAULT_SCOPE, normalizeOne, compare };
