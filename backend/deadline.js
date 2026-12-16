'use strict';
// 港口硬时间轴 · DeadlineGuard（纯算法层，零 store 依赖，便于单测与复用）
//
// 为什么做这个模块：
//   调研报告《货代行业真实痛点与竞品做法》指出，货主痛点排序第一的是「甩柜 / 错过截关」，
//   且得出结论：**货主痛点前三（甩柜、报价、单证错）本质都是「时间窗 + 留痕」问题，
//   系统最该做的不是"告诉客户信息"，而是"在窗口关闭前把人拦下来，事后拿出证据"。**
//   港口的时间轴是硬的：截单 SI / 截关 CY / 开船 ETD 三条红线全写在 SO 上，
//   迟到 = 甩柜 / 改配 / 罚款，且补救窗口只有 3 天。
//   目前业界的落地形态是「便利贴 + 手机闹钟」（手册里的"三色时间法"）——这正该被软件吃掉。
//
// 港口与外高桥的顺序相反（硬知识，来自《港口创业实操全手册》）：
//   港口：先报关（一放）→ 进港落箱 → 二放 → 装船
//   外高桥：先进港 → 再报关
//   本模块按港口顺序校验，顺序错了要给明确告警（这是最常见的操作性事故之一）。
//
// 设计原则：
//   · 只做「提醒与判定」，不替业务做决定；
//   · 缺数据就说"缺数据"，不猜时间、不假装有计划；
//   · 每个告警都带「现在该做什么 + 找谁」，否则告警等于噪音。

const HOUR = 3600000;

// 节点定义：order 为港口标准顺序；anchor 表示它必须在哪个红线之前完成
const NODES = [
  { key: 'vgm',      name: 'VGM 申报（称重）',  field: 'vgmSubmittedAt',  role: '货主/工厂', windowHours: 24,
    why: 'VGM 申报错误罚款 5000–50000 元；未申报无法装船。' },
  { key: 'customs1', name: '报关 · 一放',       field: 'customsReleaseAt',  role: '报关行',   windowHours: 24,
    why: '港口必须先报关一放，才能进港落箱——这个顺序与外高桥相反，搞反就是白跑一趟。' },
  { key: 'gateIn',   name: '进港落箱',          field: 'gateInAt',          role: '车队',     windowHours: 24,
    why: '必须在截关 CY 前进港；错过即甩柜。' },
  { key: 'customs2', name: '报关 · 二放',       field: 'customsRelease2At', role: '报关行',   windowHours: 12,
    why: '二放后才能装船；卡在二放等于卡在最后一步。' },
  { key: 'si',       name: '截单 SI（提单资料）', field: 'cutOffSi',        role: '货代',     windowHours: 24, isDeadline: true,
    why: '超过截单时间提交，产生改单费；严重则改配。' },
  { key: 'cy',       name: '截关 CY（进港截止）', field: 'cutOffCy',        role: '货代',     windowHours: 12, isDeadline: true,
    why: '错过截关 = 甩柜。补救窗口仅 3 天，超期要等 1–2 周后的舱位并产生改配费。' },
  { key: 'etd',      name: '开船 ETD',          field: 'etd',              role: '船司',     windowHours: 0,  isDeadline: true,
    why: '开船即定局。' }
];

// 40'HQ 港口超重阈值（手册数据）
// ⚠ 两个阈值基准不同，必须分开算，否则会出现「超重费分支永远走不到」的死代码：
//   · 30480 kg 是【总重】口径（货重 + 箱皮）→ 超过要交超重费；
//   · 28000 kg（28 吨）是【货重】口径 → 超过可能直接拒装。
//   40HQ 箱皮约 3900 kg，二者换算后顺序为：
//     货重 > 26580 kg（总重 > 30480）→ 超重费；货重 > 28000 kg → 可能拒装。
const OVERWEIGHT = {
  containerType: '40HQ',
  tareKg: 3900,             // 40HQ 箱皮约重
  feeTotalKg: 30480,        // 总重超此值 → 超重费（约 832 元/柜）
  feeCny: 832,
  rejectCargoKg: 28000      // 货重超 28 吨 → 可能直接拒装
};

