'use strict';
// ==========================================================================
// 拼舱分摊 CoLoad（第十期）· 业务逻辑
// --------------------------------------------------------------------------
// **为什么先做「分摊计算器」，而不是「拼舱撮合板」**
//
//   直觉方案是做一个板子：各家把要拼的货挂上来，系统凑箱、撮合成交。
//   但撮合型产品有个绕不开的冷启动死穴——板上没货就是个空页面，
//   而「有货」这件事恰恰是它自己要解决的问题。第八期的同行甩货板同样受此约束。
//
//   而「分摊怎么算」是**每一票拼舱当下就要解决的问题，且单人就能用**：
//   一家货代自己就能先把账算清楚，再拿这个结果去问同行拼不拼。
//   所以这里先交付可复算的尺子，撮合留到真的有人在用之后再做。
//
// 行业事实（本项目内已多次验证，见 dest.js）：
//   拼箱（LCL）是「低海运费、高目的港费」的重灾区——
//   目的港 CFS 拆箱费、洗箱费按 CBM / 运费吨计收且带最低收费，
//   「海运费低不代表落地成本低」。拼成整箱（FCL）是规避这类费用的直接办法。
//   而拼舱最容易扯皮的恰恰是钱怎么摊：凭什么我摊这么多？
//
// 刻意边界（继承 TrustScore / QuoteCompare 的同一套哲学）：
//   1. **装不下就是装不下**：超限时不给分摊数，绝不「按理想情况折算」出一个假结果；
//   2. **危险 / 冷冻货与普货混拼是拒绝计算，不是给个警告了事**——这是安全红线，不是偏好；
//   3. **不内置任何费率和汇率**，全部由调用方显式提供；
//   4. 装载率低只给数据和提示，**不替用户拍板该不该拼**。
// ==========================================================================

// —— 箱型参考值 ——
// 为标准箱型的常用参考值。实际以箱体标注、船司与航线限重为准：
// 部分航线/堆场/公路段限重比这里更严，超限时应以实际限重为准重新判。
const BOXES = {
  '20GP': { cbm: 28, payloadKg: 28000, name: '20 尺普通箱' },
  '40GP': { cbm: 58, payloadKg: 26000, name: '40 尺普通箱' },
  '40HQ': { cbm: 68, payloadKg: 26000, name: '40 尺高箱' },
  '45HQ': { cbm: 78, payloadKg: 27000, name: '45 尺高箱' }
};
const BOX_KEYS = Object.keys(BOXES);

// —— 混拼隔离规则 ——
// 危险品：不得与任何其它货类同箱（含不同类别危险品之间）。
// 冷冻货：需整箱控温，不得与任何非冷冻货同箱。
// 这两条是**硬拒绝**，不是提示——出了事是按安全事故算的，不是按纠纷算的。
const NO_MIX = ['危险品', '冷冻货'];
// 敏感货：不拒绝（现实中确实混装），但给提示要求各方书面确认责任划分。
const WARN_MIX = ['敏感货', '超限货'];

// 低装载率阈值：低于此值时，按整箱摊下来的单位成本通常不比拼箱划算。
// 只给提示，不下结论——划不划算还取决于拼箱那边的目的港费率，本模块看不到。
const LOW_UTIL = 0.6;

