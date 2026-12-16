// 港口差异化流程规则引擎（site-spec-port-flow.md §5/§6/§9，纯函数 + 数据层加法助手）
// 由 server.js（建单）、routes-inquiry.js（转单）、routes-port-flow.js（8 个端点）共用。
//
// 硬性约束：
//   · 零新 npm 依赖；只 require 既有 store / notify / routes-incoterm；
//   · 既有 10 步 WORKFLOW 的 key/title/stepIndex 语义冻结，本模块只加 flowOrder/toRole/portCode；
//   · 到岸三键 10/11/12 恒由条款权威决定，港口规则无权增删；
//   · 合成只允许在 composeFlow 一处发生（§9.4）；
//   · 老订单无 portFlowProfile / flowOrder 时行为不变，本模块不回写历史订单。
const { data, persist, newId } = require('./store');
const { httpError } = require('./notify');
const incoterm = require('./routes-incoterm');

// ---------- 冻结词表（逐字抄自 server.js WORKFLOW / routes-incoterm.js） ----------
const BASE_TITLES = {
  intake: '① 接单 · 发接单清单',
  quote: '② 报价 · 自动生成报价单',
  shipping_order: '③ 托运单 · 自动生成托书',
  review: '④ 审核 · HS编码/监管证件',
  booking: '⑤ 订舱 · 拿 SO',
  dispatch: '⑥ 派单 · 派车队/报关行/仓库',
  pickup_load: '⑦ 提箱装箱 · 报 VGM',
  customs: '⑧ 报关 · 一放/二放',
  arrive: '⑨ 运抵港口',
  load_bl: '⑩ 装船交单 · 出提单'
};
const BASE_ROLE = {
  intake: 'CLIENT', quote: 'CLIENT', shipping_order: 'CLIENT',
  review: 'ADMIN', booking: 'ADMIN',
  dispatch: 'FLEET', pickup_load: 'FLEET', arrive: 'FLEET',
  customs: 'CUSTOMS',
  load_bl: 'ADMIN'
};
const BASE_KEYS = Object.keys(BASE_TITLES);
const EXTRA_KEYS = ['import_customs', 'duty', 'delivery']; // 到岸三键，idx 10–12
const ANCHOR_ORDER = BASE_KEYS.concat(EXTRA_KEYS);        // §9.3 降级查找固定顺序

const PORT_STEP_META = {
  gate_appointment: { idx: 20, title: '闸口预约 · 办理通行凭证', toRole: 'FLEET' },
  terminal_confirm: { idx: 21, title: '分港区 · 码头靠泊确认', toRole: 'ADMIN' },
  release_confirm: { idx: 22, title: '二放确认 · 进港落箱后放行', toRole: 'CUSTOMS' },
  weight_height_check: { idx: 23, title: '超重限高 · 车型与箱重核验', toRole: 'FLEET' },
  barge_transfer: { idx: 24, title: '内河驳船 · 水水中转接驳', toRole: 'FLEET' },
  truck_window_check: { idx: 25, title: '限行时段 · 拖车放行核验', toRole: 'FLEET' }
};
const PORT_KEYS = Object.keys(PORT_STEP_META);
const DEFAULT_AFTER = {
  gate_appointment: 'booking', terminal_confirm: 'booking', release_confirm: 'arrive',
  weight_height_check: 'dispatch', barge_transfer: 'booking', truck_window_check: 'dispatch'
};
const ROLES = ['CLIENT', 'ADMIN', 'FLEET', 'CUSTOMS'];
const ANCHOR_FIELDS = ['bookingLeadDays', 'siCutoffH', 'vgmCutoffH', 'gateCutoffH', 'cyCutoffH', 'gateApptLeadH', 'bargeLeadH'];
const ANCHOR_RANGE = {
  bookingLeadDays: [1, 90], siCutoffH: [0, 720], vgmCutoffH: [0, 720], gateCutoffH: [0, 720],
  cyCutoffH: [0, 720], gateApptLeadH: [0, 720], bargeLeadH: [0, 720]
};
const ANCHOR_UNIT = { bookingLeadDays: 'd' };

function op(key, enabled, after, toRole, note) {
  return { enabled: !!enabled, after: after || DEFAULT_AFTER[key], toRole: toRole || PORT_STEP_META[key].toRole, note: note || '' };
}
function anchors(bookingLeadDays, siCutoffH, vgmCutoffH, gateCutoffH, cyCutoffH, gateApptLeadH, bargeLeadH) {
  return { bookingLeadDays, siCutoffH, vgmCutoffH, gateCutoffH, cyCutoffH, gateApptLeadH, bargeLeadH };
}
function allPortOps(enabledMap) {
  const out = {};
  PORT_KEYS.forEach(k => {
    const e = enabledMap[k] || {};
    out[k] = op(k, e.enabled, e.after, e.toRole, e.note);
  });
  return out;
}

