// 多方协同角色引擎（辰运通 · 多角色泳道）
// 设计要点（见对话架构方案）：
//   · 一票委托(project) 是共享主干；货代内部 10 步作为「主干进度」。
//   · 每类外部角色挂一条「泳道(lane)」：CUSTOMER / FLEET / OVERSEAS / CARRIER_BOX。
//   · 外部角色看到的节点 = 本泳道的可操作节点 + 主干进度的只读镜像（"我方走到哪，客户跟到哪"）。
//   · 自动注册：录入联系人手机号即按角色自动开户并绑 participant。
//   · 信息隔离：节点标题/状态对参与方可见；内部备注/他方联系方式/价格仅货代或归属方可见。
//   · 强提醒/红点：本角色待办且未完成 = 红点 + STRONG 通知。
//
// 本文件零副作用，仅暴露纯函数；副作用（写库/发通知）由调用方在 routes-* 中执行，便于测试。
// 优化规格 v2（docs/multirole-optimize-spec-2026-11-12.md）§2：
//   · 泳道步骤只写 data.laneSteps，data.steps 主轴 10/13 步契约不变。
//   · 附件只存引用（attachmentId），视图绝不返回 data/base64；跨角色资料走 shared 白名单投影。
//   · 审批节点职责分离：执行方 SUBMITTED、审批方 APPROVED/REJECTED，状态机见 LANE_STATUS。

const { data, persist, newId } = require('./store');
const auth = require('./auth');
// AX 组（港口步/到岸三键开放角色确认入口）：只读引用港口规则引擎与条款解析器，
// 用于在补种/视图阶段判定「本项目实际启用了哪条港口步、哪个到岸步」。
// 二者均为纯函数模块（port-flow → routes-incoterm → store/auth/notify），无反向依赖，不成环。
const portFlow = require('./port-flow');
const incoterm = require('./routes-incoterm');

// ============ 角色 ============
// 既有角色：ADMIN / FORWARDER。新增外部协作角色。
const ROLES = {
  ADMIN: 'ADMIN',
  FORWARDER: 'FORWARDER',
  CUSTOMER: 'CUSTOMER',   // 客户（货主/发货人）
  FLEET: 'FLEET',         // 车队
  OVERSEAS: 'OVERSEAS',   // 海外货代
  CARRIER_BOX: 'CARRIER_BOX', // 船公司箱管部门（车队提空箱的审批方）
  CUSTOMS: 'CUSTOMS'          // 报关行
};
// 外部协作角色（非货代内部）
function isExternalRole(role) {
  return role === ROLES.CUSTOMER || role === ROLES.FLEET ||
    role === ROLES.OVERSEAS || role === ROLES.CARRIER_BOX || role === ROLES.CUSTOMS;
}

// ============ 泳道状态机（优化规格 §2.1）============
const LANE_STATUS = {
  TODO: 'TODO',
  SUBMITTED: 'SUBMITTED',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
  DONE: 'DONE'
};
function isDoneStatus(status) {
  return status === LANE_STATUS.DONE || status === LANE_STATUS.APPROVED;
}
// 完成态集合：供 routes-* 汇总"我的待办/已完成"时共用同一判据，
// 避免各处手写 status==='DONE'||'APPROVED' 漂移（审批通过也是完成）。
const LANE_STATUS_DONE = new Set([LANE_STATUS.DONE, LANE_STATUS.APPROVED]);

