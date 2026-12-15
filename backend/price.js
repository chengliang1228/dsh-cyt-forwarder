const { data, persist, CURRENCIES } = require('./store');

/**
 * 实时运价 Provider 抽象。
 * 说明（诚实）：港航纵横(hb56)、各船公司(马士基/达飞等) 并不提供面向个人的免费公开运价 API；
 * 真实实时价来自付费运价聚合平台（如 运去哪开放平台 / FreightOS / Xeneta）。
 * 因此本 Provider 支持两种模式：
 *   1) manual：用后台定价规则（含官网依据链接），无需 key；
 *   2) freightApi：配置 FREIGHT_API_URL + FREIGHT_API_KEY 后，调用外部运价 API 取实时海运费。
 */

// ③ 费用字典升级：单条规则构造助手（含新字段默认值；种子与回填共用）
function seedRule(key, o) {
  return Object.assign({
    key, label: '', unit: '', defaultAmount: 0, sourceUrl: '', formula: '',
    code: '', nameEn: '', currency: 'CNY', taxRate: 0, taxable: true, serviceType: '', abnormalType: ''
  }, o);
}

function seedRules() {
  return {
    ocean_freight: seedRule('ocean_freight', { label: '海运费', unit: '元/柜', defaultAmount: 18000, sourceUrl: 'https://www.yunquna.com/', formula: '船公司官网/运去哪查实时价：基础运价+附加费(BAF/CAF/GRI)', code: 'OCF', nameEn: 'Ocean Freight', serviceType: '海运' }),
    // 分箱型海运费（参考默认价，按通用海运费 18000 的常见比例预填；请按实际船司报价调整）
    ocean_freight_20gp: seedRule('ocean_freight_20gp', { label: '海运费 20GP', unit: '元/柜', defaultAmount: 14000, sourceUrl: 'https://www.yunquna.com/', formula: '20GP 单柜海运费（参考价，约通用价 78%）；多柜组合时按此单价计', code: 'OCF20', nameEn: 'Ocean Freight 20GP', serviceType: '海运' }),
    ocean_freight_40gp: seedRule('ocean_freight_40gp', { label: '海运费 40GP', unit: '元/柜', defaultAmount: 17500, sourceUrl: 'https://www.yunquna.com/', formula: '40GP 单柜海运费（参考价，约通用价 97%）；多柜组合时按此单价计', code: 'OCF40', nameEn: 'Ocean Freight 40GP', serviceType: '海运' }),
    ocean_freight_40hq: seedRule('ocean_freight_40hq', { label: '海运费 40HQ', unit: '元/柜', defaultAmount: 18000, sourceUrl: 'https://www.yunquna.com/', formula: '40HQ 单柜海运费（=通用海运费）；多柜组合时按此单价计', code: 'OCF40H', nameEn: 'Ocean Freight 40HQ', serviceType: '海运' }),
    ocean_freight_45hq: seedRule('ocean_freight_45hq', { label: '海运费 45HQ', unit: '元/柜', defaultAmount: 19500, sourceUrl: 'https://www.yunquna.com/', formula: '45HQ 单柜海运费（参考价，约通用价 108%）；多柜组合时按此单价计', code: 'OCF45', nameEn: 'Ocean Freight 45HQ', serviceType: '海运' }),
    thc: seedRule('thc', { label: '码头操作费 THC', unit: '元/柜', defaultAmount: 850, sourceUrl: 'https://www.hb56.com/', formula: '本地码头 THC 标准（参考各港公布价）', code: 'THC', nameEn: 'Terminal Handling Charge', serviceType: '海运' }),
    doc_fee: seedRule('doc_fee', { label: '文件费/单证费', unit: '元/票', defaultAmount: 400, sourceUrl: 'https://www.singlewindow.cn/', formula: '单一窗口报关相关固定费', code: 'DOC', nameEn: 'Documentation Fee', serviceType: '报关' }),
    vgm_fee: seedRule('vgm_fee', { label: 'VGM 申报费', unit: '元/柜', defaultAmount: 100, sourceUrl: 'https://www.sipg.com.cn/', formula: 'SIPG E-Port VGM 申报通道', code: 'VGM', nameEn: 'VGM Fee', serviceType: '海运' }),
    service_fee: seedRule('service_fee', { label: '落地配服务费(利润)', unit: '元/票', defaultAmount: 1200, sourceUrl: 'https://www.yunquna.com/', formula: '本地操作+调度+贴身服务溢价，可议', code: 'SVC', nameEn: 'Local Service Fee', serviceType: '其他' }),
    truck_fee: seedRule('truck_fee', { label: '拖车费(提空→装货→港口)', unit: '元/趟', defaultAmount: 2200, sourceUrl: 'https://www.hb56.com/', formula: '按起运地→港口里程计价，周边约此价，远途上浮', code: 'TRK', nameEn: 'Trucking Fee', serviceType: '陆运' }),
    customs_fee: seedRule('customs_fee', { label: '报关费', unit: '元/票', defaultAmount: 300, sourceUrl: 'https://www.singlewindow.cn/', formula: '单一窗口报关行代理费', code: 'CUS', nameEn: 'Customs Clearance Fee', serviceType: '报关' }),
    insurance_fee: seedRule('insurance_fee', { label: '保险费', unit: '货值×0.3%', defaultAmount: 0.003, sourceUrl: 'https://www.picc.com/', formula: '按货值0.3%估算，需客户报货值', code: 'INS', nameEn: 'Insurance', serviceType: '其他' }),
    // —— 改进5：附加费模板（默认 0，由用户在费用字典按航线/船公司/季节填值后报价自动带出）——
    baf: seedRule('baf', { label: '燃油附加费 BAF', unit: '元/柜', defaultAmount: 0, sourceUrl: 'https://www.hb56.com/', formula: '船公司燃油附加费，按航线季节奏波动', code: 'BAF', nameEn: 'Bunker Adjustment Factor', serviceType: '海运' }),
    lss: seedRule('lss', { label: '低硫油附加费 LSS', unit: '元/柜', defaultAmount: 0, sourceUrl: 'https://www.hb56.com/', formula: '低硫燃油附加费', code: 'LSS', nameEn: 'Low Sulphur Surcharge', serviceType: '海运' }),
    caf: seedRule('caf', { label: '货币贬值附加费 CAF', unit: '元/柜', defaultAmount: 0, sourceUrl: 'https://www.hb56.com/', formula: '汇率波动附加费', code: 'CAF', nameEn: 'Currency Adjustment Factor', serviceType: '海运' }),
    pss: seedRule('pss', { label: '旺季附加费 PSS', unit: '元/柜', defaultAmount: 0, sourceUrl: 'https://www.hb56.com/', formula: '旺季舱位紧张时加收', code: 'PSS', nameEn: 'Peak Season Surcharge', serviceType: '海运' }),
    ams: seedRule('ams', { label: '反恐申报费 AMS/ENS', unit: '元/票', defaultAmount: 0, sourceUrl: 'https://www.cbp.gov/', formula: '美线 AMS / 欧线 ENS 反恐舱单申报费', code: 'AMS', nameEn: 'Anti-Terrorism Manifest', serviceType: '海运' }),
    // —— 改进7：目的港费用（通常到付，CIF/DDP 由发货人付；模板默认 0，仅作披露项）——
    destination_fee: seedRule('destination_fee', { label: '目的港费用(到付)', unit: '元/票', defaultAmount: 0, sourceUrl: '', formula: '目的港 THC/清关/送货，通常收货人承担；CIF/DDP 由发货人承担', code: 'DST', nameEn: 'Destination Charges', serviceType: '其他' })
  };
}