function num(v, d) {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}
function r2(n) {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

// ---- 严格数值校验（金额正确性护栏）--------------------------------------
// 背景（真实缺陷）：本模块原先对所有数值一律走 num(v, 0)，
// 于是 NaN / Infinity / "abc" / null / "十立方米" 全部被**静默当成 0**。
// 后果不是报错，而是输出一份看起来完全正常、钱却是错的分摊方案：
//   · perBoxCosts 金额填 "abc" → 总额 0，各家应付 0 元；
//   · 某家 cbm 填 "十立方米"（真实存在的录单方式）→ 体积按 0 计，
//     该家 RT 只剩毛重吨，少摊一大半钱，且页面不会有任何提示。
// 分摊器是收钱依据。宁可明确拒绝，也不能把无效输入当 0 静默通过。
// JS 的隐式转换陷阱：Number([]) === 0、Number([5000]) === 5000、Number(true) === 1。
// 于是 amount 收到一个数组也会被"算"出钱来。只接受 number 与 string 两种标量。
function isScalar(v) {
  return typeof v === 'number' || typeof v === 'string';
}
/** 金额：必须是有限数字；非有限一律拒绝（负数另议，见下） */
function amt(v, path) {
  if (v === '' || v === null || v === undefined) {
    throw Object.assign(new Error(path + ' 未填写金额（收到 ' + JSON.stringify(v) + '）。' +
      '缺金额请直接删掉这一条费用，不要填空——空值会被当成 0，算出来的分摊没人能拿去收款。'),
      { code: 'invalid_amount', status: 422, extra: { path: path, received: v } });
  }
  if (!isScalar(v)) {
    throw Object.assign(new Error(path + ' 不是数字（收到 ' + JSON.stringify(v) + '）。' +
      '金额只接受数字或数字字符串。'),
      { code: 'invalid_amount', status: 422, extra: { path: path, received: v } });
  }
  const n = Number(v);
  if (!Number.isFinite(n)) {
    throw Object.assign(new Error(path + ' 不是有效金额（收到 ' + JSON.stringify(v) + '）。' +
      '请填写数字，且不要用千分位逗号、币种符号或中文数字。'),
      { code: 'invalid_amount', status: 422, extra: { path: path, received: v } });
  }
  return n;
}
/** 体积/重量：物理尺寸，不能为负，也不能是非数字 */
function dim(v, path) {
  if (v === '' || v === null || v === undefined) return 0; // 允许留空，由 missing_volume_or_weight 兜底
  if (!isScalar(v)) {
    throw Object.assign(new Error(path + ' 不是数字（收到 ' + JSON.stringify(v) + '）。'),
      { code: 'invalid_dimension', status: 422, extra: { path: path, received: v } });
  }
  const n = Number(v);
  if (!Number.isFinite(n)) {
    throw Object.assign(new Error(path + ' 不是有效数值（收到 ' + JSON.stringify(v) + '）。' +
      '体积请填立方米数字、毛重请填公斤数字；中文与单位后缀无法参与分摊计算。'),
      { code: 'invalid_dimension', status: 422, extra: { path: path, received: v } });
  }
  if (n < 0) {
    throw Object.assign(new Error(path + ' 为负数（' + n + '）。体积与毛重不存在负值，请核对是否填反或多了负号。'),
      { code: 'invalid_dimension', status: 422, extra: { path: path, received: v } });
  }
  return n;
}
/** 运费吨 RT = max(体积 m³, 毛重吨)。拼箱与拼舱分摊的行业通用基准。 */
function rtOf(cbm, grossKg) {
  return Math.max(num(cbm, 0), num(grossKg, 0) / 1000);
}

/**
 * 拼舱分摊主函数。
 *
 * @param {Object} b
 * @param {string} b.boxType                箱型，见 BOX_KEYS
 * @param {string} b.baseCurrency           统一币种（如 'CNY'）
 * @param {Array}  b.perBoxCosts            按箱收取、需各家分摊的费用
 *                                          [{label, amount, currency?}]
 * @param {Array}  b.parties                参与方
 *                                          [{name, cbm, grossKg, cargoType?, ownCosts?[{label,amount}]}]
 * @param {Object} [b.fx]                   可选汇率表；不提供时要求所有费用同币种
 * @returns {Object} 见文件末尾说明
 */
function quote(b) {
  const boxType = String((b && b.boxType) || '').trim();
  const box = BOXES[boxType];
  if (!box) {
    throw Object.assign(new Error('未知箱型：' + boxType + '（可选：' + BOX_KEYS.join(' / ') + '）'),
      { code: 'unknown_box_type', status: 422, extra: { allowed: BOX_KEYS } });
  }

  const parties = (b && Array.isArray(b.parties)) ? b.parties : [];
  if (parties.length < 2) {
    throw Object.assign(new Error('拼舱至少要 2 个参与方（1 家不构成拼舱）'),
      { code: 'too_few_parties', status: 422 });
  }

  const baseCurrency = String((b && b.baseCurrency) || '').trim();
  if (!baseCurrency) {
    throw Object.assign(new Error('必须显式给出 baseCurrency——本模块不猜结算币种'),
      { code: 'currency_required', status: 422 });
  }

  const fx = (b && b.fx && typeof b.fx === 'object') ? b.fx : null;

  // —— 逐方校验与汇总 ——
  const rows = parties.map(function (p, i) {
    const who = '第 ' + (i + 1) + ' 家（' + ((p && p.name) || '未命名') + '）';
    const cbm = dim(p && p.cbm, who + ' 的 cbm（体积 m³）');
    const grossKg = dim(p && p.grossKg, who + ' 的 grossKg（毛重 kg）');
    if (cbm <= 0 && grossKg <= 0) {
      throw Object.assign(new Error('第 ' + (i + 1) + ' 家（' + ((p && p.name) || '未命名') + '）必须给出体积或毛重'),
        { code: 'missing_volume_or_weight', status: 422 });
    }
    const cargoType = String((p && p.cargoType) || '普货').trim();
    return {
      name: String((p && p.name) || ('第 ' + (i + 1) + ' 家')).trim(),
      cargoType: cargoType,
      cbm: cbm,
      grossKg: grossKg,
      rt: rtOf(cbm, grossKg),
      ownCosts: Array.isArray(p && p.ownCosts) ? p.ownCosts : []
    };
  });

  // —— 硬拒绝：混拼隔离 ——
  const blockers = [];
  const presentTypes = [];
  rows.forEach(function (r) { if (presentTypes.indexOf(r.cargoType) < 0) presentTypes.push(r.cargoType); });

  NO_MIX.forEach(function (bad) {
    if (presentTypes.indexOf(bad) < 0) return;
    const others = presentTypes.filter(function (t) { return t !== bad; });
    // 只有一种 NO_MIX 类型且全是它自己，仍然是"危险品拼危险品"，同样拒绝——
    // 不同类别危险品之间的隔离要求更复杂，本模块不具备判断能力，宁可拒绝。
    blockers.push({
      code: 'INCOMPATIBLE_CARGO',
      message: '「' + bad + '」不得与其它货类同箱，' +
        (others.length ? '本次还包含：' + others.join('、') + '。' : '即使同类之间本模块也不判断（不同类别危险品隔离要求更复杂）。') +
        '这是安全红线，不是偏好——本模块拒绝给出分摊结果。',
      detail: { forbiddenType: bad, presentTypes: presentTypes }
    });
  });

  // —— 容量校验 ——
  const totalCbm = r2(rows.reduce(function (s, r) { return s + r.cbm; }, 0));
  const totalKg = r2(rows.reduce(function (s, r) { return s + r.grossKg; }, 0));
  const totalRt = r2(rows.reduce(function (s, r) { return s + r.rt; }, 0));

  if (totalCbm > box.cbm) {
    blockers.push({
      code: 'OVER_VOLUME',
      message: '总体积 ' + totalCbm + ' m³ 超出 ' + boxType + ' 容积 ' + box.cbm + ' m³（超出 ' +
        r2(totalCbm - box.cbm) + ' m³）。装不下就是装不下，不给出分摊数。',
      detail: { totalCbm: totalCbm, limit: box.cbm }
    });
  }
  if (totalKg > box.payloadKg) {
    blockers.push({
      code: 'OVER_WEIGHT',
      message: '总毛重 ' + totalKg + ' kg 超出 ' + boxType + ' 参考载重 ' + box.payloadKg +
        ' kg（超出 ' + r2(totalKg - box.payloadKg) + ' kg）。注意部分航线限重更严。',
      detail: { totalKg: totalKg, limit: box.payloadKg }
    });
  }

  // —— 费用归集 ——
  function toBase(amount, currency, path) {
    const a = amt(amount, path);
    const cur = String(currency || baseCurrency).trim();
    if (cur === baseCurrency) return a;
    if (!fx) {
      throw Object.assign(new Error('费用币种 ' + cur + ' 与结算币种 ' + baseCurrency +
        ' 不一致，且未提供该币种汇率——本模块不内置汇率'),
        { code: 'fx_required', status: 422, extra: { currency: cur, baseCurrency: baseCurrency } });
    }
    const rate = Number(fx[cur]);
    if (!Number.isFinite(rate)) {
      throw Object.assign(new Error('币种 ' + cur + ' 的汇率不是有效数字（收到 ' + JSON.stringify(fx[cur]) + '）。'),
        { code: 'invalid_fx', status: 422, extra: { currency: cur, received: fx[cur] } });
    }
    if (rate <= 0) {
      throw Object.assign(new Error('币种 ' + cur + ' 的汇率必须为正数（收到 ' + rate + '）。'),
        { code: 'fx_required', status: 422, extra: { currency: cur, baseCurrency: baseCurrency } });
    }
    return a * rate;
  }

  const perBoxCosts = Array.isArray(b.perBoxCosts) ? b.perBoxCosts : [];
  // 负金额不拒绝：折扣/返佣确实是负数，本模块不替用户否定。但要显式提示，避免符号填反看不出来。
  const negativeCosts = [];
  const perBoxTotal = perBoxCosts.reduce(function (s, c, i) {
    const a = toBase(c && c.amount, c && c.currency,
      'perBoxCosts[' + i + ']（' + ((c && c.label) || '未命名') + '）的 amount');
    if (a < 0) negativeCosts.push({ label: (c && c.label) || ('第 ' + (i + 1) + ' 项'), amount: r2(a) });
    return s + a;
  }, 0);

  const feasible = blockers.length === 0;
  const warnings = [];

  // —— 分摊（仅在可装时给出） ——
  const outParties = rows.map(function (r) {
    const sharePct = totalRt > 0 ? r.rt / totalRt : 0;
    const own = r.ownCosts.reduce(function (s, c, j) {
      const a = toBase(c && c.amount, c && c.currency,
        r.name + ' 的 ownCosts[' + j + ']（' + ((c && c.label) || '未命名') + '）的 amount');
      if (a < 0) negativeCosts.push({ label: r.name + ' 的 ' + ((c && c.label) || ('第 ' + (j + 1) + ' 项')), amount: r2(a) });
      return s + a;
    }, 0);
    const base = {
      name: r.name,
      cargoType: r.cargoType,
      cbm: r.cbm,
      grossKg: r.grossKg,
      rt: r2(r.rt),
      sharePct: r2(sharePct * 100),
      ownCostsTotal: r2(own)
    };
    if (!feasible) return base;
    return Object.assign(base, {
      shareAmount: r2(perBoxTotal * sharePct),
      totalPayable: r2(perBoxTotal * sharePct + own),
      unitPerRt: r.rt > 0 ? r2((perBoxTotal * sharePct) / r.rt) : null,
      unitPerCbm: r.cbm > 0 ? r2((perBoxTotal * sharePct) / r.cbm) : null
    });
  });

  // 尾差：四舍五入后各方分摊之和与总额可能差几分钱。
  // 摊不平是常态，明确列出来让各方约定谁承担，而不是悄悄抹平。
  let tailDiff = null;
  if (feasible) {
    const summed = outParties.reduce(function (s, p) { return s + p.shareAmount; }, 0);
    tailDiff = r2(perBoxTotal - summed);
  }

  // 尾差归属建议：只报 tailDiff 一个数字时，用户（尤其新手）会卡在「那这 1 分钱算谁的」。
  // 这是「给了数据、没给判断」，等于把最后一步甩回给用户。
  // 建议给份额最大的一方——基数最大，几分钱摊到它单位成本上影响最小；
  // 也免得为了 1 分钱再单独收一次款（收款本身也有成本）。
  // 注意这仍是**建议**而非自动抹平：改谁的金额由用户决定，引擎不代劳。
  let tailDiffCarrier = null;
  if (tailDiff) {
    const biggest = outParties.reduce(function (a, b) {
      return (b.shareAmount > a.shareAmount) ? b : a;
    });
    tailDiffCarrier = {
      name: biggest.name,
      amount: tailDiff,
      reason: '建议由份额最大的一方承担：其分摊基数最大，这几分钱摊到单位成本上影响最小；' +
        '也避免为了 1 分钱再单独收一次款。若各方另有约定，按约定调整即可。'
    };
  }

  const volUtil = box.cbm > 0 ? totalCbm / box.cbm : 0;
  const wtUtil = box.payloadKg > 0 ? totalKg / box.payloadKg : 0;

  if (feasible && volUtil < LOW_UTIL) {
    warnings.push({
      code: 'LOW_UTILIZATION',
      message: '体积装载率仅 ' + r2(volUtil * 100) + '%，按整箱摊下来的单位成本未必比走拼箱便宜。' +
        '是否划算还取决于拼箱那边的目的港费率（CFS、洗箱按运费吨计收且带最低收费），' +
        '本模块看不到那一半数据，因此不替你下结论。'
    });
  }
  if (negativeCosts.length) {
    warnings.push({
      code: 'NEGATIVE_COST',
      message: '以下费用金额为负数：' + negativeCosts.map(function (n) {
        return n.label + '（' + n.amount + '）';
      }).join('、') + '。折扣/返佣为负数是正常的，但请确认不是符号填反——' +
        '负数会直接减少总分摊额，各家应付随之变少。'
    });
  }
  WARN_MIX.forEach(function (t) {
    if (presentTypes.indexOf(t) < 0) return;
    warnings.push({
      code: 'MIX_NEEDS_AGREEMENT',
      message: '本箱含「' + t + '」，与普货混装前请各方书面确认责任划分与查验风险兜底。'
    });
  });
  warnings.push({
    code: 'NOT_A_LOADING_PLAN',
    message: '本计算只按体积与毛重合计判断，不做实际配载可行性判断（单件尺寸、重心、堆叠、' +
      '港口限重均以实际为准）。'
  });

  return {
    feasible: feasible,
    boxType: boxType,
    boxName: box.name,
    baseCurrency: baseCurrency,
    basis: 'RT（运费吨 = max(体积 m³, 毛重吨)）',
    totals: {
      cbm: totalCbm,
      grossKg: totalKg,
      rt: totalRt,
      volumeUtilPct: r2(volUtil * 100),
      weightUtilPct: r2(wtUtil * 100)
    },
    capacity: { cbmLimit: box.cbm, payloadKgLimit: box.payloadKg },
    remaining: {
      cbm: r2(Math.max(0, box.cbm - totalCbm)),
      kg: r2(Math.max(0, box.payloadKg - totalKg))
    },
    perBoxCostsTotal: r2(perBoxTotal),
    tailDiff: tailDiff,
    tailDiffCarrier: tailDiffCarrier,
    parties: outParties,
    blockers: blockers,
    warnings: warnings
  };
}

module.exports = {
  BOXES, BOX_KEYS, NO_MIX, WARN_MIX, LOW_UTIL,
  rtOf, quote
};