function num(v) { const n = Number(v); return isFinite(n) ? n : null; }
function toMs(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return v;
  const s = String(v).trim();
  // 兼容 'YYYY-MM-DD'、'YYYY-MM-DD HH:mm'、ISO 串
  let t = Date.parse(s);
  if (!isFinite(t)) {
    const m = s.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{1,2}):(\d{2})/);
    if (m) t = new Date(m[1] + 'T' + m[2].padStart(2, '0') + ':' + m[3] + ':00').getTime();
  }
  return isFinite(t) ? t : null;
}
function hoursBetween(a, b) { return Math.round((b - a) / HOUR * 10) / 10; }

/**
 * 计算某票货的硬时间轴风险。
 * @param {object} input 运单字段（shipment）+ 可选 now
 *   vesselName/vesselVoyage/blNo/soNo
 *   cutOffSi / cutOffCy / etd / cyOpen
 *   vgmSubmittedAt / customsReleaseAt / gateInAt / customsRelease2At
 *   grossWeight / containerType / containerMode
 * @returns {object} 风险等级、逐节点状态、最紧红线、行动建议
 */
function guard(input) {
  const s = Object.assign({}, input || {});
  // 改进6：订舱步骤落库的字段命名与运单口径不同，这里统一归一，
  // 保证「截关/截VGM/开船」字段能被硬时间轴守卫正确读取：
  //   截关 cutOff → 截关红线 cutOffCy；  截VGM vgmCut → VGM 申报日 vgmSubmittedAt
  if (s.cutOffCy == null && s.cutOff != null) s.cutOffCy = s.cutOff;
  // 截VGM(vgmCut) 是「截止时间」，不能当成「已申报时间(vgmSubmittedAt)」——否则截止日一过就被误判"已完成"
  // 船名/航次：订舱步骤写的是 vessel/voyage，硬时间轴守卫与外部查询读的是 vesselName/vesselVoyage，统一别名
  if (s.vesselName == null && s.vessel != null) s.vesselName = s.vessel;
  if (s.vesselVoyage == null && s.voyage != null) s.vesselVoyage = s.voyage;
  const now = num(s.now) || Date.now();

  const nodes = NODES.map(n => {
    const planned = toMs(s[n.field]);
    const doneAt = n.isDeadline ? null : toMs(s[n.field]); // 非红线节点：填了即视为已完成
    const isDone = !n.isDeadline && planned !== null && planned <= now;
    let status, hoursLeft = null;
    if (planned === null) {
      status = 'NO_DATA';
    } else if (n.isDeadline) {
      hoursLeft = hoursBetween(now, planned);
      status = hoursLeft < 0 ? 'MISSED' : hoursLeft <= n.windowHours ? 'AT_RISK' : 'PENDING';
    } else {
      status = isDone ? 'DONE' : (planned < now ? 'OVERDUE' : hoursBetween(now, planned) <= n.windowHours ? 'DUE_SOON' : 'PENDING');
      hoursLeft = hoursBetween(now, planned);
    }
    return {
      key: n.key, name: n.name, field: n.field, role: n.role,
      isDeadline: !!n.isDeadline, plannedAt: planned, status, hoursLeft,
      why: n.why
    };
  });

  // 最紧的一条红线：未错过且时间最近的那个
  const deadlines = nodes.filter(n => n.isDeadline && n.status !== 'NO_DATA' && n.status !== 'MISSED');
  deadlines.sort((a, b) => a.hoursLeft - b.hoursLeft);
  const next = deadlines[0] || null;

  // 顺序校验：港口必须先一放 → 进港 → 二放。任何一步颠倒都是操作性事故。
  const seqIssues = [];
  const g1 = toMs(s.customsReleaseAt), gi = toMs(s.gateInAt), g2 = toMs(s.customsRelease2At);
  if (g1 && gi && gi < g1) seqIssues.push('进港落箱早于报关一放——港口必须「先一放、后进港」，顺序反了请立即核对（外高桥才是先进港后报关）。');
  if (gi && g2 && g2 < gi) seqIssues.push('二放早于进港落箱——顺序异常。');
  if (g1 && g2 && g2 < g1) seqIssues.push('二放早于一放——顺序异常。');

  // 超重检查（港口对超重零容忍）
  const weightIssues = [];
  const w = num(s.grossWeight);
  const ct = String(s.containerType || '').toUpperCase();
  if (w !== null && ct === OVERWEIGHT.containerType) {
    const total = w + OVERWEIGHT.tareKg; // 总重 = 货重 + 箱皮
    // 先判拒装（更严重），再判超重费；两者基准不同，见 OVERWEIGHT 注释
    if (w > OVERWEIGHT.rejectCargoKg) {
      weightIssues.push(`货重 ${w} kg 超过 ${OVERWEIGHT.rejectCargoKg} kg（28 吨），港口可能直接拒装，需立即改配或分装。`);
    } else if (total > OVERWEIGHT.feeTotalKg) {
      weightIssues.push(`总重 ${total} kg（货重 ${w} + 箱皮约 ${OVERWEIGHT.tareKg}）超过 ${OVERWEIGHT.feeTotalKg} kg，将产生超重费约 ${OVERWEIGHT.feeCny} 元/柜。`);
    }
  }

  // 主键缺失：没有船名航次/提单号，就无法做任何外部状态查询
  const missingKeys = [];
  if (!s.vesselName) missingKeys.push('船名');
  if (!s.vesselVoyage) missingKeys.push('航次');
  if (!s.blNo && !s.soNo) missingKeys.push('提单号/SO 号');

  // 综合风险等级
  const missed = nodes.filter(n => n.status === 'MISSED');
  const overdue = nodes.filter(n => n.status === 'OVERDUE');
  const atRisk = nodes.filter(n => n.status === 'AT_RISK' || n.status === 'DUE_SOON');
  let level;
  if (missed.length || overdue.length) level = 'CRITICAL';
  else if (atRisk.length || seqIssues.length || weightIssues.length) level = 'DANGER';
  else if (nodes.some(n => n.status === 'NO_DATA')) level = 'UNKNOWN';
  else level = 'SAFE';

  // 行动清单：每条都带「做什么 + 找谁」，否则告警就是噪音
  const actions = [];
  if (missed.length) {
    actions.push({
      urgency: 'CRITICAL', who: '货代 + 客户',
      what: `已错过「${missed.map(n => n.name).join('、')}」。补救窗口仅 3 天：立即申请改配最近船期，超过则等 1–2 周后的舱位并产生改配费。`
    });
  }
  if (overdue.length) {
    actions.push({ urgency: 'CRITICAL', who: overdue.map(n => n.role).filter((v, i, a) => a.indexOf(v) === i).join(' / '),
      what: `「${overdue.map(n => n.name).join('、')}」已过计划时间仍未完成，立即确认实际状态并改期。` });
  }
  if (next && next.hoursLeft <= (next.key === 'cy' ? 12 : 24)) {
    actions.push({ urgency: 'DANGER', who: next.role,
      what: `距「${next.name}」仅剩 ${next.hoursLeft} 小时${next.key === 'cy' ? '——错过即甩柜' : ''}。${next.why}` });
  }
  seqIssues.forEach(t => actions.push({ urgency: 'DANGER', who: '货代 / 报关行', what: t }));
  weightIssues.forEach(t => actions.push({ urgency: 'DANGER', who: '货主 / 车队', what: t }));
  if (nodes.find(n => n.key === 'vgm' && n.status === 'NO_DATA')) {
    actions.push({ urgency: 'DANGER', who: '货主/工厂', what: 'VGM 尚未申报。VGM 申报错误罚款 5000–50000 元，未申报无法装船。' });
  }
  if (missingKeys.length) {
    actions.push({ urgency: 'INFO', who: '货代',
      what: `缺「${missingKeys.join(' / ')}」。船名航次 + 提单号是所有外部查询（港航纵横 / 船讯网 / DCSA）的主键，缺它们无法做箱态跟踪。` });
  }
  if (!actions.length) actions.push({ urgency: 'INFO', who: '—', what: '时间在控，暂无需要立即处理的红线。' });

  return {
    level, levelName: { CRITICAL: '已出事', DANGER: '危险', UNKNOWN: '数据不足', SAFE: '在控' }[level],
    nextDeadline: next ? { key: next.key, name: next.name, hoursLeft: next.hoursLeft } : null,
    missed: missed.map(n => n.name), overdue: overdue.map(n => n.name),
    nodes, seqIssues, weightIssues, missingKeys, actions,
    computedAt: now,
    // 诚实边界：本模块按手册经验值判定，不是船司实时数据
    disclaimer: '阈值与顺序依据《港口创业实操全手册》经验值，非船司实时数据；最终以 SO 与船司公告为准。'
  };
}

module.exports = { NODES, OVERWEIGHT, guard, toMs };