// ============ 泳道定义 ============
// 每个 lane 是一组有序节点。节点字段：
//   key                    全局唯一键（落库 laneSteps.key）
//   title                  显示标题
//   ownerType              执行方角色（谁来做）
//   approvalFor            若为审批节点，指定「审批动作由哪个角色完成」
//   requiredFields         需填写的字段标签数组
//   requiredAttachments    需上传的证据标签数组
//   mapsToStepIndex        该泳道完成时回写的主干步骤锚点：数字 stepIndex 或稳定 key（单个/数组）
//   skipUnlessTerm         仅在指定贸易条款下才需要（如海外泳道仅 DAP/DDP）
//   visibleToRoles         哪些角色可在 shared 区看到本节点投影
//   sharedFields           shared 区允许投影的字段白名单（不含白名单外字段）
//   approvalFields         审批方回填字段（如放箱号）
//   approvalAttachments    审批方回传凭证（如放箱凭证）
const LANE_DEFS = {
  // 客户泳道：确认报价/签委托书 → 提供货况 → 提供报关单证 → 确认提单 → 确认付款
  CUSTOMER: {
    title: '客户（货主）协同',
    spineMirror: true,           // 同时镜像主干进度（只读）
    nodes: [
      { key: 'c_quote', title: '① 确认报价并签署委托书', ownerType: 'CUSTOMER',
        requiredFields: ['委托方名称', '联系人', '联系电话'],
        requiredAttachments: ['委托书/合同签章', '营业执照/开票资料'] },
      { key: 'c_cargo', title: '② 提供货况与装箱时间地点', ownerType: 'CUSTOMER',
        requiredFields: ['货好日期', '装箱地址', '件数/毛重/体积', '中英文货描/HS编码'],
        requiredAttachments: ['商业发票', '装箱单'],
        visibleToRoles: ['FLEET', 'FORWARDER'],
        sharedFields: ['货好日期', '装箱地址', '件数/毛重/体积'] },
      { key: 'c_customs_docs', title: '③ 提供报关单证', ownerType: 'CUSTOMER',
        requiredFields: ['报关委托方'], requiredAttachments: ['报关单证', '报关委托书'],
        visibleToRoles: ['FORWARDER'], sharedFields: [] },
      { key: 'c_bl', title: '④ 确认提单与收货人信息', ownerType: 'CUSTOMER',
        requiredFields: ['收货人', '通知人', '提单要求', '运费条款(预付/到付)'],
        requiredAttachments: ['提单确认件', '电放保函'],
        visibleToRoles: ['FORWARDER', 'OVERSEAS'],
        sharedFields: ['收货人', '通知人', '提单要求'] },
      { key: 'c_pay', title: '⑤ 确认费用并付款', ownerType: 'CUSTOMER',
        requiredFields: ['确认金额'], requiredAttachments: ['付款水单', '费用确认书'] }
    ]
  },
  // 车队泳道：申请提空箱 → 提空 → 配合装箱 → 重箱回场
  FLEET: {
    title: '车队作业',
    spineMirror: false,
    mapsToStepIndex: 'pickup_load', // 主干「⑦ 提箱装箱 · 报 VGM」；key 锚定，避免跨条款 stepIndex 重排串位
    nodes: [
      { key: 'f_apply', title: '① 向船公司箱管部门申请提空箱', ownerType: 'FLEET',
        approvalFor: 'CARRIER_BOX',
        requiredFields: ['箱型', '提箱数量', '船名航次', '提箱堆场'],
        requiredAttachments: ['订舱确认/S-O'],
        approvalFields: ['放箱号', '放箱堆场', '用箱截止'],
        approvalAttachments: ['放箱凭证'],
        visibleToRoles: ['FORWARDER', 'CARRIER_BOX'], sharedFields: [] },
      { key: 'f_pick', title: '② 去集装箱堆场提空箱', ownerType: 'FLEET',
        requiredFields: ['箱号', '铅封号', '提箱时间'],
        requiredAttachments: ['空箱照片', '设备交接单EIR'],
        visibleToRoles: ['CUSTOMER', 'FORWARDER'],
        sharedFields: ['箱号', '铅封号', '提箱时间'] },
      { key: 'f_load', title: '③ 到指定地点配合货主装箱', ownerType: 'FLEET',
        requiredFields: ['VGM重量', '进港时间', '截关时间', '装箱时间地点', '实装件毛体'],
        requiredAttachments: ['装箱照片', '装箱单', 'VGM磅单'],
        visibleToRoles: ['CUSTOMER', 'FORWARDER'],
        sharedFields: ['VGM重量', '进港时间', '截关时间', '装箱时间地点'] },
      { key: 'f_return', title: '④ 重箱返回堆场', ownerType: 'FLEET',
        requiredFields: ['箱号', '进港时间'],
        requiredAttachments: ['铅封照片', '重箱回场EIR/码头收据'],
        visibleToRoles: ['CUSTOMER', 'FORWARDER'],
        sharedFields: ['箱号', '进港时间'] },
      // ===== AX 组：港口专项步开放外部确认入口（仅项目实际启用该港口步时才补种）=====
      // key 用中性前缀 port_/dst_，避开 f_/o_/c_/k_ 计数契约；node 级 mapsToStepIndex 单节点完成即回写主干。
      { key: 'port_gate', title: '港 · 闸口预约（办理通行凭证）', ownerType: 'FLEET',
        requiredFields: ['预约时间', '闸口编号'],
        requiredAttachments: ['闸口预约凭证'],
        mapsToStepIndex: 'gate_appointment',
        visibleToRoles: ['FORWARDER'], sharedFields: ['预约时间', '闸口编号'] },
      { key: 'port_weight', title: '港 · 超重限高核验', ownerType: 'FLEET',
        requiredFields: ['车型', '箱重核验结果'],
        requiredAttachments: ['称重/限高核验凭证'],
        mapsToStepIndex: 'weight_height_check',
        visibleToRoles: ['FORWARDER'], sharedFields: ['箱重核验结果'] },
      { key: 'port_truck_window', title: '港 · 限行时段放行核验', ownerType: 'FLEET',
        requiredFields: ['放行时段', '车牌号'],
        requiredAttachments: ['限行时段放行凭证'],
        mapsToStepIndex: 'truck_window_check',
        visibleToRoles: ['FORWARDER'], sharedFields: ['放行时段'] },
      { key: 'port_barge', title: '港 · 内河驳船水水中转接驳', ownerType: 'FLEET',
        requiredFields: ['驳船船名航次', '接驳时间'],
        requiredAttachments: ['水水中转接驳单'],
        mapsToStepIndex: 'barge_transfer',
        visibleToRoles: ['FORWARDER'], sharedFields: ['接驳时间'] },
      // 到岸派送：原 toRole=FLEET，DDP/DAP 才补种
      { key: 'dst_delivery', title: '岸 · 目的地派送', ownerType: 'FLEET',
        requiredFields: ['派送地址', '收货联系人', '派送预约号/时间窗'],
        requiredAttachments: ['派送凭证/签收预约单'],
        mapsToStepIndex: 'delivery',
        visibleToRoles: ['FORWARDER', 'OVERSEAS'], sharedFields: ['派送地址', '派送预约号/时间窗'] }
    ]
  },
  // 海外货代泳道：接收信息 → 确认清关资料 → 安排派送 → 回传 POD
  OVERSEAS: {
    title: '海外货代协同',
    spineMirror: false,
    mapsToStepIndex: ['import_customs', 'duty', 'delivery'], // 目的港「⑪ 进口清关 / ⑫ 缴纳关税 / ⑬ 派送」；跨条款只有 DDP 三步齐全
    skipUnlessTerm: ['DAP', 'DDP'], // 仅到门/完税条款需要海外段
    nodes: [
      { key: 'o_receive', title: '① 接收订舱与货物信息', ownerType: 'OVERSEAS',
        requiredFields: ['目的港代理确认', '到货通知AN', 'ETA'],
        requiredAttachments: ['主分单B/L'] },
      { key: 'o_clear', title: '② 确认目的港清关资料', ownerType: 'OVERSEAS',
        requiredFields: ['清关放行状态', '目的港费用确认', '免堆期/滞箱费确认', '关税完税凭证号(DDP)'],
        requiredAttachments: ['提单副本', '商业发票', '装箱单', '原产地证', '提货单D/O', '目的港费用确认单'],
        visibleToRoles: ['FORWARDER', 'CUSTOMER'], sharedFields: ['清关放行状态'] },
      { key: 'o_deliver', title: '③ 安排目的港提货派送', ownerType: 'OVERSEAS',
        requiredFields: ['派送地址', '收货联系人', '派送预约号/时间窗'],
        requiredAttachments: ['派送凭证/签收预约单'] },
      { key: 'o_pod', title: '④ 回传签收 POD', ownerType: 'OVERSEAS',
        requiredFields: ['异常/短少备注'],
        requiredAttachments: ['POD签收单', '签收现场照片'] },
      // ===== AX 组：缴税开放外部入口。用户决策：原 toRole=ADMIN 的 duty 归 OVERSEAS 海外货代确认，
      // 与 import_customs/delivery 同泳道逻辑连贯；node 级 mapsToStepIndex:'duty' 单节点完成即回写主干。
      { key: 'dst_duty', title: '岸 · 缴纳进口关税', ownerType: 'OVERSEAS',
        requiredFields: ['完税凭证号', '缴税日期'],
        requiredAttachments: ['缴税凭证/完税证明'],
        mapsToStepIndex: 'duty',
        visibleToRoles: ['FORWARDER', 'CUSTOMS'], sharedFields: ['完税凭证号', '缴税日期'] }
    ]
  },
  // 报关行：接收单证 → 申报 → 海关放行回传
  CUSTOMS: {
    title: '报关行作业',
    spineMirror: false,
    // AQ-2：报关行核心节点全 DONE 时回写主干「⑧ 报关」（server.js STEP_DEFS 的 key='customs'）。
    // 与 FLEET→pickup_load、OVERSEAS→到岸三键同口径；节点必填/可见性定义不动。
    mapsToStepIndex: 'customs',
    nodes: [
      { key: 'k_recv', title: '① 接收报关单证与委托书', ownerType: 'CUSTOMS',
        requiredAttachments: ['报关单证', '报关委托书'],
        visibleToRoles: ['FORWARDER'], sharedFields: [] },
      { key: 'k_declare', title: '② 申报报关（录入报关单号）', ownerType: 'CUSTOMS',
        requiredFields: ['报关单号'],
        visibleToRoles: ['FORWARDER'], sharedFields: ['报关单号'] },
      { key: 'k_release', title: '③ 海关放行（一放/二放）', ownerType: 'CUSTOMS',
        requiredFields: ['一放时间', '二放时间'],
        visibleToRoles: ['FORWARDER'], sharedFields: ['一放时间', '二放时间'] },
      // ===== AX 组：港口二放确认 + 到岸进口清关开放报关行确认入口（按需补种）。
      // 追加在末尾，不动 nodes[0..2] 的既有字段（aq-customs-spine 静态断言锁定）。
      { key: 'port_release', title: '港 · 二放确认（进港落箱后放行）', ownerType: 'CUSTOMS',
        requiredFields: ['放行时间'],
        requiredAttachments: ['二放放行凭证'],
        mapsToStepIndex: 'release_confirm',
        visibleToRoles: ['FORWARDER'], sharedFields: ['放行时间'] },
      { key: 'dst_import_customs', title: '岸 · 目的地进口清关', ownerType: 'CUSTOMS',
        requiredFields: ['清关放行状态'],
        requiredAttachments: ['进口清关放行单'],
        mapsToStepIndex: 'import_customs',
        visibleToRoles: ['FORWARDER', 'OVERSEAS'], sharedFields: ['清关放行状态'] }
    ]
  },
  // 箱管部门：仅审批车队提空申请（作为 FLEET 泳道 f_apply 的审批方出现，不单独成泳道）
  CARRIER_BOX: { title: '船公司箱管部门', spineMirror: false, nodes: [] }
};

