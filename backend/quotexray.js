'use strict';
// Agent 时代 · L2 可信层：QuoteXRay 报价穿透引擎（docs/agent-era-blueprint.md §3.3.2）
//
// 战略依据：
//   Collison 举的例子是「预订流程末尾被推销的溢价保险」——利用的是消费者已经投入沉没成本、
//   懒得再比。货代版的同一手法是「低价揽货、高价收尾」：先报一个裸海运费，货上了船，
//   再甩出 THC/文件费/目的港换单费/拥堵费一堆账单，货主不付钱拿不到货。
//   中国国际货运代理协会 2026 年 3–7 月监测：72.3% 的投诉源于隐形收费/渠道掉包/责任推诿。
//
//   本引擎做的事，是让「任何一份报价」都能被拆开、被逐项溯源、被判定风险，
//   并生成一份带签名的全包价承诺（All-in Commitment）。
//   主动把报价拆穿 = 主动放弃信息差收益。这是反直觉但正确的选择：
//   在 agent 时代，敢被穿透本身就是最强的差异化——坏货代不敢接这个接口。
//
// 设计原则：
//   · 纯函数、无 store 依赖（除签名密钥），便于单测与复用；
//   · 分类/风险规则全部外置为常量表，业务可持续扩充而不动主流程；
//   · 只做「提示与判定」，绝不擅自改价——最终定价权永远在货代手里。

const crypto = require('crypto');

// ================= 费用分类词表 =================
// 顺序即优先级：先命中者归类。中文为主，兼容常见英文缩写（货代报价混写是常态）。
const FEE_DICT = [
  // ① 海运费（基础干线）
  { cat: 'BASE', words: ['海运费', '海运运费', '基本运费', '基本海运费', '干线运费', '主运费', 'ocean freight', 'oceanfreight', ' o/f', 'o/f', 'base rate', 'freight charge'] },
  // ② 附加费（船司收取、随市场浮动）
  { cat: 'SURCHARGE', words: ['燃油附加费', '燃油费', '旺季附加费', '货币贬值附加费', '紧急燃油', '低硫油', '中转费', '转船费', '战争险', '运河费', '巴拿马', '苏伊士', '港口拥挤费', '拥堵附加费', '超重附加费', '超长附加费', '选港费', '变更卸货港', 'baf', 'caf', 'faf', 'pss', 'ebs', 'lss', 'wrs', 'gri', 'thc(destination)', 'surcharge'] },
  // ③ 本地费（起运港端，必发生）
  { cat: 'LOCAL', words: ['码头操作费', '码头费', '文件费', '单证费', '铅封费', '封条费', '舱单费', '申报费', '报关费', '报检费', '拖车费', '运输费', '装箱费', '内装费', '港建费', '港务费', '理货费', '称重费', '电放费', '改单费', '查验费', '熏蒸费', '商检费', '仓储费', '堆存费', '进场费', '预约费', 'thc', 'doc fee', 'document fee', 'seal', 'edi', 'ams', 'ens', 'isf', 'vgm', 'customs', 'trucking', 'pickup', 'handling'] },
  // ④ 目的港费用（"目的港高收"的高发区，单独成类，重点盯）
  { cat: 'DEST', words: ['目的港', '目的地', '到港费', '拆箱费', '换单费', '提货费', '滞港费', '滞箱费', '免箱期', '免堆期', '清关费(目的', '派送费', '送货费', 'dthc', 'demurrage', 'detention', 'destination', 'discharge', 'delivery order', 'd/o fee', 'do fee', 'import', 'consignee'] },
  // ⑤ 货代服务费（货代自己的收入，应当光明正大地列）
  { cat: 'SERVICE', words: ['代理费', '服务费', '操作费', '手续费', '管理费', '咨询费', '佣金', '利润', '服务费(货代', 'agency fee', 'service fee', 'handling fee', 'commission', 'margin'] }
];
const CATEGORY_NAMES = {
  BASE: '海运费（干线基础）', SURCHARGE: '附加费（船司浮动项）',
  LOCAL: '起运港本地费', DEST: '目的港费用', SERVICE: '货代服务费', UNKNOWN: '未分类'
};
// 起运港必发生项：缺了其中任何一项，报价几乎必然要后续补收
const MANDATORY_LOCAL = [
  { key: 'THC', label: '码头操作费 THC', words: ['码头操作费', '码头费', 'thc'] },
  { key: 'DOC', label: '文件费/单证费', words: ['文件费', '单证费', 'doc'] },
  { key: 'SEAL', label: '铅封费', words: ['铅封', '封条', 'seal'] }
];
// 贸易条款决定「目的港费用该由谁承担、但必须披露」。
// 对货主而言：CFR/CIF 是目的港高收的重灾区（运费预付到港，杂费到付，代理随意加价）。
const DEST_SENSITIVE_TERMS = ['CFR', 'C&F', 'CNF', 'CIF', 'CPT', 'CIP', 'DAP', 'DDU'];