// 改进5：按目的港推断应带出的附加费键（仅返回存在且需带出的键，实际金额取费用字典）
function surchargeKeysFor(destPort) {
  const d = String(destPort || '').toUpperCase();
  // 用词边界匹配两字母国家码，避免 AUSTRALIA(含US)/NEW DELHI(含DE) 被误判为美线/欧线
  const us = /\bUS\b|\bUSA\b|美|NEW YORK|LOS ANGELES|LONG BEACH|CHICAGO|HOUSTON|SEATTLE|OAKLAND|NORFOLK|SAVANNAH|洛杉矶|长滩|纽约|芝加哥|休斯顿|西雅图|奥克兰|诺福克|萨凡纳/;
  const eu = /\bEU\b|\bDE\b|\bNL\b|\bFR\b|\bUK\b|汉堡|HAMBURG|ROTTERDAM|ANTWERP|FELIXSTOWE|LE HAVRE|欧|英国|鹿特丹|安特卫普|费利克斯托|勒阿弗尔/;
  const base = ['baf', 'lss'];
  if (us.test(d)) return base.concat(['ams']);
  if (eu.test(d)) return base.concat(['ams', 'caf']);
  return base;
}

// ③ 老规则回填：缺费用字典新字段 → 补默认（向后兼容，返回是否有改动）
function backfillRule(r) {
  let dirty = false;
  const set = (k, v) => { if (r[k] === undefined) { r[k] = v; dirty = true; } };
  set('code', '');
  set('nameEn', '');
  set('serviceType', '');
  set('abnormalType', '');
  set('taxable', true);
  if (typeof r.currency !== 'string' || CURRENCIES.indexOf(r.currency) < 0) { r.currency = 'CNY'; dirty = true; }
  let tr = Number(r.taxRate);
  if (!isFinite(tr) || tr < 0) tr = 0; else if (tr > 100) tr = 100;
  if (r.taxRate !== tr) { r.taxRate = tr; dirty = true; }
  return dirty;
}