// 主干步骤索引 → 该步「需客户确认」的归属。规格 §2.2 起不再作为 interactive 开关；
// R7 复用为「客户主干镜像去重」依据：这两步已由 c_quote / c_bl 泳道节点单一承载，
// 镜像里再出现一次会让客户看到重复的两条进度、困惑「该点哪边」。
// 注意：只从只读镜像中排除，主干 data.steps 本身不动（货代/门户视图仍完整）。
const SPINE_CUSTOMER_STEPS = [1, 9]; // ② 报价确认（c_quote）、⑩ 提单确认（c_bl）

// 主干镜像排序：必须与货代端 admin/index.html 的 pfSortSteps 完全一致——
// 有 flowOrder 用 flowOrder（港口流程把港口步按锚点插在中间），老记录退回 stepIndex。
// 否则港口步 idx=20..25 会在外部角色的 stepIndex 排序里全挤到末尾，与货代端顺序不一致，
// 违反「各角色进度互通、顺序一致」。纯展示排序，不改任何数据。
function sortSpineSteps(arr) {
  const num = n => { const v = Number(n); return Number.isFinite(v) ? v : null; };
  return (arr || []).slice().sort((a, b) => {
    const af = num(a && a.flowOrder), bf = num(b && b.flowOrder);
    if (af != null || bf != null) {
      if (af == null) return 1;
      if (bf == null) return -1;
      if (af !== bf) return af - bf;
    }
    const av = num(a && a.stepIndex), bv = num(b && b.stepIndex);
    if (av == null && bv == null) return 0;
    if (av == null) return 1;
    if (bv == null) return -1;
    return av - bv;
  });
}
// ============ 入参校验 ============
function roleDef(role) { return LANE_DEFS[role] || null; }

// ============ 加法迁移：旧 laneStep 缺字段时补默认值（幂等，绝不抛错） ============
// 新建记录带全字段；历史记录按 key 反查 LANE_DEFS 补定义值或默认值，不覆盖既有值。
const NEW_STEP_DEFAULTS = {
  applicantId: '', reviewerId: '', submittedAt: 0, reviewedAt: 0,
  visibleToRoles: null, sharedFields: null, approvalFields: null, approvalAttachments: null
};
function defByKeyMap() {
  const map = {};
  Object.keys(LANE_DEFS).forEach(r => {
    (LANE_DEFS[r].nodes || []).forEach(d => { map[d.key] = d; });
  });
  return map;
}
function fillNewStepFields(step, def) {
  const d = def || {};
  if (!('applicantId' in step)) step.applicantId = NEW_STEP_DEFAULTS.applicantId;
  if (!('reviewerId' in step)) step.reviewerId = NEW_STEP_DEFAULTS.reviewerId;
  if (!('submittedAt' in step)) step.submittedAt = NEW_STEP_DEFAULTS.submittedAt;
  if (!('reviewedAt' in step)) step.reviewedAt = NEW_STEP_DEFAULTS.reviewedAt;
  if (!('visibleToRoles' in step)) step.visibleToRoles = d.visibleToRoles ? d.visibleToRoles.slice() : null;
  if (!('sharedFields' in step)) step.sharedFields = d.sharedFields ? d.sharedFields.slice() : null;
  if (!('approvalFields' in step)) step.approvalFields = d.approvalFields ? d.approvalFields.slice() : null;
  if (!('approvalAttachments' in step)) {
    step.approvalAttachments = d.approvalAttachments ? d.approvalAttachments.slice() : null;
  }
}

// ============ AX 组：港口步/到岸步开放外部确认入口（动态裁剪 + 单节点回写）============
// 开放节点 key → 主干稳定锚点 key。terminal_confirm(toRole=ADMIN) 无对应外部角色且
// canMutate 会让任意 staff 越权，故刻意不在此表、永不开放外部入口。
const FLOW_LANE_ANCHORS = {
  port_gate: 'gate_appointment', port_weight: 'weight_height_check',
  port_truck_window: 'truck_window_check', port_barge: 'barge_transfer',
  port_release: 'release_confirm', dst_delivery: 'delivery',
  dst_duty: 'duty', dst_import_customs: 'import_customs'
};
const FLOW_ANCHOR_KEYS = new Set(Object.keys(FLOW_LANE_ANCHORS).map(k => FLOW_LANE_ANCHORS[k]));
const DEST_ANCHOR_KEYS = new Set(['import_customs', 'duty', 'delivery']);
// 主干 base 10 步 key：单节点回写绝不误改这些步（防御性白名单之外一律排除）。
const BASE_STEP_KEYS = new Set(['intake', 'quote', 'shipping_order', 'review', 'booking',
  'dispatch', 'pickup_load', 'customs', 'arrive', 'load_bl']);

// 项目实际启用的港口步 key 集合。优先读已固化的 shipment.portFlowProfile.steps
// （与主干 data.steps 的 source:'port' 步一致），无 profile 时按 project.portCode 调
// port-flow 的 resolvePortFlow 取 stepOps.enabled。无 portCode 返回空集（非港口项目不凭空出现闸口预约）。
function enabledPortStepKeys(projectId) {
  const proj = data.projects && data.projects[projectId];
  const ship = data.shipments && data.shipments[projectId];
  const profile = ship && ship.portFlowProfile;
  const set = new Set();
  if (profile && Array.isArray(profile.steps)) {
    profile.steps.forEach(s => { if (s && s.source === 'port' && s.key) set.add(s.key); });
    return set;
  }
  const code = proj && proj.portCode;
  if (!code) return set;
  try {
    const rule = portFlow.resolvePortFlow(code);
    Object.keys(rule.stepOps || {}).forEach(k => {
      if (rule.stepOps[k] && rule.stepOps[k].enabled === true) set.add(k);
    });
  } catch (e) { /* 规则异常 → 不补种港口步，宁缺勿滥 */ }
  return set;
}

