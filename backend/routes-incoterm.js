// 端点组：贸易条款驱动工作流（P9，site-spec-p9-incoterm.md）
// 由 server.js 末尾 require 注入：require("./routes-incoterm")(app);
//
// 职责（规格 §4/§5）：
//   · INCO_PROFILES：六大贸易条款画像（启用基础步骤 / 条件步骤 / 建议勾选 / 责任矩阵 / 单据说明）
//   · resolveWorkflow(tradeTerm, flags)：纯函数解析器，未知条款抛 400 invalid_trade_term
//   · GET  /api/workflow/profile   —— 只读解析（选条款时前端联动责任面板）
//   · POST /api/workflow/snapshot  —— 解析结果快照固化进 data.shipments[pid].workflowProfile
//
// 硬性约束（规格 §1.3/§10）：
//   · 零新 npm 依赖；既有端点签名/字段语义一律不改，只许新增；
//   · data.json 既有结构不动，仅在既有 shipments 记录上新增可选字段 workflowProfile；
//   · 不服务端懒快照：快照只在显式调 snapshot 时落库（老订单回退由前端懒解析，规格 §8）；
//   · billTo/billToAlt 仅作快照字段，不接入 routes-finance.js（F09 前向集成，本期不做）。
const { data, persist } = require('./store');
const auth = require('./auth');
const { authUser, requireMain, requireAdmin, adminOnly } = auth;
const notify = require('./notify');
const { httpError, requireModule, logOp } = notify;

// ---------- 本地鉴权（与其他 routes-* 一致：含 user.deleted 校验） ----------
function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.extra) Object.assign(body, e.extra);
  res.status((e && e.status) || 500).json(body);
}
function str(v, max) { const s = String(v == null ? '' : v).trim(); return max ? s.slice(0, max) : s; }
/** 勾选态归一：query 字符串 '1'/'true' 与 body 布尔 true 均为真，其余为假 */
function flagOf(v) {
  if (v === true) return true;
  const s = String(v == null ? '' : v).trim().toLowerCase();
  return s === '1' || s === 'true';
}

// ================= 贸易条款画像（规格 §4，只读常量，不落库） =================

// 追加步骤（到岸条款，展示型节点：无 DB step 记录、无操作面板，规格 §4.2）
const EXTRA_STEP_META = {
  10: { key: 'import_customs', title: '进口清关（目的地）', toRole: 'CUSTOMS' },
  11: { key: 'duty', title: '缴纳进口关税', toRole: 'ADMIN' },
  12: { key: 'delivery', title: '目的地派送', toRole: 'FLEET' }
};

// 基础 10 步标题/责任角色：逐字抄自 server.js 18–29 行 WORKFLOW（含 ①–⑩ 前缀），
// 保证解析出的 steps 与建单时种子步骤（data.steps）同源同文，前端时间轴渲染不漂移。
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
const ALL_BASE_KEYS = ['intake', 'quote', 'shipping_order', 'review', 'booking', 'dispatch', 'pickup_load', 'customs', 'arrive', 'load_bl'];
const ALL_BASE_10 = ALL_BASE_KEYS; // FOB/CIF/CFR/DDP/DAP 均启用全部 10 步（规格 §4.1）

