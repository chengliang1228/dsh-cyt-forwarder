'use strict';
// ai-credits.js — DeepSeek 积分计费唯一权威（2026-11-30）
//
// 设计原点（用户拍板）：
//   1. 套餐价格不变（2999/9999），赠送积分作为权益；积分单独可买，像 WorkBuddy 充值。
//   2. 1 积分 = ¥0.01 平台售价；每次调用按 DeepSeek 真实 usage × 官方单价 × (1+毛利) 扣积分。
//      用越贵的功能扣越多积分 —— 成本 100% 兜住，杜绝「高峰跑 v4-pro 输出把平台跑亏」。
//   3. 所有价格/时段/权重集中本文件，改一处全站生效；前端只读后端下发的展示值，不自己算。
//
// 官方价格口径（2026-11-30 核对 api-docs.deepseek.com，人民币）：
//   flash:    缓存命中 闲0.02/峰0.04，未命中 闲1/峰2，输出 闲4/峰8
//   v4-pro:   缓存命中 闲0.15/峰0.30，未命中 闲4.5/峰9，输出 闲13.5/峰27
//   高峰 = UTC 01:00-04:00 与 06:00-10:00 工作日（北京时间 09-12、14-18 工作日），
//          周末与中国法定节假日全天闲时；闲时价 = 高峰价一半。
//   注：官网现以美元标价（flash 未命中闲 $0.15、v4-pro 输出闲 $1.98），按 ~7.2 汇率
//       与人民币口径一致；我们按人民币计价与用户截图保持一致，汇率波动由毛利吸收。

const MARKUP = 1.15;                 // 固定毛利 15%（用户要求「利润低一些」）
const CENTS_PER_CREDIT = 1;          // 1 积分 = ¥0.01 = 1 分
// 价格单位：元 / 百万 tokens
const PRICE = {
  flash: {
    cacheHit:   { off: 0.02, peak: 0.04 },
    cacheMiss:  { off: 1,    peak: 2    },
    output:     { off: 4,    peak: 8    }
  },
  'v4-pro': {
    cacheHit:   { off: 0.15, peak: 0.30 },
    cacheMiss:  { off: 4.5,  peak: 9    },
    output:     { off: 13.5, peak: 27   }
  }
};
// 模型别名归一（外部可能传 deepseek-flash / deepseek-v4-pro / flash / v4-pro）
function normalizeModel(model) {
  const s = String(model || '').toLowerCase();
  if (s.indexOf('v4-pro') >= 0 || s === 'pro') return 'v4-pro';
  return 'flash';
}
// 标准 Token 权重（flash 闲时未命中输入 = 1 标准 Token = ¥1/百万）
const STD_WEIGHT = {
  flash:    { cacheHit: { off: 0.02, peak: 0.04 }, cacheMiss: { off: 1, peak: 2 }, output: { off: 4, peak: 8 } },
  'v4-pro': { cacheHit: { off: 0.15, peak: 0.30 }, cacheMiss: { off: 4.5, peak: 9 }, output: { off: 13.5, peak: 27 } }
};

/** 是否高峰时段。UTC 01-04 / 06-10 且周一至周五；其余（含周末）闲时。
 *  中国法定节假日：通过 CHINA_HOLIDAYS（YYYY-MM-DD，UTC 日期）覆盖，可由环境变量注入。
 *  默认不内置节假日表——宁可按高峰计价（多扣积分）也不少扣，成本兜底优先。 */
const CHINA_HOLIDAYS = new Set(String(process.env.CHINA_HOLIDAYS || '').split(',').map(s => s.trim()).filter(Boolean));
function isPeak(at) {
  const d = new Date(at || Date.now());
  const day = d.getUTCDay();                       // 0=周日 6=周六
  if (day === 0 || day === 6) return false;
  const isoDay = d.toISOString().slice(0, 10);
  if (CHINA_HOLIDAYS.has(isoDay)) return false;
  const h = d.getUTCHours();
  return (h >= 1 && h < 4) || (h >= 6 && h < 10);
}

/** 解析 DeepSeek usage → 分项 token 数。
 *  completion_tokens 已含 reasoning tokens（思考模式），直接用不再重复加。
 *  cached_tokens 是 prompt_tokens 的子集，未命中 = 总输入 − 命中。 */