// 项目按贸易条款实际启用的到岸步 key 集合。以 incoterm.resolveWorkflow 为权威：
// DDP → import_customs/duty/delivery；DAP → delivery；FOB/CIF/CFR/EXW → 空。
function enabledDestStepKeys(tradeTerm) {
  const set = new Set();
  try {
    const wf = incoterm.resolveWorkflow(String(tradeTerm || '').toUpperCase(), {});
    (wf.steps || []).forEach(s => { if (s && s.source === 'extra' && s.key) set.add(s.key); });
  } catch (e) { /* 非法/空条款 → 空集，不补种到岸步 */ }
  return set;
}

// 开放节点是否应在该项目补种：非开放节点（原 f_/o_/c_/k_）恒 true，不受动态裁剪影响。
function flowNodeEnabled(def, portKeys, destKeys) {
  const anchor = FLOW_LANE_ANCHORS[def.key];
  if (!anchor) return true;
  if (DEST_ANCHOR_KEYS.has(anchor)) return destKeys.has(anchor);
  return portKeys.has(anchor);
}

// ============ 步骤种子（转单/建单时调用）============
// 为项目补齐各泳道的步骤（幂等：已存在同 key 泳道步骤则跳过）。
// ★ 泳道步骤写入独立集合 data.laneSteps，不污染主轴 data.steps 的步骤集契约。
function seedLaneSteps(projectId, now, tradeTerm) {
  if (!data.laneSteps) data.laneSteps = {};
  const existing = Object.values(data.laneSteps).filter(s => s.projectId === projectId && !s.deleted);
  const defByKey = defByKeyMap();
  // 旧数据幂等回填：只补缺失字段，不覆盖既有值（缺字段时不得抛错）
  existing.forEach(s => fillNewStepFields(s, defByKey[s.key]));
  const haveKey = new Set(existing.map(s => s.key));
  const proj = data.projects && data.projects[projectId];
  // 动态裁剪判据：港口步按本项目 portCode/profile，到岸步按条款；两者只影响新增的开放节点。
  const portKeys = enabledPortStepKeys(projectId);
  const destKeys = enabledDestStepKeys((proj && proj.tradeTerm) || tradeTerm);
  const mk = (def) => {
    if (haveKey.has(def.key)) return null;
    if (!flowNodeEnabled(def, portKeys, destKeys)) return null;
    const id = newId('lst');
    const step = {
      id, projectId,
      lane: def.ownerType === 'CARRIER_BOX' ? 'CARRIER_BOX' : laneOfOwner(def.ownerType),
      key: def.key, title: def.title, status: LANE_STATUS.TODO, note: '', generatedDoc: '',
      ownerType: def.ownerType || null, ownerRef: null,
      requiredFields: def.requiredFields ? def.requiredFields.slice() : null,
      requiredAttachments: def.requiredAttachments ? def.requiredAttachments.slice() : null,
      completionCondition: null, visibleTo: null, approvalFor: def.approvalFor || null,
      applicantId: '', reviewerId: '', submittedAt: 0, reviewedAt: 0,
      visibleToRoles: def.visibleToRoles ? def.visibleToRoles.slice() : null,
      sharedFields: def.sharedFields ? def.sharedFields.slice() : null,
      approvalFields: def.approvalFields ? def.approvalFields.slice() : null,
      approvalAttachments: def.approvalAttachments ? def.approvalAttachments.slice() : null,
      fieldsJson: '{}', attachmentsJson: '[]', updatedAt: now, deleted: false
    };
    data.laneSteps[id] = step;
    existing.push(step); haveKey.add(def.key);
    return step;
  };
  // 客户泳道始终需要
  (LANE_DEFS.CUSTOMER.nodes || []).forEach(mk);
  // 车队泳道始终需要（拼箱/整箱都涉及拖车装箱）
  (LANE_DEFS.FLEET.nodes || []).forEach(mk);
  // 报关行泳道按需补种：仅当本项目已存在 CUSTOMS 参与方（/participant 开户后显式调用 seedLaneSteps 时，
  // 参与方已落地）才生成 k_recv/k_declare/k_release 三节点。避免每个项目都凭空多出空报关泳道、破坏既有泳道计数契约。
  const hasCustoms = !!(proj && Array.isArray(proj.participants) && proj.participants.some(x => !x.removed && x.role === 'CUSTOMS'));
  if (hasCustoms) (LANE_DEFS.CUSTOMS.nodes || []).forEach(mk);
  // 海外泳道条款判定改读 LANE_DEFS.OVERSEAS.skipUnlessTerm（替换旧硬编码 term==='DAP'||'DDP'）
  const term = String(tradeTerm || '').toUpperCase();
  const skipUnless = (LANE_DEFS.OVERSEAS && LANE_DEFS.OVERSEAS.skipUnlessTerm) || [];
  if (skipUnless.indexOf(term) >= 0) (LANE_DEFS.OVERSEAS.nodes || []).forEach(mk);
  return true;
}

function laneOfOwner(ownerType) {
  if (ownerType === 'FLEET' || ownerType === 'CARRIER_BOX') return 'FLEET';
  if (ownerType === 'OVERSEAS') return 'OVERSEAS';
  if (ownerType === 'CUSTOMER') return 'CUSTOMER';
  if (ownerType === 'CUSTOMS') return 'CUSTOMS';
  return null;
}

// ============ 条款适配（优化规格 §2.1）============
// DAP/DDP 补种 o_* 四节点；其它条款软删本项目所有 o_* 泳道步骤。幂等。
function adjustLaneStepsForTerm(projectId, tradeTerm, now) {
  const ts = now || Date.now();
  const term = String(tradeTerm || '').toUpperCase();
  const skipUnless = (LANE_DEFS.OVERSEAS && LANE_DEFS.OVERSEAS.skipUnlessTerm) || [];
  const isOverseas = s => s.projectId === projectId && !s.deleted &&
    typeof s.key === 'string' && s.key.indexOf('o_') === 0;
  if (skipUnless.indexOf(term) >= 0) {
    const before = Object.values(data.laneSteps || {}).filter(isOverseas).length;
    seedLaneSteps(projectId, ts, term);
    const after = Object.values(data.laneSteps || {}).filter(isOverseas).length;
    return { added: Math.max(0, after - before), removed: 0, attachmentsCleared: 0, clearedPaths: [] };
  }
  let removed = 0, attachmentsCleared = 0;
  const clearedPaths = [];
  const attStore = data.attachments || {};
  Object.values(data.laneSteps || {}).forEach(s => {
    if (!isOverseas(s)) return;
    // 软删节点级联清附件（P2-B）：把 step.attachmentsJson 引用的 data.attachments 记录一并标删，
    // 并清空引用，避免 step 软删后附件既不显示也不可下载却仍占额度/残留。
    // 只做数据层软删（本文件零副作用纯函数），磁盘字节的删除交给调用方：
    // 这里只把待删相对路径收集进返回值 clearedPaths，由 routes-inquiry.js 调 storage.remove。
    (parseJson(s.attachmentsJson, []) || []).forEach(a => {
      const id = a && a.attachmentId;
      const rec = id && attStore[id];
      if (rec && !rec.deleted) {
        rec.deleted = true; rec.updatedAt = ts; attachmentsCleared++;
        if (rec.path) clearedPaths.push(rec.path);   // 有磁盘文件则交给调用方清盘
      }
    });
    s.attachmentsJson = '[]';
    s.deleted = true; s.updatedAt = ts; removed++;
  });
  return { added: 0, removed, attachmentsCleared, clearedPaths };
}