const INCO_PROFILES = {
  FOB: {
    label: '船上交货', baseSteps: ALL_BASE_10, flagSteps: {}, extraSteps: [],
    suggestFlags: { needTruck: true, needCustoms: true, needInsurance: false },
    responsibilities: {
      freightPayer: '收货人(买方)付海运，货代被指定收起运港local', insurance: '买方', exportCustoms: '卖方/货代',
      importCustoms: '不纳入', delivery: '不纳入', duty: '买方', billTo: '托运人(卖方)', billToAlt: '收货人(买方)'
    },
    docNotes: {
      bl: '运费条款 FOB：海运费到付(Freight Collect)，保险由买方自理',
      booking: 'FOB：起运港local费用由托运人结算；收货人指定货代时见备注',
      decl: 'FOB：出口报关由卖方/货代负责',
      contract: 'FOB 条款下甲方（托运人）结算起运港费用，海运费及保险由买方安排'
    }
  },
  CIF: {
    label: '成本加保险费', baseSteps: ALL_BASE_10, flagSteps: {}, extraSteps: [],
    suggestFlags: { needTruck: true, needCustoms: true, needInsurance: true },
    responsibilities: {
      freightPayer: '卖方/货代', insurance: '卖方(CIF含保险，卖方购买)', exportCustoms: '卖方/货代',
      importCustoms: '不纳入', delivery: '不纳入', duty: '买方', billTo: '托运人(卖方)', billToAlt: ''
    },
    docNotes: {
      bl: 'CIF：运费预付(Freight Prepaid)，保险由卖方投保（货值×0.03%–0.1%）',
      booking: 'CIF：起运港local费用由托运人结算，海运费与保险由卖方/货代安排',
      decl: 'CIF：出口报关由卖方/货代负责',
      contract: 'CIF 条款下甲方（托运人）结算起运港费用，海运费及保险由卖方/货代安排'
    }
  },
  CFR: {
    label: '成本加运费', baseSteps: ALL_BASE_10, flagSteps: {}, extraSteps: [],
    suggestFlags: { needTruck: true, needCustoms: true, needInsurance: false },
    responsibilities: {
      freightPayer: '卖方/货代', insurance: '买方自理(CFR不含保险)', exportCustoms: '卖方/货代',
      importCustoms: '不纳入', delivery: '不纳入', duty: '买方', billTo: '托运人(卖方)', billToAlt: ''
    },
    docNotes: {
      bl: 'CFR：运费预付(Freight Prepaid)，保险由买方自理',
      booking: 'CFR：起运港local费用由托运人结算，海运费由卖方/货代支付，保险买方自理',
      decl: 'CFR：出口报关由卖方/货代负责',
      contract: 'CFR 条款下甲方（托运人）结算起运港费用及海运费，保险由买方自理'
    }
  },
  EXW: {
    label: '工厂交货', baseSteps: ['intake', 'quote'],
    flagSteps: { needCustoms: ['review', 'customs'], needTruck: ['dispatch', 'pickup_load'] },
    extraSteps: [],
    suggestFlags: { needTruck: false, needCustoms: false, needInsurance: false },
    responsibilities: {
      freightPayer: '买方(收货人)', insurance: '买方', exportCustoms: '买方自理',
      importCustoms: '可选纳入(受托进口时)', delivery: '可选纳入', duty: '买方', billTo: '收货人(买方)', billToAlt: '托运人(卖方)'
    },
    docNotes: {
      bl: 'EXW：买方安排全程运输，出口报关通常由买方自理',
      booking: 'EXW：买方委托货代时按勾选项生成相应执行步骤',
      decl: 'EXW：出口报关通常由买方自理（受托时由货代办理）',
      contract: 'EXW 条款下买方安排全程运输，货代按受托范围执行'
    }
  },
  DDP: {
    label: '完税后交货', baseSteps: ALL_BASE_10, flagSteps: {}, extraSteps: [10, 11, 12],
    suggestFlags: { needTruck: true, needCustoms: true, needInsurance: true },
    responsibilities: {
      freightPayer: '卖方/货代(全程)', insurance: '卖方(通常)', exportCustoms: '货代',
      importCustoms: '纳入(货代负责)', delivery: '纳入(货代派送)', duty: '卖方/货代(DDP下卖方缴进口关税)',
      billTo: '托运人(卖方)', billToAlt: ''
    },
    docNotes: {
      bl: 'DDP完税后交货：运费预付，进口清关与关税由卖方/货代承担',
      booking: 'DDP：起运港local费用、海运费及进口段费用由卖方/货代结算',
      decl: 'DDP：出口报关由货代负责，进口清关与关税由卖方/货代承担',
      contract: 'DDP 条款下甲方（托运人）承担全程费用，含进口清关与关税'
    }
  },
  DAP: {
    label: '目的地交货', baseSteps: ALL_BASE_10, flagSteps: {}, extraSteps: [12],
    suggestFlags: { needTruck: true, needCustoms: true, needInsurance: true },
    responsibilities: {
      freightPayer: '卖方/货代', insurance: '卖方(通常)', exportCustoms: '货代',
      importCustoms: '不纳入(买方清关)', delivery: '纳入(货代目的地派送)', duty: '买方(DAP不含关税)',
      billTo: '托运人(卖方)', billToAlt: ''
    },
    docNotes: {
      bl: 'DAP目的地交货：运费预付，含目的地派送，进口清关与关税由买方承担',
      booking: 'DAP：起运港local费用与海运费由卖方/货代结算，含目的地派送',
      decl: 'DAP：出口报关由货代负责，进口清关与关税由买方承担',
      contract: 'DAP 条款下甲方（托运人）承担运费及目的地派送，进口清关与关税由买方负责'
    }
  }
};

/** 条款解析（规格 §5.1 纯函数）：flags = {needTruck,needCustoms,needInsurance}；未知条款抛 400 */
function resolveWorkflow(tradeTerm, flags) {
  const term = String(tradeTerm == null ? '' : tradeTerm).trim().toUpperCase();
  const p = INCO_PROFILES[term];
  if (!p) throw httpError(400, 'invalid_trade_term');
  flags = flags || {};
  const enabled = new Set(p.baseSteps);
  Object.keys(p.flagSteps || {}).forEach(fk => {
    if (flags[fk]) (p.flagSteps[fk] || []).forEach(k => enabled.add(k));
  });
  // EXW：出口段受托（勾了报关或拖车任一）时补齐 shipping_order/booking/arrive/load_bl（规格 §4.3）
  if (term === 'EXW' && (flags.needCustoms || flags.needTruck)) {
    ['shipping_order', 'booking', 'arrive', 'load_bl'].forEach(k => enabled.add(k));
  }
  const steps = [], hiddenKeys = [];
  ALL_BASE_KEYS.forEach((k, i) => {
    if (enabled.has(k)) steps.push({ idx: i, key: k, title: BASE_TITLES[k], toRole: BASE_ROLE[k], source: 'base' });
    else hiddenKeys.push(k);
  });
  (p.extraSteps || []).forEach(i => steps.push(Object.assign({ idx: i, source: 'extra' }, EXTRA_STEP_META[i])));
  steps.sort((a, b) => a.idx - b.idx);
  return {
    tradeTerm: term, label: p.label, steps, hiddenKeys,
    responsibilities: p.responsibilities, suggestFlags: p.suggestFlags, docNotes: p.docNotes
  };
}