// ---------- §6 五港口内置规则（逐格录入；锚点数值照表，不自行调整） ----------
const BUILTIN_PORT_FLOW_RULES = {
  CNSHA: {
    portCode: 'CNSHA', name: '上海港',
    aliases: ['上海', '上海港', 'CNSHA', 'YANGSHAN', '外高桥'],
    builtIn: true, source: 'builtin', configurable: true, enabled: true, version: 1,
    stepOps: allPortOps({
      gate_appointment: { enabled: true, after: 'booking', toRole: 'FLEET' },
      weight_height_check: { enabled: true, after: 'dispatch', toRole: 'FLEET' },
      release_confirm: { enabled: true, after: 'arrive', toRole: 'CUSTOMS' }
    }),
    baseOverrides: {},
    docs: {
      required: ['SO 订舱确认', 'SI 提单补料', 'VGM 申报', '报关委托书', '装箱单', '商业发票', '闸口预约号'],
      conditional: ['东海大桥通行证（集卡进岛）', '超重声明（箱货总重超常规阈值时）', '二放放行凭证']
    },
    timeAnchors: anchors(10, 48, 36, 30, 24, 48, 0),
    siteTips: [
      '① 东海大桥集卡错峰时段为 6–9 时与 18–24 时，进岛需大桥通行证，排车先核通行证与限行条件。',
      '② 进港顺序为先一放 → 进港落箱 → 二放，与外高桥相反，搞反顺序会白跑一趟。',
      '③ 40HQ 箱货总重超约 28 吨可能被拒装，装箱前先核重量并预留核验时间。',
      '④ SO 上截单 SI / 截关 CY / 开船 ETD 三条红线缺一不可，错过截关按甩柜流程改配。',
      '⑤ 大桥通行受天气与事故影响大，截港前留足过桥缓冲。'
    ],
    publicSummary: '上海港：进岛需大桥通行证与闸口预约，作业顺序为一放→进港落箱→二放；箱重超限需预核，截关前留足过桥缓冲。',
    deleted: false
  },
  CNNGB: {
    portCode: 'CNNGB', name: '宁波舟山',
    aliases: ['宁波', '宁波舟山港', '北仑', '穿山', '梅山'],
    builtIn: true, source: 'builtin', configurable: true, enabled: true, version: 1,
    stepOps: allPortOps({
      terminal_confirm: { enabled: true, after: 'booking', toRole: 'ADMIN' },
      gate_appointment: { enabled: true, after: 'dispatch', toRole: 'FLEET' }
    }),
    baseOverrides: {},
    docs: {
      required: ['SO 订舱确认', 'SI 提单补料', 'VGM 申报', '报关委托书', '装箱单', '商业发票', '分港区码头确认单', '进港预约号'],
      conditional: ['危险品 / 超高箱申报（适用时）', '内支线接驳清单（适用时）']
    },
    timeAnchors: anchors(10, 48, 36, 30, 24, 24, 0),
    siteTips: [
      '① 北仑、穿山、梅山是三个物理分开的港区，SO 上码头代码必须逐票核对，跑错港区当天无法回退。',
      '② 穿山与梅山距市区较远，提箱往返按半日以上排车，不要按市区港区估算。',
      '③ 进港预约与闸口放行是两个环节，预约成功不等于可直接进闸。',
      '④ 梅山以远洋干线为主，内支线接驳船期需单独确认。',
      '⑤ 同一船名航次可能分布在不同港区，订舱后第一时间锁定码头。'
    ],
    publicSummary: '宁波舟山：北仑、穿山、梅山三个港区物理分离，订舱后先锁码头再派车；进港预约与闸口放行是两个环节。',
    deleted: false
  },
  CNYTN: {
    portCode: 'CNYTN', name: '深圳盐田',
    // CNSZX 与 CNYTN 别名互通（team-lead 拍板）：两种写法都解析到盐田规则
    aliases: ['深圳', '盐田', '深圳盐田', '盐田港', 'YANTIAN', 'CNSZX'],
    builtIn: true, source: 'builtin', configurable: true, enabled: true, version: 1,
    stepOps: allPortOps({
      gate_appointment: { enabled: true, after: 'booking', toRole: 'FLEET' },
      truck_window_check: { enabled: true, after: 'dispatch', toRole: 'FLEET' }
    }),
    baseOverrides: {},
    docs: {
      required: ['SO 订舱确认', 'SI 提单补料', 'VGM 申报', '报关委托书', '装箱单', '商业发票', '拖车闸口预约号', '司机与车辆证件'],
      conditional: ['深圳限行时段通行说明', '查验配合资料（查验时）']
    },
    timeAnchors: anchors(10, 48, 36, 24, 18, 48, 0),
    siteTips: [
      '① 拖车需先在盐田闸口预约系统取号，未预约车辆到闸口无法作业。',
      '② 深圳工作日高峰对货车有限行约束，排车前核当天限行规则与通行时段。',
      '③ 从东莞或深圳西部到盐田陆运距离长，截关时间比其他港口更紧，建议提前一日进港。',
      '④ 柜号与封条号必须在提箱时核对并回传，错封条会导致进闸被拒。',
      '⑤ 查验排队会吞掉缓冲时间，敏感货类提前预留查验窗口。'
    ],
    publicSummary: '深圳盐田：拖车先取闸口预约号，按深圳限行时段排车；柜号与封条号提箱即核对，敏感货类预留查验窗口。',
    deleted: false
  },
  CNTAO: {
    portCode: 'CNTAO', name: '青岛前湾',
    aliases: ['青岛', '青岛港', '前湾', '董家口'],
    builtIn: true, source: 'builtin', configurable: true, enabled: true, version: 1,
    stepOps: allPortOps({
      terminal_confirm: { enabled: true, after: 'booking', toRole: 'ADMIN' },
      weight_height_check: { enabled: true, after: 'dispatch', toRole: 'FLEET' },
      gate_appointment: { enabled: true, after: 'weight_height_check', toRole: 'FLEET' }
    }),
    baseOverrides: {},
    docs: {
      required: ['SO 订舱确认', 'SI 提单补料', 'VGM 申报', '报关委托书', '装箱单', '商业发票', '港区码头确认单', '进港预约号'],
      conditional: ['董家口远距离派车确认单', '超重申报（适用时）']
    },
    timeAnchors: anchors(12, 60, 48, 36, 24, 48, 0),
    siteTips: [
      '① 前湾与董家口相距较远，订舱确认后先定港区再派车，两地拖车成本与往返时间差异明显。',
      '② 董家口以深水泊位与远洋干线为主，陆运距离更长，进港时间按偏远港区预留。',
      '③ 冬春季大雾与大风可能影响靠泊与闸口作业，截关前关注气象预警。',
      '④ 超重箱进港前须与码头确认接收条件，避免到场拒收。',
      '⑤ 港区确认单上码头代码与 SO 不一致时，先改单再派车。'
    ],
    publicSummary: '青岛前湾：订舱后先定前湾或董家口港区，再核箱重、约闸口；董家口方向按远距离派车预留时间。',
    deleted: false
  },
  CNGZG: {
    portCode: 'CNGZG', name: '广州南沙',
    aliases: ['广州', '广州港', '南沙', '南沙港'],
    builtIn: true, source: 'builtin', configurable: true, enabled: true, version: 1,
    stepOps: allPortOps({
      barge_transfer: { enabled: true, after: 'booking', toRole: 'FLEET' },
      weight_height_check: { enabled: true, after: 'dispatch', toRole: 'FLEET' },
      gate_appointment: { enabled: true, after: 'barge_transfer', toRole: 'FLEET' }
    }),
    baseOverrides: {},
    docs: {
      required: ['SO 订舱确认', 'SI 提单补料', 'VGM 申报', '报关委托书', '装箱单', '商业发票', '闸口预约号', '驳船舱单'],
      conditional: ['内河驳船委托与接驳清单', '限高限重车辆申报', '框架柜 / 超高箱绕行方案']
    },
    timeAnchors: anchors(10, 48, 36, 30, 24, 24, 24),
    siteTips: [
      '① 南沙大桥与虎门大桥有限高限重约束，框架柜与超高箱需提前确认绕行路线。',
      '② 珠江口内河驳船接驳受水位、潮汐与航道管制影响，驳船船期要与干线 ETD 对齐。',
      '③ 水水中转的舱单与干线舱单要一致，信息不一致会导致中转受阻。',
      '④ 港区距市区较远，闸口预约需把陆运与驳船两段都算进去。',
      '⑤ 超高箱申报要有替代方案，避免到场后无路可走。'
    ],
    publicSummary: '广州南沙：订舱后排内河驳船接驳，核验限高限重与车型，再约南沙闸口；水水中转船期与干线 ETD 联动。',
    deleted: false
  }
};