// ============ 自动注册：录入联系人即开户并绑 participant ============
// 返回 {user, participant, created} 。若不存在同手机号用户则新建。
function ensureParticipant(projectId, role, name, phone, company) {
  const p = data.projects[projectId];
  if (!p) return { error: 'project_not_found' };
  const ph = String(phone || '').trim();
  const nm = String(name || '').trim();
  if (!ph || !/^1[3-9]\d{9}$/.test(ph)) return { error: 'invalid_phone' };
  if (!isExternalRole(role)) return { error: 'invalid_role' };
  if (!Array.isArray(p.participants)) p.participants = [];
  // 数据层兜底（优化规格 §2.2）：同一 project 同一 phone 不得同时挂「执行方 FLEET」
  // 与「审批方 CARRIER_BOX」，从源头杜绝双角色脏数据。
  // 注意：这**不是**自批禁止的主修法——纯单角色 FLEET 也能自批，主修法在
  // routes-multirole.js 的 confirm 职责分离（B 组，规格 §3.2）。
  const conflictPair = (a, b) =>
    (a === 'FLEET' && b === 'CARRIER_BOX') || (a === 'CARRIER_BOX' && b === 'FLEET');
  const hasConflict = p.participants.some(x =>
    !x.removed && x.phone === ph && x.role !== role && conflictPair(x.role, role));
  if (hasConflict) return { error: 'role_conflict' };
  // 先查是否已是本项目 participant
  let part = p.participants.find(x => x.role === role && x.phone === ph && !x.removed);
  let user = auth.findUserByPhone(ph);
  let created = false;
  if (!user) {
    // 外部角色各自独立公司，保证数据隔离（不混入货代公司）
    const cid = newId('cmp');
    data.companies[cid] = { id: cid, name: (nm || roleLabel(role)) + '(' + ph + ')', mainUserId: '', createdAt: Date.now() };
    user = auth.createUser({
      phone: ph, name: nm || roleLabel(role), role,
      password: newId('pw'), isMain: true, companyId: cid, smsOnly: true
    });
    created = true;
    // 主账户回填（createUser 不会自动建公司主账户关联）
    data.companies[cid].mainUserId = user.id;
  } else {
    // 已存在用户但角色不对（如之前是 FORWARDER）：不强行改角色，仍以 participant 角色参与本项目
  }
  if (!part) {
    part = { role, phone: ph, userId: user.id, name: nm || user.name, company: company || '', status: 'ACTIVE', addedAt: Date.now(), removed: false };
    p.participants.push(part);
  } else {
    if (nm && !part.name) part.name = nm;
    if (company && !part.company) part.company = company;
    part.userId = user.id;
  }
  // 注：开户短信通知由具体业务入口（转单/派车）显式调用，避免此处耦合短信通道签名
  return { user, participant: part, created };
}

function roleLabel(role) {
  return ({ CUSTOMER: '客户', FLEET: '车队', OVERSEAS: '海外货代', CARRIER_BOX: '箱管部门', CUSTOMS: '报关行' })[role] || role;
}

// 取某用户在本项目的参与角色（用于登录后确定视图）
function rolesOfUser(projectId, userId) {
  const p = data.projects[projectId];
  if (!p || !Array.isArray(p.participants)) return [];
  return p.participants.filter(x => !x.removed && x.userId === userId).map(x => x.role);
}
// 规格 §2.1 提及的名字：保持既有 rolesOfUser 语义（返回数组），仅作别名导出，
// 便于 routes-* 按全量角色集合判可见性，不改既有调用。
const resolveRolesOfUser = rolesOfUser;

// ============ 必填/必传校验（优化规格 §2.1，纯函数）============
// 兼容历史 base64 附件：认 a.attachmentId || a.data。审批节点传给审批方时不调用（见规格 §3.3）。
function validateStepCompletion(step) {
  const s = step || {};
  const fields = parseJson(s.fieldsJson, {}) || {};
  const attachments = parseJson(s.attachmentsJson, []) || [];
  const missingFields = (s.requiredFields || []).filter(f => !String(fields[f] || '').trim());
  const missingAttachments = (s.requiredAttachments || []).filter(label =>
    !attachments.some(a => a && a.label === label && (a.attachmentId || a.data)));
  return {
    ok: missingFields.length === 0 && missingAttachments.length === 0,
    missingFields,
    missingAttachments
  };
}

// ============ 角色视图（核心）============
// 返回该角色看到的有序节点列表 + 红点汇总 + 跨角色 shared 投影。
// opts: { includeSpine:bool, roleSet:string[] }（roleSet 缺省 [role]，用于跨角色可见性判断）。
function getRoleView(projectId, role, opts) {
  opts = opts || {};
  const p = data.projects[projectId];
  if (!p) return { error: 'project_not_found' };
  const roleSet = Array.isArray(opts.roleSet) && opts.roleSet.length ? opts.roleSet.slice() : [role];
  const spineSteps = Object.values(data.steps).filter(s => s.projectId === projectId && !s.deleted);
  const laneSteps = Object.values(data.laneSteps || {}).filter(s => s.projectId === projectId && !s.deleted);
  const nodes = [];

  // 1) 主干只读镜像：对全部外部角色开放（客户/车队/海外/箱管/报关行），
  //    "我方走到哪，协作方跟到哪"。interactive 恒 false，避免外部角色点了 403。
  //    R7 去重只对 CUSTOMER 生效：stepIndex 1/9 已由 c_quote/c_bl 泳道节点单一承载，
  //    镜像里再出现会重复；其余 4 个外部角色不排除，主干步完整跟随、按 stepIndex 升序稳定呈现。
  if (isExternalRole(role) && opts.includeSpine !== false) {
    const dedupe = role === 'CUSTOMER' ? SPINE_CUSTOMER_STEPS : [];
    const spine = sortSpineSteps(
      spineSteps.filter(s => s.lane == null && dedupe.indexOf(Number(s.stepIndex)) < 0)
    );
    spine.forEach(s => {
      nodes.push(buildNode(s, role, {
        kind: 'progress', interactive: false, mirror: true, projectId, roleSet
      }));
    });
  }

  // 2) 本泳道节点（来自独立 laneSteps 集合）
  const def = LANE_DEFS[role];
  if (def && def.nodes && def.nodes.length) {
    def.nodes.forEach(d => {
      const s = laneSteps.find(x => x.key === d.key);
      if (!s) return; // 该泳道步骤尚未种子（如海外段未到条款）
      nodes.push(buildNode(s, role, { kind: 'action', interactive: true, projectId, roleSet }));
    });
  }
  // 3) 审批节点：CARRIER_BOX 或 roleSet 含之（修多角色吞权）。
  //    若本泳道已注入同 key 的 action 节点则替换，避免 f_apply 重复出现。
  const asBox = role === 'CARRIER_BOX' || roleSet.indexOf('CARRIER_BOX') >= 0;
  if (asBox) {
    const s = laneSteps.find(x => x.key === 'f_apply');
    if (s) {
      const approvalNode = buildNode(s, role, {
        kind: 'approval', interactive: true, asApprover: true, projectId, roleSet
      });
      const idx = nodes.findIndex(n => n.key === 'f_apply');
      if (idx >= 0) nodes[idx] = approvalNode;
      else nodes.push(approvalNode);
    }
  }

  // 4) shared：跨角色资料投影。仅 visibleToRoles 命中的节点，字段按 sharedFields 白名单，
  //    附件只给元数据（绝不返回图片内容/data/base64，也不返回白名单外字段）。
  const shared = [];
  laneSteps.forEach(s => {
    const vis = s.visibleToRoles || [];
    if (!vis.some(r => roleSet.indexOf(r) >= 0)) return;
    const fields = parseJson(s.fieldsJson, {}) || {};
    const white = s.sharedFields || [];
    const proj = {};
    white.forEach(k => { if (fields[k] != null) proj[k] = fields[k]; });
    const atts = (parseJson(s.attachmentsJson, []) || []).map(a => ({
      label: a.label || '', name: a.name || '', at: a.at || 0, attachmentId: a.attachmentId || ''
    }));
    shared.push({ key: s.key, title: s.title, from: s.ownerType || null, fields: proj, attachments: atts });
  });

  const redDotCount = nodes.filter(n => n.redDot).length;
  return {
    project: { id: p.id, name: p.name, customerName: p.customerName, tradeTerm: p.tradeTerm || '', stage: p.stage },
    lane: role,
    laneTitle: def ? def.title : roleLabel(role),
    // P0-02：主干镜像已扩展到全部外部角色，本字段须与实际返回的 progress 节点一致，
    // 不能用 LANE_DEFS.spineMirror（那是 CUSTOMER 单角色时代的旧配置，现已不参与投影判定）。
    spineMirror: isExternalRole(role) && opts.includeSpine !== false,
    nodes,
    shared,
    redDotCount
  };
}