/** 单据条款说明助手（供 routes-doctpl.js additive 使用）：未知/空条款或无该类型说明返回 '' */
function docNotesFor(tradeTerm, type) {
  const p = INCO_PROFILES[String(tradeTerm == null ? '' : tradeTerm).trim().toUpperCase()];
  if (!p) return '';
  return (p.docNotes || {})[type] || '';
}
/** 责任矩阵助手（供 routes-doctpl.js DECL 报关责任说明使用）：未知条款返回 {} */
function responsibilitiesFor(tradeTerm) {
  const p = INCO_PROFILES[String(tradeTerm == null ? '' : tradeTerm).trim().toUpperCase()];
  return p ? p.responsibilities : {};
}

// 成员判定：照 routes-files.js projGuard 口径（isMain 放行 / owner / 未删成员记录）
function isProjectMember(user, pid) {
  if (!user) return false;
  if (user.isMain) return true;
  const p = data.projects[pid];
  if (!p) return false;
  if (p.ownerId === user.id) return true;
  return Object.values(data.members || {}).some(m => !m.deleted && m.projectId === pid && m.userId === user.id);
}

// ================= 端点 =================
function register(app) {

  // 1. GET /api/workflow/profile —— 只读解析（选条款 → 责任面板 + 步骤显隐）
  app.get('/api/workflow/profile', authUser, requireModule('orders'), (req, res) => {
    try {
      const tradeTerm = str(req.query.tradeTerm, 10);
      if (!tradeTerm) throw httpError(400, 'missing_trade_term');
      const flags = {
        needTruck: flagOf(req.query.needTruck),
        needCustoms: flagOf(req.query.needCustoms),
        needInsurance: flagOf(req.query.needInsurance)
      };
      const profile = resolveWorkflow(tradeTerm, flags); // 未知条款 → 400 invalid_trade_term
      res.json({ ok: true, profile });
    } catch (e) { fail(res, e); }
  });

  // 2. POST /api/workflow/snapshot —— 条款解析结果快照固化进 shipment.workflowProfile
  app.post('/api/workflow/snapshot', authUser, requireModule('orders'), (req, res) => {
    try {
      const b = req.body || {};
      const pid = str(b.pid, 40);
      const tradeTerm = str(b.tradeTerm, 10);
      if (!pid || !tradeTerm) throw httpError(400, 'missing_fields');
      const p = data.projects[pid];
      if (!p || p.deleted) throw httpError(404, 'project_not_found');
      if (!isProjectMember(req.user, pid)) throw httpError(403, 'forbidden');
      const sourceFlags = {
        needTruck: flagOf(b.needTruck),
        needCustoms: flagOf(b.needCustoms),
        needInsurance: flagOf(b.needInsurance)
      };
      const profile = resolveWorkflow(tradeTerm, sourceFlags); // 未知条款 → 400 invalid_trade_term
      // 快照自包含：渲染与单据只读 workflowProfile，INCO_PROFILES 日后调整不影响历史订单（规格 §2/§8）
      const ship = data.shipments[pid] || { projectId: pid, updatedAt: 0, deleted: false };
      ship.workflowProfile = Object.assign({}, profile, { resolvedAt: Date.now(), sourceFlags });
      ship.tradeTerm = profile.tradeTerm; // 与既有 PUT /shipment 同源落库，幂等
      ship.updatedAt = Date.now();
      data.shipments[pid] = ship;
      persist();
      logOp(req.user, {
        action: 'UPDATE', entity: 'SHIPMENT', entityId: pid, projectId: pid,
        summary: '固化贸易条款工作流快照 ' + profile.tradeTerm + '（' + profile.steps.length + ' 步）',
        detail: { tradeTerm: profile.tradeTerm, sourceFlags }
      });
      persist();
      if (global.__broadcast) global.__broadcast(pid, { type: 'changed', projectId: pid, entity: 'shipment', id: pid, at: ship.updatedAt });
      res.json({ ok: true, profile: ship.workflowProfile });
    } catch (e) { fail(res, e); }
  });

  console.log('[routes] P9 贸易条款驱动工作流路由已注册（profile + snapshot，共 2 个端点）');
}

module.exports = register;
module.exports.INCO_PROFILES = INCO_PROFILES;
module.exports.resolveWorkflow = resolveWorkflow;
module.exports.docNotesFor = docNotesFor;
module.exports.responsibilitiesFor = responsibilitiesFor;