// 未知港口 / 规则缺失 / 规则被禁用时的兜底：全港口步跳过、锚点归零、不做猜测性套用。
const DEFAULT_PORT_FLOW = {
  portCode: 'DEFAULT', name: '默认流程（未识别港口）', aliases: [],
  builtIn: true, source: 'default', configurable: false, enabled: true, version: 1,
  stepOps: allPortOps({}), baseOverrides: {},
  docs: { required: [], conditional: [] },
  timeAnchors: anchors(0, 0, 0, 0, 0, 0, 0),
  siteTips: [], publicSummary: '', deleted: false, fallback: true
};

// ---------- 通用小工具 ----------
function codeText(v) { return String(v == null ? '' : v).trim().toUpperCase(); }
function str(v, max) { const s = String(v == null ? '' : v).trim(); return max ? s.slice(0, max) : s; }
function storedRules(overrides) {
  if (overrides && typeof overrides === 'object') return overrides;
  return (data && data.portFlowRules) || {};
}
/** 代码常量 + 后台记录；内置港口永远在场，删除内置港口的覆盖记录即回到常量 */
function allRules(overrides) {
  const map = {};
  Object.keys(BUILTIN_PORT_FLOW_RULES).forEach(c => { map[c] = BUILTIN_PORT_FLOW_RULES[c]; });
  const stored = storedRules(overrides);
  Object.keys(stored).forEach(c => {
    const r = stored[c];
    if (!r || typeof r !== 'object') return;
    if (r.deleted) { if (!BUILTIN_PORT_FLOW_RULES[c]) delete map[c]; return; }
    map[c] = r; // 覆盖记录优先于内置常量
  });
  return map;
}
function fallbackRule(reason) {
  const r = Object.assign({}, DEFAULT_PORT_FLOW, {
    stepOps: allPortOps({}), baseOverrides: {},
    docs: { required: [], conditional: [] }, timeAnchors: anchors(0, 0, 0, 0, 0, 0, 0),
    siteTips: [], fallback: true, reason: reason || 'unknown_port'
  });
  return r;
}

/**
 * §7.2.2 港口文本解析：trim → 大写 → portCode 精确 → aliases 精确 → 子串（别名≥2 且命中唯一 → 取最长别名）。
 * 不同港口出现同长度别名时返回 null，宁可回退默认也不猜港口。
 */
function resolvePortCode(text, overrides) {
  const raw = codeText(text);
  if (!raw) return null;
  const map = allRules(overrides);
  if (map[raw]) return raw; // 禁用规则也返回代码，由 resolvePortFlow 按默认回退

  const match = mode => {
    const hits = [];
    Object.keys(map).sort().forEach(c => {
      const r = map[c];
      if (!r || r.enabled === false || !Array.isArray(r.aliases)) return;
      r.aliases.forEach(a => {
        const s = codeText(a);
        if (!s || s.length < 2) return;
        // 代码型别名（如 CNSHA）只允许精确命中：否则 CNSHAX 会被子串匹配误认成上海港。
        if (mode === 'substring' && /^[A-Z]{5}$/.test(s)) return;
        if (mode === 'exact' ? s === raw : raw.indexOf(s) >= 0) hits.push({ code: c, alias: s });
      });
    });
    if (!hits.length) return null;
    // 跨港别名一律视为歧义（不再只比最长别名）：宁可回退默认也不猜港口。
    // 同一港口的多个别名命中（如「上海港」同时命中 CNSHA 的「上海」「上海港」）不算歧义。
    const codes = Array.from(new Set(hits.map(h => h.code)));
    if (codes.length > 1) return null;
    const max = Math.max.apply(null, hits.map(h => h.alias.length));
    const best = hits.filter(h => h.alias.length === max);
    return best[0] ? best[0].code : null;
  };
  return match('exact') || match('substring');
}

/**
 * §7.5 合并优先级：内置（或 DEFAULT）→ 后台覆盖。
 * stepOps / timeAnchors 按 key 合并；docs.required / conditional / siteTips / aliases 整体替换。
 */