function ensureRules() {
  let dirty = false;
  if (Object.keys(data.priceRules).length === 0) {
    data.priceRules = seedRules();
    dirty = true;
  }
  // ③ 回填：老规则缺新字段 → 补默认（向后兼容；仅在真缺字段时落盘）
  for (const k of Object.keys(data.priceRules)) {
    if (backfillRule(data.priceRules[k])) dirty = true;
  }
  if (dirty) persist();
}

// ③ PUT /api/price-rules/:key 入参清洗：白名单币种、税率钳 0–100；非法币种抛 e.code='invalid_currency'
function sanitizeRulePatch(b) {
  b = b || {};
  const patch = {};
  const bad = (code) => { const e = new Error(code); e.code = code; throw e; };
  const num = (v, dflt) => { const n = Number(v); return isFinite(n) ? n : dflt; };
  if (b.label !== undefined) patch.label = String(b.label).slice(0, 120);
  if (b.formula !== undefined) patch.formula = String(b.formula).slice(0, 500);
  if (b.sourceUrl !== undefined) patch.sourceUrl = String(b.sourceUrl).slice(0, 300);
  if (b.defaultAmount !== undefined) patch.defaultAmount = num(b.defaultAmount, 0);
  if (b.code !== undefined) patch.code = String(b.code).slice(0, 40);
  if (b.nameEn !== undefined) patch.nameEn = String(b.nameEn).slice(0, 120);
  if (b.currency !== undefined) {
    const c = String(b.currency || '').toUpperCase();
    if (CURRENCIES.indexOf(c) < 0) bad('invalid_currency');
    patch.currency = c;
  }
  if (b.taxRate !== undefined) {
    let n = num(b.taxRate, 0);
    if (n < 0) n = 0; else if (n > 100) n = 100;
    patch.taxRate = Math.round(n * 100) / 100;
  }
  if (b.taxable !== undefined) patch.taxable = !!b.taxable;
  if (b.serviceType !== undefined) patch.serviceType = String(b.serviceType).slice(0, 40);
  if (b.abnormalType !== undefined) patch.abnormalType = String(b.abnormalType).slice(0, 40);
  return patch;
}

// 保险险种费率口径（site-spec-doc-ownership §1）：FPA 0.1% / WPA 0.15% / AR 0.3% / NONE 不投保。
// 显式传了 insuranceType 的报价按档位取费率；老单据未带该字段时仍走费用字典 insurance_fee
// 原口径（0.3%），保证历史报价金额与既有断言不变（向后兼容）。
// 费率全部为估算，以保险公司报价为准，不构成对客价格承诺。
const INSURANCE_RATES = { FPA: 0.001, WPA: 0.0015, AR: 0.003, NONE: 0 };
function normalizeInsuranceType(insuranceType) {
  const key = String(insuranceType == null ? '' : insuranceType).toUpperCase().trim();
  return Object.prototype.hasOwnProperty.call(INSURANCE_RATES, key) ? key : 'FPA';
}
function insuranceRateFor(insuranceType) {
  return INSURANCE_RATES[normalizeInsuranceType(insuranceType)];
}

/** 计算报价明细。provider.rates.ocean_freight 存在时覆盖海运费并标记 source='live'
 * @param {object} s 询价/运单快照；insuranceType 可按险种取档位费率，'NONE' 表示暂不投保（不出保费行）
 * @param {object} opts { surchargeKeys?: string[], includeDestination?: boolean }
 */