function buildNode(step, viewerRole, meta) {
  meta = meta || {};
  const projectId = meta.projectId || '';
  const roleSet = Array.isArray(meta.roleSet) && meta.roleSet.length ? meta.roleSet : [viewerRole];
  const isOwner = step.ownerType === viewerRole;
  const isApprover = !!(meta.asApprover && step.approvalFor === viewerRole) ||
    (!!step.approvalFor && roleSet.indexOf(step.approvalFor) >= 0);
  const isInternal = viewerRole === 'FORWARDER' || viewerRole === 'ADMIN';
  // 信息隔离：内部备注仅货代/节点归属方/审批方可见
  const canSeeNote = isInternal || isOwner || isApprover;
  const fields = parseJson(step.fieldsJson, {}) || {};
  const attachments = parseJson(step.attachmentsJson, []) || [];
  // 主干镜像节点恒为只读（规格 §2.2）
  const interactive = meta.kind === 'progress' ? false : !!(meta.interactive || isOwner || isApprover);

  // 红点：DONE/APPROVED 不亮；SUBMITTED 待审批方亮、REJECTED 待执行方亮；
  //       其余按必填/必传是否齐备（校验认 attachmentId||data，兼容历史 base64）。
  //   Q3/审批前置：审批节点只在「执行方已送审(SUBMITTED)」后才轮到审批方，
  //   TODO/IN_PROGRESS 时审批方视角无待办，不能因执行方必填未齐而误亮红点/给可审批入口。
  const status = String(step.status || LANE_STATUS.TODO);
  let redDot = false;
  if (interactive && !isDoneStatus(status)) {
    if (step.approvalFor) {
      if (status === LANE_STATUS.SUBMITTED) {
        redDot = isApprover || roleSet.indexOf(step.approvalFor) >= 0;
      } else if (status === LANE_STATUS.REJECTED) {
        redDot = isOwner || (!!step.ownerType && roleSet.indexOf(step.ownerType) >= 0);
      } else if (isApprover || roleSet.indexOf(step.approvalFor) >= 0) {
        redDot = false; // 审批方在送审前无待办
      } else {
        redDot = !validateStepCompletion(step).ok; // 执行方仍按必填/必传判据
      }
    } else if (status === LANE_STATUS.SUBMITTED || status === LANE_STATUS.REJECTED) {
      redDot = false;
    } else {
      redDot = !validateStepCompletion(step).ok;
    }
  }

  // 附件只返回引用元数据：带 attachmentId 与可访问 url，绝不返回 data/base64。
  // 历史仅含 data 的旧项给空 attachmentId/url（内容回读由 routes-* 的 GET 端点兼容处理）。
  const canSeeAttachments = isInternal || isOwner || isApprover;
  const attMeta = (a) => {
    const id = a.attachmentId || '';
    return {
      label: a.label || '', name: a.name || '', at: a.at || 0,
      attachmentId: id,
      url: id ? ('/api/multirole/project/' + projectId + '/attachment/' + encodeURIComponent(id)) : '',
      size: a.size || 0, mime: a.mime || ''
    };
  };
  return {
    key: step.key,
    title: step.title,
    status: step.status,
    kind: meta.kind || 'action',
    ownerType: step.ownerType,
    approvalFor: step.approvalFor || null,
    interactive,
    requiredFields: step.requiredFields || [],
    requiredAttachments: step.requiredAttachments || [],
    approvalFields: step.approvalFields || [],
    approvalAttachments: step.approvalAttachments || [],
    hints: LANE_HINTS[step.key] || [],   // 合规随附提示（只读元数据，不参与必填校验）
    fields: (isInternal || isOwner || isApprover) ? fields : maskSensitiveFields(fields),
    attachments: canSeeAttachments ? attachments.map(attMeta) : [],
    note: canSeeNote ? (step.note || '') : '',
    redDot
  };
}

// 外部角色看「他人」步骤字段时，剔除敏感字段（对齐 routes-multirole.js:287 的 DENY 写入黑名单，
// 防客户/车队/海外/箱管互相看到订舱号/船名航次/提单号/承运人/结算状态/签章图等内部字段）；
// 同时剔除联系方式/价格类字段（键含 phone/contact/mobile/tel/price/amount/费用/金额/cost/profit）
// 与任何 _ 前缀内部键。仅对「非本人/非内部/非审批人」视角生效（见 buildNode）。
const MASK_DENY_KEYS = ['soNo', 'vessel', 'voyage', 'carrier', 'cutOff', 'vgmCut', 'etd', 'blNo',
  'releaseType', 'statementNo', 'payStatus', 'archiveNo', 'companyStampPng', 'legalSignPng',
  'clientSignPng', 'clientStampPng', 'margin', 'internalNote', 'supplier', 'cargoValue'];
const MASK_SUBSTR = /(phone|contact|mobile|tel|price|amount|费用|金额|cost|profit|margin|internal|supplier|底价|佣金|供应商|联系人|联系电话)/i;
function maskSensitiveFields(fields) {
  const out = {};
  Object.keys(fields || {}).forEach(k => {
    const lk = String(k);
    if (lk.charAt(0) === '_') return;                       // 内部键
    if (MASK_DENY_KEYS.indexOf(lk) >= 0) return;             // 精确匹配内部订舱/结算/签章字段
    if (MASK_SUBSTR.test(lk)) return;                        // 联系方式/价格类
    out[k] = fields[k];
  });
  return out;
}