function resolvePortFlow(portCode, overrides) {
  const map = allRules(overrides);
  const raw = codeText(portCode);
  let code = raw;
  if (raw && !map[raw]) {
    // 直接的别名入参（如 CNSZX）也解析到主代码
    let aliasCode = null;
    Object.keys(map).forEach(c => {
      const r = map[c];
      if (r && r.enabled !== false && Array.isArray(r.aliases) && r.aliases.some(a => codeText(a) === raw)) {
        if (aliasCode === null) aliasCode = c;
      }
    });
    if (aliasCode) code = aliasCode;
  }
  const base = map[code];
  const stored = storedRules(overrides)[code];
  if (!base && !stored) return fallbackRule('unknown_port');
  if (stored && (stored.deleted || stored.enabled === false)) return fallbackRule(stored.enabled === false ? 'rule_disabled' : 'unknown_port');

  const baseRule = base && base.source !== 'default' ? base : DEFAULT_PORT_FLOW;
  const isOverride = !!(stored && stored.portCode === code);
  const stepOps = {};
  PORT_KEYS.forEach(k => {
    const b = (baseRule.stepOps && baseRule.stepOps[k]) || DEFAULT_PORT_FLOW.stepOps[k];
    const o = isOverride && stored.stepOps && stored.stepOps[k];
    stepOps[k] = Object.assign({}, b, o || {});
  });
  const timeAnchors = Object.assign({}, baseRule.timeAnchors || {}, isOverride ? (stored.timeAnchors || {}) : {});
  const docs = {
    required: isOverride && stored.docs && Array.isArray(stored.docs.required) ? stored.docs.required.slice() : (baseRule.docs || {}).required || [],
    conditional: isOverride && stored.docs && Array.isArray(stored.docs.conditional) ? stored.docs.conditional.slice() : (baseRule.docs || {}).conditional || []
  };
  return {
    portCode: code,
    name: (isOverride && stored.name) || baseRule.name || code,
    aliases: isOverride && Array.isArray(stored.aliases) ? stored.aliases.slice() : (baseRule.aliases || []).slice(),
    builtIn: !!baseRule.builtIn,
    source: isOverride ? (stored.source || 'override') : baseRule.source,
    configurable: isOverride ? stored.configurable !== false : baseRule.configurable !== false,
    enabled: isOverride ? stored.enabled !== false : baseRule.enabled !== false,
    version: isOverride && Number.isInteger(stored.version) ? stored.version : (baseRule.version || 1),
    stepOps, baseOverrides: Object.assign({}, baseRule.baseOverrides || {}, isOverride ? (stored.baseOverrides || {}) : {}),
    docs, timeAnchors,
    siteTips: isOverride && Array.isArray(stored.siteTips) ? stored.siteTips.slice() : (baseRule.siteTips || []).slice(),
    publicSummary: isOverride && typeof stored.publicSummary === 'string' ? stored.publicSummary : (baseRule.publicSummary || ''),
    internalNote: isOverride ? (stored.internalNote || '') : (baseRule.internalNote || ''),
    deleted: false,
    updatedAt: isOverride ? (stored.updatedAt || 0) : 0,
    updatedBy: isOverride ? (stored.updatedBy || '') : '',
    fallback: false
  };
}

/** §9.3 after 锚点降级：先沿港口步 after 链找，再按固定顺序向前找最近启用的 key；一个都没有则排最后 */
function resolveAnchor(anchorKey, steps, stepOps, visited) {
  if (!anchorKey) return { key: null, fallback: true };
  const present = k => steps.some(s => s.key === k);
  if (present(anchorKey)) return { key: anchorKey, fallback: false };
  visited = visited || {};
  if (visited[anchorKey]) return { key: null, fallback: true };
  visited[anchorKey] = true;
  const op = stepOps && stepOps[anchorKey];
  if (op && op.after) {
    const chained = resolveAnchor(op.after, steps, stepOps, visited);
    if (chained.key) return { key: chained.key, fallback: true };
  }
  const i = ANCHOR_ORDER.indexOf(anchorKey);
  if (i >= 0) {
    for (let j = i - 1; j >= 0; j--) if (present(ANCHOR_ORDER[j])) return { key: ANCHOR_ORDER[j], fallback: true };
  }
  return { key: null, fallback: true };
}

/**
 * §9.4 唯一合成入口：resolveWorkflow → resolvePortFlow → base/extra（条款权威）→ 插港口步（锚点+降级）→ flowOrder → diff。
 * 输出 §5.4 自包含 profile；diffFromDefault 由后端算好，前端只渲染。
 */