function computeQuote(s, provider, opts) {
  ensureRules();
  const rules = data.priceRules;
  const items = [];
  const mix = Array.isArray(s.containerMix) ? s.containerMix.filter(m => m && m.type && Number(m.qty) > 0) : null;
  // 按柜/箱计费的项要 × 箱量(=总箱数)：多柜组合按"各箱型箱量之和"，否则按主箱型 quantity，
  // 否则 3 个柜只报 1 个柜的 THC/VGM 钱；按票/趟的项(unit 不含"柜/箱")不乘，不受影响。
  const boxCount = (mix && mix.length) ? mix.reduce((a, m) => a + (Number(m.qty) || 0), 0) : Math.max(1, Number(s.quantity) || 1);
  const qty = boxCount;
  // isTotal=true 表示传入的 overrideAmount 已是该行总额（如 LCL 按 CBM 计、手动海运费已乘箱量），不再重复乘
  const add = (key, overrideAmount, overrideBasis, source, isTotal) => {
    const r = rules[key];
    if (!r) return;
    // 2026-11-06 修复「编辑报价显示 1 箱 / 单位与费用设置不一致」：
    // 金额照旧先算总额，同时把计价基准随行带出（qty/price/unit），落库映射用
    // qty×price 精确还原总额——base 是费用字典单价（≤2 位小数），×整数箱量无舍入漂移。
    //   perBox（unit 含"柜/箱"且非 isTotal）：qty=总箱量、price=每柜单价；
    //   isTotal（LCL 按 CBM / 多柜组合合计）：qty=1、unit='票'、price=整行总额；
    //   其余（按票/按趟/费率类）：qty=1、unit 取费用字典（元/票、元/趟、货值×0.3%…）。
    let base = overrideAmount != null ? overrideAmount : (Number(r.defaultAmount) || 0);
    // U4：实时/provider 覆盖价必须是有限非负金额，NaN/Infinity/负数不得进入合计。
    // 只拦 live 覆盖（费用字典的 manual 规则金额与合法折扣口径保持原样，不受影响）。
    if (source === 'live' && (!Number.isFinite(base) || base < 0)) {
      console.warn('[price] 实时运价金额异常，回落 manual：', { key, amount: String(base) });
      base = Number(r.defaultAmount) || 0;
      source = 'manual';
      overrideBasis = null;
    }
    const perBox = !isTotal && /柜|箱/.test(String(r.unit || ''));
    const amount = perBox ? base * qty : base;
    items.push({
      key,
      label: r.label,
      amount,
      qty: perBox ? qty : 1,
      price: base,
      unit: perBox ? (r.unit || '柜') : (isTotal ? '票' : (r.unit || '票')),
      basisUrl: overrideBasis || r.sourceUrl,
      editable: true,
      source: source || 'manual',
      note: r.formula
    });
  };

  const isLCL = (s.containerMode || 'FCL') === 'LCL';
  const cbm = parseFloat(s.volume) || 0;

  // 海运费：实时价优先（U4：异常覆盖值不参与报价，回落到费用字典 manual 价）
  const liveOv = provider && provider.rates && provider.rates.ocean_freight;
  const liveAmount = liveOv && liveOv.amount;
  const liveOk = !!liveOv && Number.isFinite(liveAmount) && liveAmount >= 0;
  if (liveOv && !liveOk) {
    console.warn('[price] provider.rates.ocean_freight 金额非法（NaN/Infinity/负数），本次报价回落 manual');
  }
  if (liveOk) {
    add('ocean_freight', liveAmount, liveOv.basisUrl, 'live');
  } else {
    // 2026-12-15：通用海运费单价必须是有限正数。费用字典缺该规则或被改坏（非数/负数）
    // 时不得让 NaN/负数流进合计：告警并以 0 兜底（分箱型规则仍可独立生效），与 live 价守卫同口径。
    const baseAmtRaw = Number(rules.ocean_freight && rules.ocean_freight.defaultAmount);
    if (!Number.isFinite(baseAmtRaw) || baseAmtRaw < 0) console.warn('[price] 海运费通用单价非法（ocean_freight.defaultAmount），通用部分按 0 计、分箱型规则仍生效');
    const baseAmt = Number.isFinite(baseAmtRaw) && baseAmtRaw > 0 ? baseAmtRaw : 0;
    if (isLCL && cbm > 0) {
      add('ocean_freight', Math.round(cbm * (baseAmt / 68)), null, 'manual', true); // LCL 按 CBM 计总额，不再乘箱量
    } else if (mix && mix.length) {
      // 多柜组合：各箱型单价 × 各自箱量之和；未配置单价的箱型回落到 ocean_freight 单价
      let sum = 0;
      mix.forEach(m => {
        const r = rules['ocean_freight_' + String(m.type).toLowerCase()];
        const rate = (r && Number(r.defaultAmount) > 0) ? Number(r.defaultAmount) : baseAmt;
        sum += rate * (Number(m.qty) || 0);
      });
      add('ocean_freight', Math.round(sum * 100) / 100, null, 'manual', true);
      items[items.length - 1].note = '多柜组合（' + mix.map(m => m.qty + '×' + m.type).join(' + ') + '）分箱型单价合计';
    } else if (isLCL && !(cbm > 0)) {
      // LCL 但体积≤0：无法按 CBM 计海运费，跳过海运费(不臆造)，由缺项审计提示补体积
    } else {
      // 单一箱型：优先用该箱型的分箱型单价（已配置时），否则回落通用海运费
      const ct = String(s.containerType || '').toUpperCase();
      const r = ct ? rules['ocean_freight_' + ct.toLowerCase()] : null;
      const rate = (r && Number(r.defaultAmount) > 0) ? Number(r.defaultAmount) : baseAmt;
      add('ocean_freight', rate, null, 'manual'); // 按柜 × 箱量
    }
  }

  add('thc');
  add('doc_fee');
  add('vgm_fee');
  add('service_fee');
  if (s.needTruck) add('truck_fee');
  if (s.needCustoms) add('customs_fee');
  // 暂不投保（NONE）明确不生成保费行——即使贸易条款把 needInsurance 置为 true 也不例外。
  // 未带 insuranceType 的老单据归一为 FPA（仍收费），金额沿用费用字典原口径不变。
  if (s.needInsurance && normalizeInsuranceType(s.insuranceType) !== 'NONE') {
    const cargoValue = Number(s.cargoValue);
    // 无货值(空/0/非法)时不臆造保费：留待缺项审计提示，避免凭空收一笔 1500 保险费
    if (isFinite(cargoValue) && cargoValue > 0) {
      // 显式选题才用档位费率；缺省走字典原费率 → 老单据金额零变化。
      const explicit = s.insuranceType != null && String(s.insuranceType).trim() !== '';
      const rate = explicit ? insuranceRateFor(s.insuranceType) : (Number(rules.insurance_fee.defaultAmount) || 0);
      add('insurance_fee', Math.round(cargoValue * rate));
      // 显式选题时计价基准随档位变化，单位文案同步改，避免"按 0.1% 收费却标 0.3%"误导客户。
      if (explicit) {
        const line = items[items.length - 1];
        if (line) line.unit = '货值×' + (rate * 100).toFixed(2).replace(/0+$/, '').replace(/\.$/, '') + '%';
      }
    }
  }

  // 改进5：附加费（仅当该附加费在费用字典中配置了金额>0 才带出，避免虚高）
  const o = opts || {};
  const surKeys = (o.surchargeKeys || []).filter(k => rules[k] && rules[k].defaultAmount > 0);
  surKeys.forEach(k => add(k));
  // 改进7：目的港费用（CIF/DDP 由发货人付，且字典已配置金额时带出；否则仅作前端提示）
  if (o.includeDestination && rules.destination_fee && rules.destination_fee.defaultAmount > 0) add('destination_fee');
  return items;
}