// ================= 风险规则 =================
// 每条规则都是可被 agent 直接引用的、带 severity 的结构化断言。
const RISK_RULES = [
  { code: 'BARE_RATE', severity: 'HIGH', name: '裸价风险',
    why: '报价只含海运费，缺少 THC / 文件费 / 铅封费等起运港必发生项。这是「低价揽货」的典型特征——缺项必然在后续补收。',
    advice: '要求补齐全部起运港必发生项，并写入「除列明的异常触发费用外无其他收费」。' },
  { code: 'DEST_BLANK', severity: 'HIGH', name: '目的港费用未披露',
    why: '该贸易条款下目的港费用由收货人承担，但报价未列明。目的港代理加价是行业最高发的隐形收费（业内普遍反映加价幅度可达 20–30%）。',
    advice: '要求出具目的港费用明细（拆箱费/换单费/文件费/派送费），或改用 DDP 一口价。' },
  { code: 'FUZZY_CLAUSE', severity: 'HIGH', name: '存在模糊收费条款',
    why: '报价含「实报实销」「可能产生的费用」等开口条款。这类条款在出运后可被任意解释，是争议的主要来源。',
    advice: '把模糊条款改成：列明触发条件 + 收费标准 + 上限金额。' },
  { code: 'SURCHARGE_UNVERIFIED', severity: 'MEDIUM', name: '附加费无依据',
    why: '存在附加费但未附任何来源链接或计价依据，无法判断是船司实收还是自行加价。',
    advice: '要求每一项附加费附船司公告/运价表来源，或标注为「预估，多退少补」。' },
  { code: 'VOLUME_RATIO', severity: 'MEDIUM', name: '计费重比例异常',
    why: '拼箱计费重行业惯例为体积/6000（或 1CBM=1000KG 等约定），报价出现 /5000 等非惯例除数，同样货物可多收约 20%。',
    advice: '确认计费重除数并在合同中固定，不接受事后变更。' },
  { code: 'FX_EXPOSURE', severity: 'MEDIUM', name: '汇率敞口',
    why: '以非人民币计价且未锁定汇率，结算时按当时汇率折算，存在汇差损失（「0 代理费」常用此手法补回利润）。',
    advice: '锁定结汇汇率与生效日，或改用人民币一口价。' },
  { code: 'DUP_FEE', severity: 'MEDIUM', name: '费用疑似重复',
    why: '出现名称不同但语义相同的费用项（如「文件费」与「DOC」），可能是同一费用被拆成两条重复收取。',
    advice: '要求合并同类项并说明每一项的服务内容。' },
  { code: 'NO_VALIDITY', severity: 'LOW', name: '未标注有效期',
    why: '报价无有效期，旺季临时涨价、不加价就甩柜时缺乏约束依据。',
    advice: '要求写明有效期与旺季附加费生效区间。' },
  { code: 'NO_SPACE_GUARANTEE', severity: 'LOW', name: '未说明是否保舱',
    why: '未区分保舱/不保舱。不保舱的低价舱位在旺季会被优先甩柜，赶交期的货风险极高。',
    advice: '明确「保舱」并写入甩柜赔付标准。' }
];
const RISK_BY_CODE = RISK_RULES.reduce((m, r) => (m[r.code] = r, m), {});

// ================= 通用助手 =================
function num(v, d) { const n = Number(v); return isFinite(n) ? n : (d === undefined ? 0 : d); }
function r2(x) { return Math.round(x * 100) / 100; }
function norm(s) { return String(s == null ? '' : s).toLowerCase().replace(/\s+/g, ' ').trim(); }

function classifyFee(label, note) {
  const hay = norm(label) + ' ' + norm(note);
  for (const entry of FEE_DICT) {
    for (const w of entry.words) {
      if (hay.indexOf(norm(w)) >= 0) return entry.cat;
    }
  }
  return 'UNKNOWN';
}

/** 极简语义归一：用于检测「文件费」与「DOC」是不是同一项 */
function semanticKey(label) {
  const s = norm(label).replace(/[费费用用\s()（）\/.-]/g, '');
  const MAP = { doc: 'DOC', 文件: 'DOC', 单证: 'DOC', thc: 'THC', 码头操作: 'THC', 铅封: 'SEAL', 封条: 'SEAL', seal: 'SEAL', 报关: 'CUSTOMS', customs: 'CUSTOMS', 燃油: 'BAF', baf: 'BAF', 旺季: 'PSS', pss: 'PSS' };
  for (const k of Object.keys(MAP)) if (s.indexOf(k) >= 0) return MAP[k];
  return s;
}