function composeFlow(input) {
  const inp = input || {};
  const term = str(inp.tradeTerm, 10).toUpperCase() || 'FOB';
  const flags = inp.flags || {};
  const wf = incoterm.resolveWorkflow(term, flags); // 非法条款 → 400 invalid_trade_term

  let code = null;
  if (inp.portCode != null && String(inp.portCode).trim() !== '') {
    const c = codeText(inp.portCode);
    if (!/^[A-Z]{5}$/.test(c)) throw httpError(400, 'invalid_port_code');
    code = resolvePortCode(c, inp.overrides) || c; // 未知但格式合法 → 保留代码，规则侧回退默认
  } else if (inp.originPortText) {
    code = resolvePortCode(inp.originPortText, inp.overrides);
  }
  const rule = resolvePortFlow(code || '', inp.overrides);
  const fallback = !!rule.fallback;
  const now = Number.isFinite(inp.now) ? inp.now : Date.now();

  // ① base + extra：条款权威；港口只可覆盖 base 0–9 的 toRole（到岸三键恒取条款值）
  const steps = wf.steps.map(s => {
    let toRole = s.toRole;
    if (s.source === 'base') {
      const bo = (rule.baseOverrides || {})[s.key] || {};
      if (bo.toRole && ROLES.indexOf(bo.toRole) >= 0) toRole = bo.toRole;
      const po = (rule.stepOps || {})[s.key];
      if (po) {
        if (po.enabled === false) console.warn('[port-flow] 忽略历史脏数据：base 步 ' + s.key + ' 的 enabled:false（条款权威）');
        if (po.toRole && ROLES.indexOf(po.toRole) >= 0) toRole = po.toRole;
      }
    }
    return { idx: s.idx, key: s.key, title: s.title, toRole, source: s.source };
  });
  const diff = [];
  steps.filter(s => s.source === 'base' && s.toRole !== BASE_ROLE[s.key]).forEach(s => {
    diff.push({ type: 'role_changed', key: s.key, from: BASE_ROLE[s.key], to: s.toRole });
  });

  // ② 插港口步：先放锚点已存在的，再处理互相依赖的港口步，最后按降级规则兜底
  const enabledPorts = PORT_KEYS.filter(k => rule.stepOps[k] && rule.stepOps[k].enabled === true);
  const skippedPortKeys = PORT_KEYS.filter(k => !rule.stepOps[k] || rule.stepOps[k].enabled !== true);
  const insertedByAnchor = {};
  const has = k => steps.some(s => s.key === k);
  function insertAfter(anchorKey, step) {
    let pos = steps.length;
    if (anchorKey && has(anchorKey)) {
      pos = steps.findIndex(s => s.key === anchorKey) + 1;
      const last = insertedByAnchor[anchorKey] && insertedByAnchor[anchorKey].slice(-1)[0];
      if (last) { const li = steps.findIndex(s => s.key === last); if (li >= 0) pos = li + 1; }
    }
    steps.splice(pos, 0, step);
    if (anchorKey) { if (!insertedByAnchor[anchorKey]) insertedByAnchor[anchorKey] = []; insertedByAnchor[anchorKey].push(step.key); }
    return pos;
  }
  const portPlan = enabledPorts.map(k => ({
    key: k, anchor: (rule.stepOps[k].after || DEFAULT_AFTER[k]),
    toRole: ROLES.indexOf(rule.stepOps[k].toRole) >= 0 ? rule.stepOps[k].toRole : PORT_STEP_META[k].toRole,
    note: rule.stepOps[k].note || '', placed: false, anchorFallback: false, actualAfter: null
  }));
  const pending = portPlan.slice(); // 循环会压缩 pending；diff 用完整 portPlan
  for (let guard = 0; pending.length && guard <= PORT_KEYS.length + 2; guard++) {
    const rest = [];
    pending.forEach(p => {
      if (p.placed) return;
      if (has(p.anchor)) {
        insertAfter(p.anchor, { idx: PORT_STEP_META[p.key].idx, key: p.key, title: PORT_STEP_META[p.key].title, toRole: p.toRole, source: 'port', portCode: rule.portCode });
        p.placed = true; p.actualAfter = p.anchor;
      } else rest.push(p);
    });
    if (!rest.length || rest.length === pending.length) { pending.length = 0; rest.forEach(p => pending.push(p)); break; }
    pending.length = 0; rest.forEach(p => pending.push(p));
  }
  // 剩下的是锚点被条款隐藏或指向未启用港口步：按 §9.3 降级插入。
  // 顺序按「原锚点在 ANCHOR_ORDER 中的位置」而非 PORT_KEYS 键序；
  // after 指向另一个待降级港口步时排在其依赖之后，保证 EXW/换条款下港口步不越过真实锚点。
  const pendingByKey = {};
  pending.forEach(p => { pendingByKey[p.key] = p; });
  const rankCache = {};
  function fallbackRank(p, seen) {
    if (rankCache[p.key] !== undefined) return rankCache[p.key];
    seen = seen || {};
    if (seen[p.key]) return ANCHOR_ORDER.length + 2;
    seen[p.key] = true;
    const i = ANCHOR_ORDER.indexOf(p.anchor);
    let rank;
    if (i >= 0) rank = i;
    else if (pendingByKey[p.anchor]) rank = fallbackRank(pendingByKey[p.anchor], seen) + 0.5;
    else rank = ANCHOR_ORDER.length + 1;
    rankCache[p.key] = rank;
    return rank;
  }
  pending.slice().sort((a, b) => fallbackRank(a) - fallbackRank(b)).forEach(p => {
    if (p.placed) return;
    const r = resolveAnchor(p.anchor, steps, rule.stepOps);
    insertAfter(r.key, { idx: PORT_STEP_META[p.key].idx, key: p.key, title: PORT_STEP_META[p.key].title, toRole: p.toRole, source: 'port', portCode: rule.portCode });
    p.placed = true; p.actualAfter = r.key; p.anchorFallback = true;
  });

  // ③ flowOrder：1-based 展示顺序；老记录无此字段仍按 stepIndex 排序（§5.5）
  steps.forEach((s, i) => { s.flowOrder = i + 1; });

  // ④ diffFromDefault（相对「无港口规则」的默认流程）
  if (!fallback) {
    portPlan.forEach(p => {
      const d = { type: 'step_added', key: p.key, title: PORT_STEP_META[p.key].title, after: p.actualAfter };
      if (p.anchorFallback) d.anchorFallback = true;
      if (p.note) d.note = p.note;
      diff.push(d);
    });
    skippedPortKeys.forEach(k => diff.push({ type: 'step_skipped', key: k }));
    (rule.docs.required || []).forEach(v => diff.push({ type: 'doc_added', value: v }));
    (rule.docs.conditional || []).forEach(v => diff.push({ type: 'doc_added', value: v }));
    ANCHOR_FIELDS.forEach(f => {
      const v = rule.timeAnchors[f];
      if (v !== DEFAULT_PORT_FLOW.timeAnchors[f]) diff.push({ type: 'anchor', field: f, value: v, unit: ANCHOR_UNIT[f] || 'h' });
    });
    (rule.siteTips || []).forEach(v => diff.push({ type: 'site_tip', value: v }));
  }

  return {
    portCode: /^[A-Z]{5}$/.test(code || '') ? code : null,
    portName: fallback ? '未识别港口' : (rule.name || ''),
    sourcePortText: str(inp.sourcePortText || inp.originPortText || inp.portCode, 120),
    fallback,
    ruleSource: fallback ? 'default' : rule.source,
    ruleVersion: rule.version || 1,
    resolvedAt: Number.isFinite(inp.resolvedAt) ? inp.resolvedAt : now,
    tradeTerm: term,
    steps,
    skippedPortKeys,
    docs: { required: (rule.docs.required || []).slice(), conditional: (rule.docs.conditional || []).slice() },
    timeAnchors: Object.assign({}, rule.timeAnchors),
    siteTips: (rule.siteTips || []).slice(),
    publicSummary: rule.publicSummary || '',
    diffFromDefault: diff
  };
}