// ===== 箱型成本估算（供箱型推荐做「最经济」比较）=====
// 单柜总成本 = 该箱型海运费 + THC + VGM（后两项都是元/柜，随柜数线性增长）。
// 规则缺失或金额为 0 时按通用海运费(ocean_freight)的常见比例回退——否则成本估算会塌成 0，
// 「最经济」就退化成「随便挑」，推荐结果不可信。比例取自种子价的相对关系（20GP 约 78% 等）。
const BOX_COST_RATIO = { '20GP': 0.78, '40GP': 0.97, '40HQ': 1, '45HQ': 1.08 };

function containerOceanCost(type) {
  ensureRules();
  const t = String(type || '').toUpperCase();
  const rules = data.priceRules || {};
  const own = rules['ocean_freight_' + t.toLowerCase()];
  const ownAmt = own ? Number(own.defaultAmount) : 0;
  if (ownAmt > 0) return ownAmt;
  const base = (rules.ocean_freight && Number(rules.ocean_freight.defaultAmount)) || 0;
  const ratio = BOX_COST_RATIO[t];
  if (base > 0 && ratio) return Math.round(base * ratio * 100) / 100;
  return base; // 未知箱型回退到通用海运费，避免箱型推荐成本塌成 0（最经济比较失真）
}

/** 单柜总成本（海运费 + THC + VGM），用于箱型推荐的「最经济」比较 */
function containerTotalCost(type) {
  ensureRules();
  const rules = data.priceRules || {};
  const thc = (rules.thc && Number(rules.thc.defaultAmount)) || 0;
  const vgm = (rules.vgm_fee && Number(rules.vgm_fee.defaultAmount)) || 0;
  return Math.round((containerOceanCost(type) + thc + vgm) * 100) / 100;
}