function parseUsage(usage) {
  const u = usage || {};
  const prompt = Math.max(0, Number(u.prompt_tokens) || 0);
  const cached = Math.min(prompt, Math.max(0, Number((u.prompt_tokens_details || {}).cached_tokens) || 0));
  const output = Math.max(0, Number(u.completion_tokens) || 0);
  return { promptTokens: prompt, cachedTokens: cached, uncachedTokens: prompt - cached, outputTokens: output };
}

/** 计算本次真实成本（元）与应扣积分（唯一口径）。
 *  @returns {{model,peak,tokens,costYuan,credits,stdTokens,breakdown}}
 */
function charge(usage, model, at) {
  const m = normalizeModel(model);
  const peak = isPeak(at);
  const tokens = parseUsage(usage);
  const tbl = PRICE[m];
  const per = k => tbl[k][peak ? 'peak' : 'off'];
  const costYuan =
    tokens.cachedTokens  / 1e6 * per('cacheHit') +
    tokens.uncachedTokens / 1e6 * per('cacheMiss') +
    tokens.outputTokens   / 1e6 * per('output');
  // 积分 = ceil(真实成本元 × 100 × 毛利系数)，向上取整保证不亏
  const credits = Math.ceil(costYuan * 100 * MARKUP - 1e-9);
  const w = STD_WEIGHT[m];
  const stdTokens =
    tokens.cachedTokens  * w.cacheHit[peak ? 'peak' : 'off'] +
    tokens.uncachedTokens * w.cacheMiss[peak ? 'peak' : 'off'] +
    tokens.outputTokens   * w.output[peak ? 'peak' : 'off'];
  return {
    model: m, peak, tokens,
    costYuan: Math.round(costYuan * 1e8) / 1e8,
    credits,
    stdTokens: Math.round(stdTokens),
    breakdown: {
      cacheHit:  tokens.cachedTokens  / 1e6 * per('cacheHit'),
      cacheMiss: tokens.uncachedTokens / 1e6 * per('cacheMiss'),
      output:    tokens.outputTokens   / 1e6 * per('output')
    }
  };
}

/** 固定档位积分表（用户拍板 2026-12-01）：话术/方案 闲3峰6，线索解析 闲2峰4。
 *  定价依据：按 DeepSeek 官方价算【最坏输入拉满 + 高峰 + 全未命中】仍不亏：
 *    draft  峰最坏 ≈¥0.0124 → 6 积分售价 ¥0.06（成本预算 ¥0.052）✓
 *    plan   峰最坏 ≈¥0.0148 → 6 积分 ✓
 *    parse  峰最坏 ≈¥0.0186 → 4 积分售价 ¥0.04（成本预算 ¥0.035）✓
 *  缓存命中省下的成本归平台——这正是「静态前缀缓存优化」的商业价值。
 *  未登记用途返回 null → 仍走原来的按量计费（向后兼容，不误伤未来新功能）。 */
const FIXED_PRICE = {
  prospect_draft: { off: 3, peak: 6 },
  prospect_plan:  { off: 3, peak: 6 },
  prospect_parse: { off: 2, peak: 4 },
  // 2026-12-01：需求雷达写回复。输入=原帖+信号+我方航线（≤1500 token），输出两段话术（≤600 token），
  // 与 draft 同档成本结构，故同价。
  radar_reply:    { off: 3, peak: 6 },
  // 2026-12-15：HS 归类 AI 增强（仅 demo 命中不足时补候选，输入≤300、输出≤600 token），与 parse 同量级。
  hs_ai:          { off: 2, peak: 4 }
};

/** 某用途在时刻 at 的固定积分；未登记返回 null。 */
function fixedCredits(purpose, at) {
  const t = FIXED_PRICE[String(purpose || '')];
  if (!t) return null;
  const peak = isPeak(at);
  return { credits: peak ? t.peak : t.off, peak: peak, fixed: true };
}

/** 高峰固定积分（预扣/预算闸门用最坏档，防跨时段少扣）。 */
function fixedPeak(purpose) {
  const t = FIXED_PRICE[String(purpose || '')];
  return t ? t.peak : 0;
}

/** 缓存命中汇总（监控闭环）：从 aiUsage 行数组算命中率，供积分页与告警使用。
 *  命中率 = 命中 token / 输入 token；缓存默认开启，命中价仅为未命中价的 1/50，
 *  命中率骤降意味着提示词前缀被无意改动（静默失效），必须可观测。 */