function parseJson(s, fallback) {
  try { return JSON.parse(s || ''); } catch (e) { return fallback; }
}

// ============ 货代聚合视图（优化规格 §2.1）============
// 全量不掩码，仅供货代/管理员中枢使用（端点鉴权在 routes-multirole.js 的 /lanes）。
function getAggregateView(projectId) {
  const p = data.projects[projectId];
  if (!p) return { error: 'project_not_found' };
  const project = { id: p.id, name: p.name, customerName: p.customerName, tradeTerm: p.tradeTerm || '', stage: p.stage };

  // spine：主干 10/13 步，按 stepIndex 排序；附件剥掉任何 data/base64
  const spine = Object.values(data.steps)
    .filter(s => s.projectId === projectId && !s.deleted && s.lane == null)
    .sort((a, b) => a.stepIndex - b.stepIndex)
    .map(s => ({
      key: s.key, title: s.title, status: s.status, note: s.note || '',
      updatedAt: s.updatedAt || 0,
      attachments: (parseJson(s.attachmentsJson, []) || []).map(a => ({
        label: a.label || '', name: a.name || '', at: a.at || 0
      }))
    }));

  // lanes：按 step.lane 分组；字段全量不掩码，附件给引用元数据（不含图片内容）
  const laneSteps = Object.values(data.laneSteps || {}).filter(s => s.projectId === projectId && !s.deleted);
  const lanes = { CUSTOMER: [], FLEET: [], OVERSEAS: [], CARRIER_BOX: [] };
  const byLane = {
    CUSTOMER: { total: 0, done: 0 }, FLEET: { total: 0, done: 0 },
    OVERSEAS: { total: 0, done: 0 }, CARRIER_BOX: { total: 0, done: 0 }
  };
  laneSteps.forEach(s => {
    const lane = (s.lane && Object.prototype.hasOwnProperty.call(lanes, s.lane)) ? s.lane : null;
    if (!lane) return;
    const status = String(s.status || LANE_STATUS.TODO);
    const fields = parseJson(s.fieldsJson, {}) || {};
    const atts = parseJson(s.attachmentsJson, []) || [];
    const redDot = !isDoneStatus(status) &&
      (status === LANE_STATUS.SUBMITTED || status === LANE_STATUS.REJECTED || !validateStepCompletion(s).ok);
    lanes[lane].push({
      key: s.key, title: s.title, status,
      ownerType: s.ownerType || null, approvalFor: s.approvalFor || null,
      requiredFields: s.requiredFields || [], requiredAttachments: s.requiredAttachments || [],
      fields,
      attachments: atts.map(a => {
        const id = a.attachmentId || '';
        return {
          attachmentId: id, label: a.label || '', name: a.name || '', at: a.at || 0,
          size: a.size || 0, mime: a.mime || '',
          url: id ? ('/api/multirole/project/' + projectId + '/attachment/' + encodeURIComponent(id)) : ''
        };
      }),
      applicantId: s.applicantId || '', reviewerId: s.reviewerId || '',
      note: s.note || '', redDot, updatedAt: s.updatedAt || 0
    });
    byLane[lane].total++;
    if (isDoneStatus(status)) byLane[lane].done++;
  });

  // participants：含手机号（仅 FORWARDER/ADMIN 端点可见，此处不鉴权）
  const participants = (p.participants || []).filter(x => !x.removed).map(x => ({
    role: x.role, name: x.name || '', phone: x.phone || '',
    userId: x.userId || '', status: x.status || '', addedAt: x.addedAt || 0
  }));

  const all = [].concat(lanes.CUSTOMER, lanes.FLEET, lanes.OVERSEAS, lanes.CARRIER_BOX);
  const doneNodes = all.filter(x => isDoneStatus(x.status)).length;
  const rejectedNodes = all.filter(x => x.status === LANE_STATUS.REJECTED).length;
  const summary = {
    totalNodes: all.length,
    doneNodes,
    pendingNodes: all.length - doneNodes - rejectedNodes,
    rejectedNodes,
    redDotCount: all.filter(x => x.redDot).length,
    byLane
  };
  // R9：把「主干已 DONE / 泳道未完成」的双轨撕裂显式列给货代，便于人工核对，
  // 而不是让两套数据各自显示一个互相矛盾的「完成」。只读投影，不改任何状态。
  const dualTrack = getCrossTrackProgress(projectId);
  return { project, spine, lanes, participants, summary,
    laneProgress: dualTrack.laneProgress, divergences: dualTrack.divergences };
}

// ============ 完成回写：泳道全部完成 → 主干对应步自动 DONE ============
// 优化规格 §2.2：mapsToStepIndex 支持数字或数组；完成判据 DONE||APPROVED；
// REJECTED/SUBMITTED 不算完成（不误置主干）。只改 data.steps 的 status，不动步骤集契约。
// AX 组扩展（第三参 confirmedNodeKey，可选）：单个开放节点完成即按 node 级 mapsToStepIndex
// 回写它对应的主干步。两参调用（历史全部调用点/回归）行为逐字不变；只有第三参命中
// FLOW_LANE_ANCHORS 才走节点级分支，且锚点经稳定 key + 非 base 双校验，绝不误改 base 10 步。
function syncLaneToSpine(projectId, laneRole, confirmedNodeKey) {
  const p = data.projects[projectId];
  if (!p) return false;
  const laneSteps = Object.values(data.laneSteps || {}).filter(s => s.projectId === projectId && !s.deleted);
  const spineSteps = Object.values(data.steps).filter(s => s.projectId === projectId && !s.deleted);
  let changed = false;

  // —— 泳道级：全节点完成才回写 def.mapsToStepIndex（历史行为，含数字/key 双锚点）——
  const def = LANE_DEFS[laneRole];
  if (def && def.mapsToStepIndex != null) {
    // AX：开放入口节点（port_*/dst_*）走 node 级独立回写，不参与 lane 级"全节点完成"聚合判据，
    // 否则新增节点会卡住既有泳道回写（如 OVERSEAS o_* 四节点全完成仍应回写三键）。
    // 过滤后判据节点集与改动前逐字一致，既有回归语义不变。
    const laneNodes = (def.nodes || []).map(d => laneSteps.find(x => x.key === d.key)).filter(Boolean)
      .filter(s => !Object.prototype.hasOwnProperty.call(FLOW_LANE_ANCHORS, s.key));
    if (laneNodes.length && laneNodes.every(s => isDoneStatus(s.status))) {
      const anchors = Array.isArray(def.mapsToStepIndex) ? def.mapsToStepIndex : [def.mapsToStepIndex];
      anchors.forEach(anchor => {
        // 兼容历史数字锚点与稳定 key 锚点：跨贸易条款 stepIndex 会被重排，key 才是稳定身份。
        const spine = spineSteps.find(s => s.lane == null &&
          (typeof anchor === 'number' ? Number(s.stepIndex) === anchor : s.key === anchor));
        if (spine && spine.status !== LANE_STATUS.DONE) {
          spine.status = LANE_STATUS.DONE;
          spine.updatedAt = Date.now();
          spine.note = (spine.note ? spine.note + ' | ' : '') + roleLabel(laneRole) + '泳道已完成（自动同步）';
          changed = true;
        }
      });
    }
  }

  // —— 节点级（AX）：单节点完成即回写该节点 mapsToStepIndex 对应的主干步 ——
  if (confirmedNodeKey && Object.prototype.hasOwnProperty.call(FLOW_LANE_ANCHORS, confirmedNodeKey)) {
    const node = laneSteps.find(s => s.key === confirmedNodeKey);
    const anchor = FLOW_LANE_ANCHORS[confirmedNodeKey];
    // 稳定 key 必须命中港口/到岸锚点白名单，且排除 base 10 步（防止误改主干基准步）。
    if (node && isDoneStatus(node.status) && FLOW_ANCHOR_KEYS.has(anchor) && !BASE_STEP_KEYS.has(anchor)) {
      const spine = spineSteps.find(s => s.lane == null && s.key === anchor);
      if (spine && spine.status !== LANE_STATUS.DONE) {
        spine.status = LANE_STATUS.DONE;
        spine.updatedAt = Date.now();
        spine.note = (spine.note ? spine.note + ' | ' : '') +
          roleLabel(laneRole) + '确认「' + (node.title || confirmedNodeKey) + '」（单节点自动同步）';
        changed = true;
      }
    }
  }
  return changed;
}