/**
 * 报价服务标志解析 —— 询价侧与订单侧必须共用同一个口径，否则两边算出的费用项集合不同，
 * 就会出现「询价报价单里有拖车费、订单报价里没有」这种对不上的情况。
 *
 * 基准取 routes-incoterm.js 的 INCO_PROFILES[term].suggestFlags（贸易条款权威矩阵，
 * 与订单流程步骤集同源）：FOB/CFR/CIF/DAP/DDP → 需拖车；CIF/DDP/DAP → 含保险；EXW → 皆不含。
 * 覆盖规则：
 *   - 调用方显式传入的布尔值优先（订单进港单上的勾选框就是用户意图，不能被条款默认值盖掉）；
 *   - 有起运地(originCity) ⇒ 必须安排拖车（已知从哪儿提货，报价就该含这一段）；
 *   - 有货值(cargoValue) ⇒ 可以估保险（没有货值算不出保费）。
 * 出口报关：中国出口实务中几乎必然发生，默认保留（条款为 EXW 时也保留），
 * 需要剔除可在订单里显式取消勾选——这比"悄悄少报一项"安全。
 */
function resolveQuoteFlags(o) {
  o = o || {};
  const term = String(o.tradeTerm == null ? '' : o.tradeTerm).trim().toUpperCase();
  let base = { needTruck: false, needCustoms: false, needInsurance: false };
  try {
    const prof = require('./routes-incoterm').INCO_PROFILES[term];
    if (prof && prof.suggestFlags) base = prof.suggestFlags;
  } catch (e) { /* 条款模块异常时退回全 false，不臆造 */ }
  const pick = (v) => (v === true || v === false) ? v : undefined;
  const eT = pick(o.needTruck), eC = pick(o.needCustoms), eI = pick(o.needInsurance);
  const needTruck = eT !== undefined ? eT : (!!base.needTruck || !!o.originCity);
  const needCustoms = eC !== undefined ? eC : (base.needCustoms || false);
  const needInsurance = eI !== undefined ? eI : (!!base.needInsurance || o.cargoValue != null);
  return { needTruck, needCustoms, needInsurance, tradeTerm: term || null, base };
}

/** 取实时运价。无 key 时返回 manual；有 key 时调用外部 API（通用映射，真实字段以你接入的平台为准） */
async function getProviderRates(s) {
  const url = process.env.FREIGHT_API_URL;
  const key = process.env.FREIGHT_API_KEY;
  if (!url || !key) return { source: 'manual', rates: {} };
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + key },
      body: JSON.stringify({
        pol: 'CNSHA',                       // 起运港：上海
        pod: (s.destPort || '').toUpperCase(),
        containerType: s.containerType || '40HQ'
      }),
      signal: ctrl.signal
    });
    clearTimeout(timer);
    if (!resp.ok) return { source: 'manual', rates: {} };
    const j = await resp.json();
    const ocean = j.oceanFreight ?? j.rate ?? j.price ?? (j.rates && j.rates.oceanFreight);
    // U4：外部 API 可能回 1e309（JSON.parse → Infinity）或负数，只认有限非负运价。
    if (typeof ocean === 'number' && Number.isFinite(ocean) && ocean >= 0) {
      return { source: 'live', rates: { ocean_freight: { amount: ocean, basisUrl: j.basisUrl || url } } };
    }
    if (typeof ocean === 'number') {
      console.warn('[price] 实时运价接口返回异常金额，降级 manual：', { amount: String(ocean) });
    }
    return { source: 'manual', rates: {} };
  } catch (e) {
    return { source: 'manual', rates: {} };
  }
}

module.exports = { ensureRules, computeQuote, getProviderRates, seedRules, backfillRule, sanitizeRulePatch, surchargeKeysFor, containerOceanCost, containerTotalCost, resolveQuoteFlags, INSURANCE_RATES, normalizeInsuranceType, insuranceRateFor };