function cacheStats(rows) {
  let prompt = 0, cached = 0, calls = 0, savedYuan = 0;
  (Array.isArray(rows) ? rows : []).forEach(r => {
    const t = r && r.tokens;
    if (!t) return;
    const p = Math.max(0, Number(t.promptTokens) || 0);
    const c = Math.min(p, Math.max(0, Number(t.cachedTokens) || 0));
    prompt += p; cached += c; calls++;
    const b = r.breakdown || {};
    // breakdown.cacheHit 是本次命中部分按命中价的真实成本；按未命中价重算差额 = 节省额
    const missRate = Number((PRICE[r.model] || PRICE.flash).cacheMiss.off) || 0;
    savedYuan += Math.max(0, c / 1e6 * missRate - (Number(b.cacheHit) || 0));
  });
  return {
    calls,
    promptTokens: prompt,
    cachedTokens: cached,
    missTokens: prompt - cached,
    hitRate: prompt > 0 ? Math.round(cached / prompt * 1000) / 10 : 0,
    savedYuan: Math.round(savedYuan * 10000) / 10000
  };
}

// 预扣固定按高峰判定：取一个已知的工作日高峰 UTC 时刻（周二 02:00Z）
const PEAK_ANCHOR = Date.UTC(2026, 10, 3, 2, 0, 0);

/** 预估积分上限（调用前预扣用）：按最坏情况（全未命中 + 高峰 + 给定 token 上限）。
 *  默认 8K 输入 / 4K 输出，足够客户开发的单轮 LLM 调用；调用方按需传。 */
function reserveEstimate(model, maxInput, maxOutput) {
  const m = normalizeModel(model);
  const uncached = Math.max(0, Number(maxInput) || 8000);
  const output = Math.max(0, Number(maxOutput) || 4000);
  // 用 charge 的真实口径算最坏值（高峰），避免此处与 charge 漂移——传标准 usage 键名
  const worst = charge({ prompt_tokens: uncached, completion_tokens: output }, m, PEAK_ANCHOR);
  return { credits: worst.credits, model: m, worst, peakForced: true };
}

// 套餐赠送积分（价格集中一处）
const PLAN_GRANT_CREDITS = { FREE: 1000, BASIC: 20000, PRO: 100000 };
// 积分包（¥0.01/积分）
const CREDIT_PACKS = {
  PACK_1K:  { credits: 1000,  priceCents: 1000 },
  PACK_5K:  { credits: 5000,  priceCents: 5000 },
  PACK_10K: { credits: 10000, priceCents: 10000 },
  PACK_50K: { credits: 50000, priceCents: 50000 }
};
const CREDIT_PRICE_CENTS_PER = 1;   // 自定义：¥0.01/积分
const CREDIT_PACK_MIN = 1000;
const CREDIT_PACK_MAX = 1000000;

/** 平台标识手机号（与 routes-membership.js DEFAULT_PLATFORM_OWNER_PHONES 同源；
 *  支持 PLATFORM_OWNER_PHONES 环境变量追加）。绝不用 role==='ADMIN' 单独判平台身份——
 *  租户主账户可把本公司子账号提成 ADMIN（routes-system.js 可分配角色含 ADMIN）。 */
const PLATFORM_PHONES = (function () {
  const defaults = ['13800000000', '15000103029'];
  const env = String(process.env.PLATFORM_OWNER_PHONES || '').trim();
  return Array.from(new Set(defaults.concat(env ? env.split(/[,，\s]+/).filter(Boolean) : [])));
})();
function isPlatformPhone(user) {
  return !!(user && user.phone && PLATFORM_PHONES.indexOf(String(user.phone)) >= 0);
}

/** 平台自有账号 / 用户本人不限量（仍记录真实用量）。 */
function isCreditsUnlimited(user) {
  if (!user) return false;
  if (isPlatformPhone(user)) return true;                                 // 平台手机号白名单（含 15000103029 用户本人）
  if (user.isOwner === true && user.isMain === true) return true;         // 平台自有公司主账户
  return false;
}

module.exports = {
  MARKUP, PRICE, STD_WEIGHT, FIXED_PRICE, PLAN_GRANT_CREDITS, CREDIT_PACKS,
  CREDIT_PRICE_CENTS_PER, CREDIT_PACK_MIN, CREDIT_PACK_MAX,
  normalizeModel, isPeak, parseUsage, charge, reserveEstimate, cacheStats, fixedCredits, fixedPeak,
  isCreditsUnlimited, isPlatformPhone
};