// ============ 跨轨道进度对齐（R9 · 读时桥接，零写入）============
// 门户写 data.steps、登录协同写 data.laneSteps，两套数据描述同一票业务的不同切面。
// 这里刻意「不做状态自动合并」：主干 5(派单)/6(提箱装箱)/8(运抵) 同指 FLEET 一条泳道、
// 7(报关) 没有对应泳道，合并必然错配；且门户是免登零角色，若让它直接置泳道 DONE，
// 会绕过协同侧 validateStepCompletion 的必填/必传硬校验，制造「零留底的假完成」。
// 正确收敛是「读时对齐 + 双向可见」：
//   · laneProgress —— 各泳道节点的只读状态投影（仅 lane/key/title/status，
//     不含 fields/attachments/note/participants/联系方式），让免登访客门户也能看到
//     「协作方进行到哪」；这比现有 CUSTOMER.shared 白名单投影更窄，不构成新的泄露面。
//   · divergences  —— 主干步与映射泳道完成度不一致的清单，让双轨撕裂在货代聚合视图里
//     显式化、可追踪，而不是两套数据各自显示一个互相矛盾的「完成」。
const LANE_SPINE_MAP = {
  FLEET: ['pickup_load'], OVERSEAS: ['import_customs', 'duty', 'delivery'], CUSTOMS: ['customs']
}; // LANE_DEFS.*.mapsToStepIndex 只读镜像（稳定 key，与条款裁剪后的 stepIndex 无关）；
   // AQ-2 起 CUSTOMS 也有映射，镜像必须同步，否则「双轨撕裂」清单会漏掉报关步。
function getCrossTrackProgress(projectId) {
  const laneSteps = Object.values(data.laneSteps || {})
    .filter(s => s.projectId === projectId && !s.deleted);
  const spineSteps = Object.values(data.steps || {})
    .filter(s => s.projectId === projectId && !s.deleted && s.lane == null);
  const laneProgress = laneSteps.map(s => ({
    lane: s.lane || null, key: s.key, title: s.title, status: String(s.status || LANE_STATUS.TODO)
  }));
  const divergences = [];
  Object.keys(LANE_SPINE_MAP).forEach(lane => {
    const nodes = laneSteps.filter(s => s.lane === lane);
    if (!nodes.length) return;   // 该条款下无此泳道（FOB 无 OVERSEAS），不算撕裂
    const laneDone = nodes.filter(s => isDoneStatus(String(s.status || LANE_STATUS.TODO))).length;
    const laneAllDone = laneDone === nodes.length;
    (LANE_SPINE_MAP[lane] || []).forEach(anchor => {
      // 数字锚点兼容历史数据；稳定 key 锚点保证 EXW/FOB/DAP/DDP 裁剪后不串位。
      const sp = spineSteps.find(s =>
        typeof anchor === 'number' ? Number(s.stepIndex) === anchor : s.key === anchor);
      if (!sp) return;
      const spineDone = String(sp.status) === LANE_STATUS.DONE;
      if (spineDone !== laneAllDone) {
        divergences.push({
          // stepIndex 保留实际命中的主干索引（既有消费者按数字判读），anchor 为稳定 key。
          stepIndex: sp.stepIndex, anchor,
          spineStatus: String(sp.status || LANE_STATUS.TODO), lane,
          laneDone, laneTotal: nodes.length, laneAllDone,
          hint: spineDone ? '主干已标记完成，但对应泳道仍有未完成节点（可能来自门户确认，未走泳道必填校验）'
            : '泳道已全部完成，主干对应步尚未标记'
        });
      }
    });
  });
  return { laneProgress, divergences };
}

// ============ 节点合规提示（纯元数据，不参与必填校验）============
// 用户红线「上传信息是否足够」与「小白易用、别堆必填」需要兼顾：
// 申报要素 / 电放 / SOLAS VGM 这些合规要素不新增为必填（避免砸在途单、避免表单膨胀），
// 而是随节点下发为「建议随附」提示，由前端在节点卡片里以浅色小字呈现。
// 按 step.key 查表，不落库、无需迁移，历史节点自动生效。
const LANE_HINTS = {
  c_customs_docs: [
    '报关单证建议含：商品编号(HS)、规格型号、数量/单价/总价、原产国、最终目的国、境内货源地',
    '涉及许可证 / 商检 / 危包的货物，请一并上传监管证件'
  ],
  c_bl: [
    '电放请同时确认放货方式、正本份数与唛头',
    '电放保函需加盖委托方公章'
  ],
  f_load: [
    'SOLAS VGM 请注明称重方法(SM1/SM2)、VGM 申报截止时间与签字人，并保留申报回执',
    '截VGM时间通常早于截关时间，请分别确认（门户 step6 的 vgmCut 即此项）'
  ]
};

module.exports = {
  // 既有 11 个导出，一个不丢
  ROLES, isExternalRole, LANE_DEFS, SPINE_CUSTOMER_STEPS,
  roleDef, seedLaneSteps, ensureParticipant, rolesOfUser,
  getRoleView, syncLaneToSpine, roleLabel,
  // 优化规格 §2.1 新增导出
  LANE_STATUS, LANE_STATUS_DONE, validateStepCompletion, getAggregateView, adjustLaneStepsForTerm,
  resolveRolesOfUser,
  // R9 / 合规提示新增导出
  getCrossTrackProgress, LANE_HINTS,
  // 单据角色化：字段投影脱敏（§4.6）
  maskSensitiveFields,
  // 门户主干步骤排序：与货代端 pfSortSteps 完全同口径（flowOrder 优先，老数据退 stepIndex）
  sortSpineSteps
};