// 公开内容级脱敏（A3）：金额/承诺校验不只守 publicSummary，siteTips / docs / name 同样禁止。
// 规则为估算口径，任何对客可见文本都不得夹带金额数字或「保证 N 天」式承诺。
function assertNoAmountOrPromise(s) {
  const money = /[¥￥$€£]\s*\d|\d[\d,.]*\s*(?:元|美元|美金|人民币|港元|港币|RMB|USD|CNY)/i;
  const promise = /(?:保证|承诺|一定)\s*(?:\d|天内|小时|到港|送达)/;
  if (money.test(s) || promise.test(s)) throw httpError(400, 'rule_validation_failed');
}

/** §7.3 RuleInput 校验：通过返回归一化字段，失败抛带明确错误码的 httpError */
function validateRuleInput(input, opts) {
  const b = input || {};
  const partial = !!(opts && opts.partial);
  const out = {};
  const missing = () => httpError(400, partial ? 'rule_validation_failed' : 'missing_fields');

  if (!partial || b.portCode !== undefined) {
    const c = codeText(b.portCode);
    if (!c) throw partial ? httpError(400, 'invalid_port_code') : missing();
    if (!/^[A-Z]{5}$/.test(c)) throw httpError(400, 'invalid_port_code');
    out.portCode = c;
  }
  if (!partial || b.name !== undefined) {
    const n = str(b.name, 61);
    if (!n) throw missing();
    if (n.length > 60) throw httpError(400, 'rule_validation_failed');
    assertNoAmountOrPromise(n);
    out.name = n;
  }
  if (b.aliases !== undefined || !partial) {
    const a = b.aliases === undefined ? [] : b.aliases;
    if (!Array.isArray(a) || a.length > 20 || a.some(x => typeof x !== 'string' || x.length > 40)) throw httpError(400, 'rule_validation_failed');
    out.aliases = a.slice();
  }
  if (b.enabled !== undefined || !partial) {
    const v = b.enabled === undefined ? true : b.enabled;
    if (typeof v !== 'boolean') throw httpError(400, 'rule_validation_failed');
    out.enabled = v;
  }
  if (b.configurable !== undefined || !partial) {
    const v = b.configurable === undefined ? true : b.configurable;
    if (typeof v !== 'boolean') throw httpError(400, 'rule_validation_failed');
    out.configurable = v;
  }
  if (b.version !== undefined) {
    if (!Number.isInteger(b.version) || b.version < 1) throw httpError(400, 'rule_validation_failed');
    out.version = b.version;
  }
  if (!partial || b.stepOps !== undefined) {
    if (b.stepOps === undefined) throw missing();
    if (!b.stepOps || typeof b.stepOps !== 'object' || Array.isArray(b.stepOps)) throw httpError(400, 'invalid_step_key');
    const ops = {};
    Object.keys(b.stepOps).forEach(k => {
      // 到岸三键与未知键一律拒绝；base key 不得设 enabled:false
      if (EXTRA_KEYS.indexOf(k) >= 0 || (BASE_KEYS.indexOf(k) < 0 && PORT_KEYS.indexOf(k) < 0)) throw httpError(400, 'invalid_step_key');
      const raw = b.stepOps[k];
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw httpError(400, 'rule_validation_failed');
      if (BASE_KEYS.indexOf(k) >= 0 && raw.enabled === false) throw httpError(400, 'invalid_step_key');
      if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') throw httpError(400, 'rule_validation_failed');
      if (raw.after !== undefined && (typeof raw.after !== 'string' || !raw.after.trim())) throw httpError(400, 'rule_validation_failed');
      if (raw.toRole !== undefined && ROLES.indexOf(raw.toRole) < 0) throw httpError(400, 'rule_validation_failed');
      if (raw.note !== undefined && (typeof raw.note !== 'string' || raw.note.length > 200)) throw httpError(400, 'rule_validation_failed');
      if (BASE_KEYS.indexOf(k) >= 0) {
        // base 只允许 toRole / after（enabled 恒由条款决定）
        ops[k] = {};
        if (raw.after !== undefined) ops[k].after = raw.after.trim();
        if (raw.toRole !== undefined) ops[k].toRole = raw.toRole;
      } else {
        ops[k] = {
          enabled: raw.enabled === undefined ? false : raw.enabled,
          after: raw.after === undefined ? DEFAULT_AFTER[k] : raw.after.trim(),
          toRole: raw.toRole === undefined ? PORT_STEP_META[k].toRole : raw.toRole,
          note: raw.note === undefined ? '' : raw.note
        };
      }
    });
    const defaults = DEFAULT_PORT_FLOW.stepOps;
    PORT_KEYS.forEach(k => { if (!ops[k]) ops[k] = Object.assign({}, defaults[k]); });
    out.stepOps = ops;
  }
  if (b.baseOverrides !== undefined || !partial) {
    const ov = b.baseOverrides === undefined ? {} : b.baseOverrides;
    if (!ov || typeof ov !== 'object' || Array.isArray(ov)) throw httpError(400, 'invalid_step_key');
    const clean = {};
    Object.keys(ov).forEach(k => {
      if (BASE_KEYS.indexOf(k) < 0 || EXTRA_KEYS.indexOf(k) >= 0) throw httpError(400, 'invalid_step_key');
      const v = ov[k] || {};
      if (Object.keys(v).some(f => f !== 'toRole')) throw httpError(400, 'rule_validation_failed');
      if (v.toRole !== undefined && ROLES.indexOf(v.toRole) < 0) throw httpError(400, 'rule_validation_failed');
      clean[k] = { toRole: v.toRole };
    });
    out.baseOverrides = clean;
  }
  if (!partial || b.docs !== undefined) {
    if (b.docs === undefined) throw missing();
    const d = b.docs;
    if (!d || typeof d !== 'object' || Array.isArray(d)) throw httpError(400, 'rule_validation_failed');
    const list = key => {
      const a = d[key] === undefined ? [] : d[key];
      if (!Array.isArray(a) || a.length > 40 || a.some(x => typeof x !== 'string' || x.length > 120)) throw httpError(400, 'rule_validation_failed');
      a.forEach(assertNoAmountOrPromise);
      return a.slice();
    };
    out.docs = { required: list('required'), conditional: list('conditional') };
  }
  if (!partial || b.timeAnchors !== undefined) {
    if (b.timeAnchors === undefined) throw missing();
    if (!b.timeAnchors || typeof b.timeAnchors !== 'object' || Array.isArray(b.timeAnchors)) throw httpError(400, 'invalid_anchor');
    const ta = {};
    ANCHOR_FIELDS.forEach(f => {
      const v = b.timeAnchors[f];
      if (!partial || b.timeAnchors[f] !== undefined) {
        if (!Number.isInteger(v)) throw httpError(400, 'invalid_anchor');
        const r = ANCHOR_RANGE[f];
        if (v < r[0] || v > r[1]) throw httpError(400, 'invalid_anchor');
        ta[f] = v;
      }
    });
    out.timeAnchors = ta;
  }
  if (!partial || b.siteTips !== undefined) {
    const t = b.siteTips === undefined ? [] : b.siteTips;
    if (!Array.isArray(t) || t.length < 3 || t.length > 5 || t.some(x => typeof x !== 'string' || x.length > 120)) {
      if (b.siteTips === undefined && !partial) throw missing();
      throw httpError(400, 'rule_validation_failed');
    }
    t.forEach(assertNoAmountOrPromise);
    out.siteTips = t.slice();
  }
  if (!partial || b.publicSummary !== undefined) {
    const s = b.publicSummary === undefined ? '' : b.publicSummary;
    if (!s && !partial) throw missing();
    if (typeof s !== 'string' || s.length > 300) throw httpError(400, 'rule_validation_failed');
    // 数字金额模式（含货币符号/中文币种）与承诺性时效文案一律拒绝
    assertNoAmountOrPromise(s);
    out.publicSummary = s;
  }
  if (b.internalNote !== undefined) {
    if (typeof b.internalNote !== 'string' || b.internalNote.length > 500) throw httpError(400, 'rule_validation_failed');
    out.internalNote = b.internalNote;
  }
  return out;
}