// ================= 主流程 =================

/**
 * 穿透一份报价。
 * @param {object} input
 *   items[]        { label, amount, currency?, basisUrl?, note?, unitPrice?, ratioPct? }  必填
 *   origin        起运港（如 CNSHA）
 *   destPort      目的港（如 NLRTM）
 *   containerType 20GP/40GP/40HQ/LCL
 *   containerMode FCL/LCL
 *   tradeTerm     EXW/FOB/CFR/CIF/DAP/DDP...
 *   validUntil    有效期（ISO 日期或时间戳）
 *   spaceGuaranteed 是否保舱
 *   fxLocked      汇率是否锁定
 *   currency      报价币种
 * @returns {object} xray 结果（人读 + 机读双输出）
 */
function xray(input) {
  input = input || {};
  const items = Array.isArray(input.items) ? input.items : [];
  const currency = String(input.currency || 'CNY').toUpperCase();
  const tradeTerm = String(input.tradeTerm || '').toUpperCase().trim();
  const containerMode = String(input.containerMode || '').toUpperCase().trim();
  const notesAll = items.map(i => String(i.note || '')).join(' ');

  // ---- 1. 逐项分类 + 溯源 ----
  const lines = items.map((it, idx) => {
    const label = String(it.label || it.key || '').trim();
    const amount = num(it.amount);
    const cat = classifyFee(label, it.note);
    const verified = !!(it.basisUrl || it.sourceUrl || it.verified === true);
    return {
      index: idx, label, amount: r2(amount), currency: String(it.currency || currency).toUpperCase(),
      category: cat, categoryName: CATEGORY_NAMES[cat],
      verified, basisUrl: it.basisUrl || it.sourceUrl || '', note: String(it.note || '')
    };
  });

  const byCat = {};
  lines.forEach(l => { byCat[l.category] = r2((byCat[l.category] || 0) + l.amount); });
  const total = r2(lines.reduce((s, l) => s + l.amount, 0));

  // ---- 2. 风险检测 ----
  const risks = [];
  const addRisk = (code, extra) => {
    const r = RISK_BY_CODE[code];
    if (!r) return;
    risks.push(Object.assign({ code, severity: r.severity, name: r.name, why: r.why, advice: r.advice }, extra || {}));
  };

  // BARE_RATE：有海运费，但起运港必发生项缺失
  const hasBase = lines.some(l => l.category === 'BASE');
  const missing = MANDATORY_LOCAL.filter(m => !lines.some(l => m.words.some(w => norm(l.label).indexOf(norm(w)) >= 0)));
  if (hasBase && missing.length) {
    addRisk('BARE_RATE', { missingItems: missing.map(m => m.label) });
  }

  // DEST_BLANK：敏感贸易条款下无目的港费用
  if (DEST_SENSITIVE_TERMS.indexOf(tradeTerm) >= 0 && !lines.some(l => l.category === 'DEST')) {
    addRisk('DEST_BLANK', { tradeTerm });
  }

  // FUZZY_CLAUSE：模糊收费条款
  const FUZZY = ['实报实销', '可能产生的费用', '以实际发生为准', '另行通知', '按实际', '待定', '其它费用', '其他费用实报', 'tbd', 'as actual'];
  const hitFuzzy = FUZZY.filter(w => notesAll.toLowerCase().indexOf(w) >= 0 || lines.some(l => l.note.toLowerCase().indexOf(w) >= 0));
  if (hitFuzzy.length) addRisk('FUZZY_CLAUSE', { matched: hitFuzzy });

  // SURCHARGE_UNVERIFIED：附加费无依据
  const unverifiedSurcharges = lines.filter(l => l.category === 'SURCHARGE' && !l.verified);
  if (unverifiedSurcharges.length) {
    addRisk('SURCHARGE_UNVERIFIED', { items: unverifiedSurcharges.map(l => l.label) });
  }

  // VOLUME_RATIO：拼箱计费重除数异常
  if (containerMode === 'LCL' && /\/5000|\/4500|5000\s*计|除\s*5000/.test(notesAll + ' ' + lines.map(l => l.note).join(' '))) {
    addRisk('VOLUME_RATIO', {});
  }

  // FX_EXPOSURE：非人民币且未锁汇
  if (currency !== 'CNY' && input.fxLocked !== true) addRisk('FX_EXPOSURE', { currency });

  // DUP_FEE：语义重复
  const seen = {}, dups = [];
  lines.forEach(l => {
    const k = semanticKey(l.label);
    if (!k) return;
    if (seen[k]) dups.push([seen[k], l.label]); else seen[k] = l.label;
  });
  if (dups.length) addRisk('DUP_FEE', { pairs: dups });

  // NO_VALIDITY
  if (!input.validUntil) addRisk('NO_VALIDITY', {});

  // NO_SPACE_GUARANTEE
  if (input.spaceGuaranteed !== true && (containerMode === 'FCL' || !containerMode)) {
    addRisk('NO_SPACE_GUARANTEE', {});
  }

  // ---- 3. All-in 全包价承诺 ----
  // 逻辑：已知费用全计；缺失的起运港必发生项不臆造金额，而是列为「待补」并计入风险；
  // 异常费按 3% 预留上限（可调），并明确这是上限而非预估。
  const CONTINGENCY_PCT = 3;
  const known = total;
  const contingency = r2(known * CONTINGENCY_PCT / 100);
  const allIn = r2(known + contingency);

  const commitment = {
    currency,
    knownTotal: known,
    contingencyCapPct: CONTINGENCY_PCT,
    contingencyCap: contingency,
    allInCap: allIn,
    // 机读标志：当报价缺起运港必发生项时，knownTotal/allInCap 只覆盖「已列明项」，
    // 绝不是真正的封顶——缺失项仍需另行支付。RFQ 页 / agent 必须据此把话说对。
    isAllInCap: missing.length === 0,
    missingLocalItems: missing.map(m => m.label),
    validUntil: input.validUntil || null,
    // 承诺语义：异常费以「已列明费用」为基数，不臆造缺失项；缺失项本就不在承诺范围内
    terms: '除列明的异常触发费用（海关查验整改、货主错报品名、目的港收件人原因等）外，不再追加任何费用；异常费用总额不超过已列明费用全包价的 ' + CONTINGENCY_PCT + '%。'
  };
  // 签名：借鉴 AP2「授权可验证」的思想——货主/agent 可拿 payload 重算签名，确认报价未被篡改
  const payload = {
    v: 1, origin: input.origin || '', destPort: input.destPort || '',
    containerType: input.containerType || '', tradeTerm,
    currency, knownTotal: known, allInCap: allIn,
    validUntil: commitment.validUntil || '', itemCount: lines.length
  };
  const signSecret = process.env.QUOTE_SIGN_SECRET || process.env.JWT_SECRET || 'dev-quote-sign-secret-change-in-prod';
  commitment.signature = crypto.createHmac('sha256', signSecret).update(JSON.stringify(payload)).digest('hex');
  commitment.signaturePayload = payload;

  // ---- 4. 双输出 ----
  const sevRank = { HIGH: 3, MEDIUM: 2, LOW: 1 };
  const highCount = risks.filter(r => r.severity === 'HIGH').length;
  const riskScore = Math.max(0, 100 - risks.reduce((s, r) => s + (sevRank[r.severity] || 0) * 12, 0));
  const grade = highCount >= 2 ? 'D' : highCount === 1 ? 'C' : risks.length ? 'B' : 'A';

  const human = [];
  human.push('报价共 ' + lines.length + ' 项，合计 ' + known + ' ' + currency + '（已分类：' +
    Object.keys(byCat).map(k => CATEGORY_NAMES[k] + ' ' + byCat[k]).join('、') + '）。');
  if (risks.length) {
    human.push('发现 ' + risks.length + ' 处风险，其中高风险 ' + highCount + ' 处：' +
      risks.filter(r => r.severity === 'HIGH').map(r => r.name).join('、') + (highCount ? '。' : ''));
  } else {
    human.push('未发现明显隐形收费风险，费用项齐全且有依据。');
  }
  if (missing.length) {
    human.push('⚠️ 该报价缺少起运港必发生项（' + missing.map(m => m.label).join('、') + '），这些费用仍需另行支付，因此上方金额是「下限」而非「封顶」——补齐后重新穿透才能得出真实全包价。');
  } else {
    human.push('按当前结构测算，全包价上限约 ' + allIn + ' ' + currency + '（含 ' + CONTINGENCY_PCT + '% 异常费预留上限，非预估金额）。');
  }

  return {
    meta: {
      engine: 'QuoteXRay', version: '1.0',
      origin: input.origin || '', destPort: input.destPort || '',
      containerType: input.containerType || '', containerMode, tradeTerm, currency,
      // 诚实声明边界：本引擎只做规则判定，不做市场比价，也不替货代改价
      disclaimer: '本结果基于费用结构与条款文本的规则判定，不代表市场比价结论；定价权仍归货代所有。'
    },
    lines, byCategory: byCat, total: known,
    risks, riskScore, grade,
    highRiskCount: highCount,
    allIn: commitment,
    summary: { human, riskScore, grade }
  };
}

module.exports = {
  FEE_DICT, CATEGORY_NAMES, RISK_RULES, MANDATORY_LOCAL, DEST_SENSITIVE_TERMS,
  classifyFee, semanticKey, xray
};