/**
 * 统一 flowOrder 排序：把 composeFlow 的 steps 顺序投射到项目全部存活步骤。
 * · profile 内的 key → 直接取 profile 的 flowOrder，保证前端按 flowOrder 排序与 composeFlow 一致；
 * · 条款隐藏但仍存活的 base/extra 步（如建单无条件种子 10 步时的 EXW booking）→ 按 stepIndex
 *   插回 profile 步之间，港口步 idx 20–25 恒排在这些真实锚点之后，不会越过锚点；
 * · 只写加法字段 flowOrder/toRole，绝不软删 base / extra 步。
 */
function assignFlowOrder(pid, profile) {
  const byKey = {};
  profile.steps.forEach(s => { byKey[s.key] = s; });
  const live = Object.values(data.steps).filter(s => s.projectId === pid && !s.deleted);
  const leftover = live.filter(s => s.source !== 'port' && !byKey[s.key])
    .sort((a, b) => (Number(a.stepIndex) || 0) - (Number(b.stepIndex) || 0));
  const merged = profile.steps.slice();
  leftover.forEach(s => {
    const idx = Number(s.stepIndex) || 0;
    let pos = merged.length;
    for (let i = 0; i < merged.length; i++) {
      if (Number(merged[i].idx) > idx) { pos = i; break; }
    }
    merged.splice(pos, 0, { key: s.key, idx });
  });
  const order = {};
  merged.forEach((s, i) => { order[s.key] = i + 1; });
  let dirty = false;
  live.forEach(s => {
    const fo = order[s.key];
    if (fo === undefined) return;
    if (s.flowOrder !== fo) { s.flowOrder = fo; dirty = true; }
    const ps = byKey[s.key];
    if (ps && s.toRole !== ps.toRole) { s.toRole = ps.toRole; dirty = true; }
  });
  return dirty;
}

/** 未知港口：清空 source:'port' 的旧步，保证 profile 与 data.steps 一致（A7 孤儿步修复） */
function clearPortSteps(pid, now) {
  const t = Number.isFinite(now) ? now : Date.now();
  let dirty = false;
  Object.values(data.steps).forEach(s => {
    if (s.projectId === pid && !s.deleted && s.source === 'port') {
      s.deleted = true; s.updatedAt = t; dirty = true;
    }
  });
  if (dirty) persist();
  return dirty;
}

/** 建单：只写 source:'port' 的步骤 + 既有步骤的加法字段；绝不软删 base / extra 步 */
function applyToNewProject(pid, opts) {
  const o = opts || {};
  const code = resolvePortCode(o.portCode || o.originPortText);
  if (!code) return null; // 未知港口：建单结果与升级前逐字段一致
  const now = Number.isFinite(o.now) ? o.now : Date.now();
  const profile = composeFlow({
    portCode: code, originPortText: o.originPortText || o.portCode || '',
    tradeTerm: o.tradeTerm || (data.projects[pid] || {}).tradeTerm || 'FOB',
    flags: o.flags || {}, now
  });
  profile.steps.filter(s => s.source === 'port').forEach(ps => {
    const exist = Object.values(data.steps).find(s => s.projectId === pid && !s.deleted && s.source === 'port' && s.key === ps.key && s.portCode === ps.portCode);
    if (exist) {
      exist.flowOrder = ps.flowOrder; exist.toRole = ps.toRole; exist.stepIndex = ps.idx; exist.updatedAt = now;
      return;
    }
    const sid = newId('stp');
    data.steps[sid] = {
      id: sid, projectId: pid, stepIndex: ps.idx, key: ps.key, title: ps.title,
      toRole: ps.toRole, source: 'port', portCode: ps.portCode, flowOrder: ps.flowOrder,
      status: 'TODO', note: '', generatedDoc: '', updatedAt: now, deleted: false
    };
  });
  // 全部存活步统一写 flowOrder（含条款隐藏的种子步），前端排序与 composeFlow 顺序一致
  assignFlowOrder(pid, profile);
  const ship = data.shipments[pid] || { projectId: pid, updatedAt: now };
  ship.portFlowProfile = profile;
  ship.updatedAt = now;
  data.shipments[pid] = ship;
  if (data.projects[pid]) data.projects[pid].portCode = code; // 展示用反范式字段
  persist();
  return profile;
}

/**
 * 转单对账（照 routes-inquiry.js applyTradeTermSteps 模式）：
 * 按 key 分组保留主记录、重复软删、集合外港口步软删、缺失补 TODO；保留既有 status/note/generatedDoc。
 * 只动 source:'port' 的步骤与 flowOrder/toRole 加法字段，base / incoterm extra 步绝不软删。
 */
function reconcilePortSteps(pid, opts) {
  const o = opts || {};
  const ship = data.shipments[pid] || {};
  const code = resolvePortCode(o.portCode || o.originPortText || ship.origin);
  if (!code) return null; // 调用方已 guard；无港口时对既有步骤零改动
  const now = Number.isFinite(o.now) ? o.now : Date.now();
  const old = ship.portFlowProfile;
  const sourcePortText = str(o.originPortText || ship.origin || o.portCode || '', 120);
  const sameAsOld = old && old.portCode === code && old.tradeTerm === String(o.tradeTerm || 'FOB').toUpperCase()
    && old.ruleVersion === resolvePortFlow(code).version && old.sourcePortText === sourcePortText;
  const profile = composeFlow({
    portCode: code, originPortText: o.originPortText || ship.origin || o.portCode || '',
    tradeTerm: o.tradeTerm || 'FOB', flags: o.flags || {}, now,
    resolvedAt: sameAsOld ? old.resolvedAt : now // 港口未变时逐字段幂等
  });
  const byKey = {};
  profile.steps.forEach(s => { byKey[s.key] = s; });
  let dirty = false;

  // 港口步：先按 key 选主记录（优先本港口），其余与集合外的旧港口步软删
  const portSteps = Object.values(data.steps).filter(s => s.projectId === pid && !s.deleted && s.source === 'port');
  const keep = {};
  portSteps.forEach(s => {
    const desired = byKey[s.key] && byKey[s.key].source === 'port' && s.portCode === profile.portCode;
    if (desired && !keep[s.key]) { keep[s.key] = s; return; }
    s.deleted = true; s.updatedAt = now; dirty = true;
  });
  profile.steps.filter(s => s.source === 'port').forEach(ps => {
    const s = keep[ps.key];
    if (s) {
      // 保留 status / note / generatedDoc；只对齐归属 / 索引（顺序与角色交给 assignFlowOrder 统一写）
      let stepDirty = false;
      if (s.portCode !== ps.portCode) { s.portCode = ps.portCode; stepDirty = true; }
      if (s.stepIndex !== ps.idx) { s.stepIndex = ps.idx; stepDirty = true; }
      if (stepDirty) { s.updatedAt = now; dirty = true; }
      return;
    }
    const sid = newId('stp');
    data.steps[sid] = {
      id: sid, projectId: pid, stepIndex: ps.idx, key: ps.key, title: ps.title,
      toRole: ps.toRole, source: 'port', portCode: ps.portCode, flowOrder: ps.flowOrder,
      status: 'TODO', note: '', generatedDoc: '', updatedAt: now, deleted: false
    };
    dirty = true;
  });
  // 全部存活步（base/extra/港口）统一写 flowOrder/toRole：顺序与 composeFlow 一致，
  // 条款隐藏但存活的种子步也拿到 flowOrder，不会排在港口步之后造成错序。
  if (assignFlowOrder(pid, profile)) dirty = true;

  const shipRef = data.shipments[pid] || { projectId: pid, updatedAt: now };
  if (JSON.stringify(shipRef.portFlowProfile || null) !== JSON.stringify(profile)) {
    shipRef.portFlowProfile = profile;
    shipRef.updatedAt = now;
    data.shipments[pid] = shipRef;
    dirty = true;
  }
  if (data.projects[pid] && data.projects[pid].portCode !== profile.portCode) {
    data.projects[pid].portCode = profile.portCode;
    dirty = true;
  }
  if (dirty) persist();
  return profile;
}

module.exports = {
  BUILTIN_PORT_FLOW_RULES: BUILTIN_PORT_FLOW_RULES,
  DEFAULT_PORT_FLOW: DEFAULT_PORT_FLOW,
  PORT_STEP_META: PORT_STEP_META,
  BASE_TITLES: BASE_TITLES,
  BASE_ROLE: BASE_ROLE,
  resolvePortCode: resolvePortCode,
  resolvePortFlow: resolvePortFlow,
  composeFlow: composeFlow,
  validateRuleInput: validateRuleInput,
  applyToNewProject: applyToNewProject,
  reconcilePortSteps: reconcilePortSteps,
  clearPortSteps: clearPortSteps
};
