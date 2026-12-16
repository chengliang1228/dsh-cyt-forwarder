'use strict';
// digital-staff.js — 数字员工（岗位工作流）引擎，仅运行在主服务进程。
//
// ===== 这个文件解决什么问题 =====
// 用户要的是「点一下启动，岗位数字员工自己干活；只有它解决不了时才来找人」。
// 既有 P0 地基（agent-jobs 状态机 + worker 队列 + 审批闸门）只覆盖「单个任务」，
// 没有「一个岗位 = 一串有序步骤，上一步完成自动走下一步」的编排层。本文件补这一层：
//
//   1) ROLES：岗位定义。每个岗位一条工作流，步骤只有两种：
//        · kind:'task' —— 主进程内联执行的只读盘点/报告任务（纯读 store，绝不写业务数据）；
//        · kind:'job'  —— 走 agent-jobs 状态机的技能任务（复用既有审计/重试/审批闸门）。
//   2) 引擎：startRun 后由 setImmediate 驱动，逐步推进；job 步骤由本引擎充当执行者
//      （createJob + claimJobById 在同一个同步块里完成，再内联跑纯计算技能并回写），
//      不依赖外部 worker 是否在线 —— 这正是「一键启动就自动干活」的保证。
//   3) 只有两类情况会停下来找人（其余全自动）：
//        · WAIT_APPROVAL：步骤产出对外动作计划（sideEffect=true），必须人工放行
//          —— 这是本仓库 P0 起就有的安全闸门（绝不自动执行对外动作），不是缺陷；
//        · NEEDS_HELP：步骤重试用尽仍失败 / 被驳回 / 执行器放行失败，等人点「重试」。
//   4) 钩子：agent-jobs.onJobChanged（状态机在每次迁移后 setImmediate 通知），
//      引擎据此把下一步排上；advance() 内部还会按任务当前状态自愈对账，
//      即使某次通知丢失也不会卡死。
//
// ===== 约束 =====
//   · 单写者：本文件只在主进程运行，写 data.* 后必须 persist()（与 agent-jobs 同约束）。
//   · 只读任务：kind:'task' 的 run() 绝不写任何业务集合，只读 data 做聚合；
//     本文件对业务集合的写入为零（只写 digitalStaffRuns 这个自有集合）。
//   · 对外动作：一律经 agent-jobs WAIT_APPROVAL 闸门 + agent-executor 执行，
//     本文件绝不发消息、不报价、不签章、不碰资金。
//   · 体积：步骤结果落 run 记录，序列化超限直接丢弃只留摘要，防 data.json 膨胀。

const { data, persist, newId } = require('./store');
const { httpError, logOp, todayStr } = require('./notify');
const agentJobs = require('./agent-jobs');
const registry = require('./agent-registry');

const ENGINE = 'digital-staff-engine';   // 引擎自报的 worker 身份（审计可辨认）
const MAX_RUNS = 100;                     // 运行记录滚动保留条数（防 data.json 膨胀）
const RUNS = 'digitalStaffRuns';
const ACTIVE_RUN = new Set(['RUNNING', 'WAITING_USER']);
const FINAL_RUN = new Set(['DONE', 'NEEDS_HELP', 'CANCELLED']);
const RESULT_MAX_CHARS = 8 * 1024;        // 单步骤结果上限（超限截断，不丢状态）

// ====================================================================
// 一、只读任务助手（全部只读，绝不写业务集合）
// ====================================================================
const DAY = 24 * 3600 * 1000;

/**
 * 2026-12-14 P0 修复：数字员工岗位任务**不得跨租户聚合**。
 *
 * 原实现 live() 直接返回全库行，而任务结果会原样落进 run.steps[].result，
 * 经 GET /api/digital-staff/runs/:id（publicRun(run,true)）回给任意登录用户 ——
 * A 公司启动「财务岗」，产出里混着 B 公司的账单号、金额、授信与客户名。
 *
 * 公司归属按「显式字段优先、项目反查兜底」解析；解析不出归属的老数据保持可见，
 * 避免单租户部署（本系统主力场景）的报表被误清空；**归属明确且属于别家的一律剔除**。
 */
let RUN_COMPANY = '';   // 仅在 runTask 同步执行窗口内非空，任务结束即还原

function companyOfRow(x) {
  if (!x || typeof x !== 'object') return '';
  if (x.companyId) return String(x.companyId);
  const userCo = id => { const u = id && data.users && data.users[id]; return u ? String(u.companyId || '') : ''; };
  if (x.ownerId) { const co = userCo(x.ownerId); if (co) return co; }
  if (x.projectId) {
    const p = data.projects && data.projects[x.projectId];
    if (p) { const co = userCo(p.ownerId); if (co) return co; }
  }
  if (x.createdBy) { const co = userCo(x.createdBy); if (co) return co; }
  return '';
}

function live(coll) {
  const c = data[coll];
  if (!c || typeof c !== 'object') return [];
  const cid = RUN_COMPANY;
  if (!cid) return Object.values(c).filter(x => x && typeof x === 'object' && !x.deleted);
  return Object.values(c).filter(x => {
    if (!x || typeof x !== 'object' || x.deleted) return false;
    const own = companyOfRow(x);
    return !own || own === cid;
  });
}
function num(v) { return (typeof v === 'number' && Number.isFinite(v)) ? v : 0; }
function str(v, n) { return (typeof v === 'string' && v) ? v.slice(0, n || 200) : ''; }
function within(ts, ms) { return typeof ts === 'number' && ts > 0 && (Date.now() - ts) <= ms; }
/** 在途判定：空状态按在途算（宁可多提醒一次，也不漏跟进）。 */
function openState(s) {
  const t = String(s == null ? '' : s).toUpperCase();
  if (!t) return true;
  return !/(CLOSED|WON|LOST|CANCEL|EXPIRE|DONE|COMPLET|FINISH|SETTLE|PAID|REJECT|INVALID|BLOCK|HANDLED)/.test(t);
}
function isBadState(s) {
  return /BLOCK|HOLD|DELAY|EXCEPT|FAIL|OVERDUE|超时|异常|驳回/i.test(String(s == null ? '' : s));
}
function addDays(ymd, n) {
  const p = String(ymd || '').split('-');
  if (p.length !== 3) return '';
  const d = new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]) + n);
  const z = v => String(v).padStart(2, '0');
  return d.getFullYear() + '-' + z(d.getMonth() + 1) + '-' + z(d.getDate());
}
/** 结果瘦身：超过上限就截断成字符串摘要，状态与 tips 永不丢。 */
function slimResult(r) {
  if (r === undefined || r === null) return null;
  let s;
  try { s = JSON.stringify(r); } catch (e) { return { note: '结果不可序列化' }; }
  if (typeof s === 'string' && s.length <= RESULT_MAX_CHARS) return r;
  return { truncated: true, note: '结果过大已截断', preview: String(s).slice(0, 1000) };
}
function tipsOf(r) {
  return (r && Array.isArray(r.tips)) ? r.tips.slice(0, 8) : [];
}

// ====================================================================
// 二、岗位工作流定义（6 个岗位；步骤顺序 = 自动推进顺序）
// ====================================================================
// 每个 task 都是只读聚合：读 store 现状 → 输出 counts / 关键条目 / tips。
// 每个 job 都对应 agent-registry 里已注册的技能（引擎启动时会校验，见 validateRoles）。

// ---------- 市场销售 ----------
function taskSalesScan() {
  const quotes = live('quotes'), orders = live('projects');
  const inq = live('inquiries').filter(x => openState(x.status));
  const dem = live('demands').filter(x => openState(x.status));
  const rfq = live('rfqs').filter(x => openState(x.status));
  const leads = live('prospectLeads').filter(x => openState(x.status));
  const counts = {
    ordersTotal: orders.length,
    orders7: orders.filter(x => within(x.createdAt, 7 * DAY)).length,
    quotes7: quotes.filter(x => within(x.updatedAt, 7 * DAY)).length,
    openInquiries: inq.length,
    openDemands: dem.length,
    openRfqs: rfq.length,
    pendingLeads: leads.length
  };
  const tips = [];
  if (counts.openInquiries) tips.push('在途询价 ' + counts.openInquiries + ' 单，优先回价并注明有效期');
  if (counts.openRfqs) tips.push('询价协议在途 ' + counts.openRfqs + ' 个，盯回标截止时间');
  if (!counts.quotes7) tips.push('近 7 天报价无更新，检查询价来源与响应时效');
  if (!counts.pendingLeads && !counts.openDemands) tips.push('线索池无待跟进对象，建议补充开发活动');
  if (!tips.length) tips.push('商机池无积压，维持现有跟进节奏');
  return {
    generatedAt: Date.now(), counts, tips,
    top: {
      inquiries: inq.slice(0, 5).map(x => ({
        ref: str(x.inquiryNo || x.id, 40),
        route: str((x.originPort || '') + ' → ' + (x.destPort || ''), 80),
        status: str(x.status, 20)
      })),
      rfqs: rfq.slice(0, 5).map(x => ({ ref: str(x.rfqNo || x.id, 40), status: str(x.status, 20) }))
    }
  };
}

function taskFollowupList() {
  const today = todayStr();
  const in3 = addDays(today, 3);
  const todos = live('todos').filter(t => !t.done && t.dueDate);
  const overdue = todos.filter(t => String(t.dueDate) < today);
  const dueToday = todos.filter(t => String(t.dueDate) === today);
  const inqExpiring = live('inquiries').filter(x =>
    openState(x.status) && x.validUntil && String(x.validUntil).slice(0, 10) <= in3);
  const list = [];
  overdue.slice(0, 5).forEach(t => list.push({ kind: '超期待办', title: str(t.title, 80), due: str(t.dueDate, 16) }));
  dueToday.slice(0, 5).forEach(t => list.push({ kind: '今日到期', title: str(t.title, 80), due: str(t.dueDate, 16) }));
  inqExpiring.slice(0, 5).forEach(x => list.push({ kind: '询价将到期', title: str(x.inquiryNo || x.id, 40), due: str(x.validUntil, 16) }));
  const tips = [];
  if (overdue.length) tips.push('超期待办 ' + overdue.length + ' 条，先清最老的');
  if (inqExpiring.length) tips.push('3 天内到期询价 ' + inqExpiring.length + ' 单，逾期即失效');
  if (!tips.length) tips.push('今日无到期事项');
  return { generatedAt: Date.now(), counts: { overdueTodos: overdue.length, dueToday: dueToday.length, expiringInquiries: inqExpiring.length }, list, tips };
}

// ---------- 操作岗 ----------
function taskOpsScan() {
  const orders = live('projects');
  const steps = live('steps');
  const lane = live('laneSteps');
  const trucking = live('truckingTasks').filter(x => openState(x.status));
  const customs = live('customsDecls').filter(x => openState(x.status));
  const events = live('stepEvents').filter(x => within(x.at || x.createdAt, DAY));
  const openSteps = steps.filter(s => openState(s.status));
  const badSteps = steps.filter(s => isBadState(s.status));
  const counts = {
    ordersTotal: orders.length,
    openSteps: openSteps.length,
    openLaneSteps: lane.filter(s => openState(s.status)).length,
    truckingOpen: trucking.length,
    customsOpen: customs.length,
    events24h: events.length,
    badSteps: badSteps.length
  };
  const tips = [];
  if (counts.badSteps) tips.push('有 ' + counts.badSteps + ' 个流程节点处于异常/滞留状态，优先处理');
  if (counts.customsOpen) tips.push('在途报关单 ' + counts.customsOpen + ' 票，盯查验与放行状态');
  if (!counts.openSteps && orders.length) tips.push('订单流程节点全部完成，确认是否有漏建节点的订单');
  if (!tips.length) tips.push('在途作业节奏正常');
  return {
    generatedAt: Date.now(), counts, tips,
    exceptions: badSteps.slice(0, 8).map(s => ({ title: str(s.title || s.key, 60), status: str(s.status, 20), project: str(s.projectId, 30) }))
  };
}

function taskOpsAlert() {
  const today = todayStr();
  const blocked = live('steps').filter(s => isBadState(s.status));
  const laneBlocked = live('laneSteps').filter(s => isBadState(s.status));
  const overdueTodos = live('todos').filter(t => !t.done && t.dueDate && String(t.dueDate) < today);
  const sosOpen = live('sosTickets').filter(x => openState(x.status));
  const pulseLive = live('pulseReports').filter(p => !p.expireAt || num(p.expireAt) > Date.now());
  const claimsOpen = live('claims').filter(c => openState(c.status));
  // 覆盖补全：甩柜/变更/查验（stepEvents，甩柜与变更页的数据源）+ 集成对接失败日志。
  const events = live('stepEvents').filter(e => within(e.at || e.createdAt, 7 * DAY));
  const dropCnt = events.filter(e => String(e.type) === 'DROP_CONTAINER').length;
  const changeCnt = events.filter(e => String(e.type) === 'CHANGE').length;
  const inspectCnt = events.filter(e => String(e.type) === 'INSPECTION').length;
  const integFail = live('integrationLogs').filter(l =>
    within(l.at || l.createdAt, DAY) && (l.ok === false || /FAIL|ERROR/i.test(String(l.status || ''))));
  const counts = {
    blockedSteps: blocked.length,
    blockedLaneSteps: laneBlocked.length,
    overdueTodos: overdueTodos.length,
    sosOpen: sosOpen.length,
    pulseLive: pulseLive.length,
    claimsOpen: claimsOpen.length,
    drop7d: dropCnt,
    change7d: changeCnt,
    inspect7d: inspectCnt,
    integFail24h: integFail.length
  };
  const items = [];
  blocked.slice(0, 5).forEach(s => items.push({ type: '节点异常', title: str(s.title || s.key, 60) }));
  laneBlocked.slice(0, 5).forEach(s => items.push({ type: '泳道阻塞', title: str(s.title || s.key, 60) }));
  overdueTodos.slice(0, 5).forEach(t => items.push({ type: '超期待办', title: str(t.title, 80) }));
  sosOpen.slice(0, 5).forEach(t => items.push({ type: '救急工单', title: str(t.sosNo || t.id, 40) }));
  const tips = [];
  if (counts.blockedSteps + counts.blockedLaneSteps) tips.push('先解阻塞节点：阻塞不解除，后续步骤都不会动');
  if (counts.sosOpen) tips.push('未闭合救急工单 ' + counts.sosOpen + ' 单，按 SLA 逐单确认');
  if (counts.drop7d) tips.push('近 7 天甩柜 ' + counts.drop7d + ' 次，逐票定责与变更成本');
  if (counts.integFail24h) tips.push('集成对接 24 小时内失败 ' + counts.integFail24h + ' 次，检查连接器凭证/配额');
  if (!items.length) tips.push('无异常项，今日可按计划推进');
  return { generatedAt: Date.now(), counts, items, tips };
}

function taskOpsReport(ctx) {
  const p = (ctx && ctx.prev) || {};
  const scan = p.opscan || {};
  const alert = p.opalert || {};
  const c = Object.assign({}, scan.counts || {}, alert.counts || {});
  const tips = [].concat(tipsOf(scan), tipsOf(alert)).slice(0, 6);
  const lines = [];
  lines.push('在途订单 ' + num(c.ordersTotal) + ' 票；未完成节点 ' + num(c.openSteps) + ' 个（含泳道 ' + num(c.openLaneSteps) + '）');
  lines.push('在途报关 ' + num(c.customsOpen) + ' 票 / 在途拖车 ' + num(c.truckingOpen) + ' 单；近 24h 流程事件 ' + num(c.events24h) + ' 条');
  lines.push('异常节点 ' + num(c.blockedSteps) + ' 个 / 超期待办 ' + num(c.overdueTodos) + ' 条 / 未闭合救急 ' + num(c.sosOpen) + ' 单');
  return {
    generatedAt: Date.now(),
    headline: lines,
    attention: (alert.items || []).slice(0, 8),
    tips: tips.length ? tips : ['本班无遗留异常，按计划交接']
  };
}

// ---------- 单证岗 ----------
function taskDocsScan() {
  const docs = live('documents');
  const open = docs.filter(d => openState(d.status));
  const tpl = live('docTemplates').filter(t => t.enabled !== false);
  const notary = live('notaryRecords').filter(n => within(n.createdAt, 7 * DAY));
  const facts = live('docFacts');
  const counts = {
    docsTotal: docs.length,
    docsOpen: open.length,
    templates: tpl.length,
    notary7: notary.length,
    docFacts: facts.length
  };
  const tips = [];
  if (counts.docsOpen) tips.push('未完成单证 ' + counts.docsOpen + ' 份，按 refNo 排查卡在哪一环');
  if (!counts.templates) tips.push('未启用单证模板，建议先配置常用模板再批量出单');
  if (!tips.length) tips.push('单证队列干净');
  return {
    generatedAt: Date.now(), counts, tips,
    open: open.slice(0, 8).map(d => ({ ref: str(d.refNo || d.id, 40), type: str(d.docType, 30), status: str(d.status, 20) }))
  };
}

function taskDocNeeds() {
  // 出单前缺口清单（只读）：在途订单按必需单证类型（提单/装箱单/发票/报关委托）反查已建单证，
  // 列出缺口供人判断先做哪份；不写任何业务数据（数字员工只备料，业务写入仍收敛 ai-ops/人工）。
  const needTypes = [
    { key: 'BL', cn: '提单' },
    { key: 'PACKING', cn: '装箱单' },
    { key: 'INVOICE', cn: '商业发票' },
    { key: 'MANDATE', cn: '报关委托书' }
  ];
  const doneSt = ['ISSUED'];
  const closedSt = ['VOID', 'CLOSED', 'CANCELLED', 'DONE'];
  const projects = live('projects').filter(p => !p.deleted && closedSt.indexOf(String(p.statusKey || p.status || '').toUpperCase()) < 0);
  const docs = live('documents');
  const byProject = new Map();
  docs.forEach(d => {
    if (!d.projectId) return;
    if (!byProject.has(d.projectId)) byProject.set(d.projectId, new Set());
    byProject.get(d.projectId).add(String(d.docType || ''));
  });
  const missingByType = {};
  needTypes.forEach(t => { missingByType[t.key] = 0; });
  const gaps = [];
  projects.forEach(p => {
    const have = byProject.get(p.id);
    const miss = needTypes.filter(t => !have || !have.has(t.key)).map(t => t.cn);
    miss.forEach(cn => {
      const tk = needTypes.find(t => t.cn === cn).key;
      missingByType[tk]++;
    });
    if (miss.length) gaps.push({ project: str(p.name || p.id, 50), missing: miss });
  });
  const counts = {
    activeProjects: projects.length,
    projectsWithGaps: gaps.length,
    missingBL: missingByType.BL || 0,
    missingPacking: missingByType.PACKING || 0,
    missingInvoice: missingByType.INVOICE || 0,
    missingMandate: missingByType.MANDATE || 0,
    docsTotal: docs.length
  };
  const tips = [];
  if (counts.projectsWithGaps) tips.push('有 ' + counts.projectsWithGaps + ' 票在途单缺关键单证，先补 ' + needTypes.filter(t => missingByType[t.key] > 0).map(t => t.cn).join(' / ') || '');
  if (counts.missingBL) tips.push('缺提单 ' + counts.missingBL + ' 票，确认是否已申请补料或改走电放');
  if (!counts.projectsWithGaps && projects.length) tips.push('在途单证齐备，无需补件');
  if (!tips.length) tips.push('无在途订单，无单证缺口');
  return { generatedAt: Date.now(), counts, gaps: gaps.slice(0, 8), tips };
}

function taskCustomsScan() {
  const decls = live('customsDecls');
  const open = decls.filter(d => openState(d.status));
  const bad = decls.filter(d => isBadState(d.status));
  const trucking = live('truckingTasks').filter(t => openState(t.status));
  const now = Date.now();
  const codes = live('fieldCodes').filter(c => !c.revokedAt && (!c.expiresAt || num(c.expiresAt) > now));
  const events = live('fieldEvents').filter(e => within(e.at || e.createdAt, DAY));
  const counts = {
    declsTotal: decls.length,
    declsOpen: open.length,
    declsBad: bad.length,
    truckingOpen: trucking.length,
    activeFieldCodes: codes.length,
    fieldEvents24h: events.length
  };
  const tips = [];
  if (counts.declsBad) tips.push('报关单异常 ' + counts.declsBad + ' 票，先看退单/查验原因');
  if (counts.activeFieldCodes) tips.push('有效现场收件码 ' + counts.activeFieldCodes + ' 个，确认回传是否齐全');
  if (!tips.length) tips.push('报关与现场回传无积压');
  return { generatedAt: Date.now(), counts, tips };
}

function taskConsistencyScan() {
  const runs = live('crossdocRuns');
  const failed = runs.filter(r => r.passed === false);
  const recent = runs.filter(r => within(r.at || r.createdAt, 7 * DAY));
  const openIssues = failed.filter(r => Array.isArray(r.issues) && r.issues.length);
  const counts = { runsTotal: runs.length, runs7: recent.length, failed: failed.length, openIssues: openIssues.length };
  const tips = [];
  if (openIssues.length) tips.push('单单一致校验未通过 ' + openIssues.length + ' 次，逐条核对差异字段');
  if (!counts.runs7) tips.push('近 7 天无单单一致校验记录，确认校验是否被跳过');
  if (!tips.length) tips.push('单单一致校验全部通过');
  return {
    generatedAt: Date.now(), counts, tips,
    issues: openIssues.slice(0, 5).map(r => ({
      ref: str(r.orderRef, 40),
      count: Array.isArray(r.issues) ? r.issues.length : 0,
      first: Array.isArray(r.issues) && r.issues[0] ? str(r.issues[0], 80) : ''
    }))
  };
}

// ---------- 财务岗 ----------
function taskFinanceScan() {
  const today = todayStr();
  const bills = live('bills');
  const open = bills.filter(b => openState(b.status));
  const overdue = open.filter(b => b.dueDate && String(b.dueDate).slice(0, 10) < today);
  const invoices = live('invoices');
  const writeOffs = live('writeOffs').filter(w => within(w.settledAt || w.createdAt, 30 * DAY));
  const counts = {
    billsTotal: bills.length,
    billsOpen: open.length,
    billsOverdue: overdue.length,
    invoices: invoices.length,
    writeOffs30: writeOffs.length
  };
  const tips = [];
  if (counts.billsOverdue) tips.push('逾期应收账单 ' + counts.billsOverdue + ' 张，列入今日催收清单');
  if (counts.billsOpen) tips.push('未结账单 ' + counts.billsOpen + ' 张，核对账期与核销状态');
  if (!tips.length) tips.push('账单无逾期，回款节奏正常');
  return {
    generatedAt: Date.now(), counts, tips,
    overdue: overdue.slice(0, 8).map(b => ({
      ref: str(b.billNo || b.id, 40), due: str(b.dueDate, 16),
      status: str(b.status, 20), amount: num(b.amount)
    }))
  };
}

function taskCreditScan() {
  const profiles = live('creditProfiles');
  const over = profiles.filter(p => num(p.limit) > 0 && num(p.used) > num(p.limit));
  const black = profiles.filter(p => p.blacklist === true);
  const settings = live('creditSettings');
  const claimsOpen = live('claims').filter(c => openState(c.status));
  const counts = {
    profiles: profiles.length,
    overLimit: over.length,
    blacklisted: black.length,
    creditSettings: settings.length,
    claimsOpen: claimsOpen.length
  };
  const tips = [];
  if (counts.overLimit) tips.push('超授信额度客户 ' + counts.overLimit + ' 家，暂停新单前先走特批');
  if (counts.blacklisted) tips.push('黑名单客户 ' + counts.blacklisted + ' 家，接单前必须人工复核');
  if (!counts.creditSettings && profiles.length) tips.push('有信用档案但未配置垫资风控参数');
  if (!tips.length) tips.push('信用敞口无红线触发');
  return {
    generatedAt: Date.now(), counts, tips,
    risk: over.slice(0, 5).map(p => ({ customer: str(p.customerKey || p.companyId, 40), used: num(p.used), limit: num(p.limit) }))
  };
}

function taskFinanceReport(ctx) {
  const p = (ctx && ctx.prev) || {};
  const ar = p.arscan || {};
  const cr = p.credit || {};
  const lines = [
    '未结账单 ' + num((ar.counts || {}).billsOpen) + ' 张，其中逾期 ' + num((ar.counts || {}).billsOverdue) + ' 张',
    '近 30 天核销 ' + num((ar.counts || {}).writeOffs30) + ' 笔；开票累计 ' + num((ar.counts || {}).invoices) + ' 张',
    '超授信 ' + num((cr.counts || {}).overLimit) + ' 家 / 黑名单 ' + num((cr.counts || {}).blacklisted) + ' 家'
  ];
  const tips = [].concat(tipsOf(ar), tipsOf(cr)).slice(0, 6);
  return {
    generatedAt: Date.now(), headline: lines,
    attention: [].concat((ar.overdue || []).slice(0, 5), (cr.risk || []).slice(0, 5)),
    tips: tips.length ? tips : ['资金面无异常']
  };
}
// ---------- 法务岗 ----------
function taskContractScan() {
  const contracts = live('contracts');
  const open = contracts.filter(c => openState(c.status));
  const approvals = live('approvals').filter(a => String(a.status || '').toUpperCase() === 'PENDING');
  const counts = { contractsTotal: contracts.length, contractsOpen: open.length, approvalsPending: approvals.length };
  const tips = [];
  if (counts.approvalsPending) tips.push('待审批 ' + counts.approvalsPending + ' 单（合同/账单/核销），先清最老的');
  if (counts.contractsOpen) tips.push('在途合同 ' + counts.contractsOpen + ' 份，核对用印与归档状态');
  if (!tips.length) tips.push('合同与审批无积压');
  return {
    generatedAt: Date.now(), counts, tips,
    approvals: approvals.slice(0, 6).map(a => ({ title: str(a.title, 60), type: str(a.type, 20), at: num(a.createdAt) }))
  };
}

function taskSanctionScan() {
  const hits = live('sanctionHits');
  const pending = hits.filter(h => openState(h.status));
  const lists = live('sanctionLists');
  const entries = live('sanctionEntries');
  const counts = {
    hitsTotal: hits.length,
    hitsPending: pending.length,
    lists: lists.length,
    entries: entries.length
  };
  const tips = [];
  if (counts.hitsPending) tips.push('未处置制裁命中 ' + counts.hitsPending + ' 条，未处置前不得放单');
  if (!counts.lists) tips.push('未导入制裁名单，筛查能力未生效');
  if (!tips.length) tips.push('筛查无未处置命中');
  return {
    generatedAt: Date.now(), counts, tips,
    pending: pending.slice(0, 6).map(h => ({ subject: str(h.subjectName, 60), match: str(h.matchType, 20), status: str(h.status, 20) }))
  };
}

function taskClaimScan() {
  const claims = live('claims');
  const open = claims.filter(c => openState(c.status));
  const peerPending = live('peerClaims').filter(c => openState(c.status));
  const debt = live('debtAlerts').filter(d => openState(d.status));
  const counts = { claimsTotal: claims.length, claimsOpen: open.length, peerClaimsPending: peerPending.length, debtAlerts: debt.length };
  const tips = [];
  if (counts.claimsOpen) tips.push('未结理赔 ' + counts.claimsOpen + ' 单，核对定损材料与时效');
  if (counts.debtAlerts) tips.push('欠款/违约预警 ' + counts.debtAlerts + ' 条，出货前先查对手方');
  if (!tips.length) tips.push('无未决纠纷');
  return {
    generatedAt: Date.now(), counts, tips,
    open: open.slice(0, 6).map(c => ({ ref: str(c.claimNo || c.id, 40), type: str(c.type, 20), status: str(c.status, 20) }))
  };
}

// ---------- 客服岗 ----------
function taskServiceScan() {
  const today = todayStr();
  const week = addDays(today, 7);
  const todos = live('todos').filter(t => !t.done);
  const overdue = todos.filter(t => t.dueDate && String(t.dueDate) < today);
  const todayDue = todos.filter(t => t.dueDate && String(t.dueDate) === today);
  const weekDue = todos.filter(t => t.dueDate && String(t.dueDate) > today && String(t.dueDate) <= week);
  const approvals = live('approvals').filter(a => String(a.status || '').toUpperCase() === 'PENDING');
  const counts = { todosOpen: todos.length, overdue: overdue.length, dueToday: todayDue.length, dueWeek: weekDue.length, approvalsPending: approvals.length };
  const tips = [];
  if (counts.overdue) tips.push('超期待办 ' + counts.overdue + ' 条，客户侧事项优先回电');
  if (counts.dueToday) tips.push('今日到期 ' + counts.dueToday + ' 条');
  if (!tips.length) tips.push('待办无积压');
  return {
    generatedAt: Date.now(), counts, tips,
    list: []
      .concat(overdue.slice(0, 5).map(t => ({ kind: '超期', title: str(t.title, 80), due: str(t.dueDate, 16) })))
      .concat(todayDue.slice(0, 5).map(t => ({ kind: '今日', title: str(t.title, 80), due: str(t.dueDate, 16) })))
  };
}

function taskPromiseScan() {
  const promises = live('promises');
  const active = promises.filter(p => openState(p.status));
  const results = live('promiseResults');
  const broken = results.filter(r => String(r.result || '').toUpperCase() === 'BROKEN');
  const kept = results.filter(r => String(r.result || '').toUpperCase() === 'KEPT');
  const counts = {
    promises: promises.length,
    promisesActive: active.length,
    resultsKept: kept.length,
    resultsBroken: broken.length,
    keepRate: (kept.length + broken.length) > 0 ? Math.round(kept.length * 100 / (kept.length + broken.length)) : 0
  };
  const tips = [];
  if (counts.resultsBroken) tips.push('已违约承诺 ' + counts.resultsBroken + ' 条，主动给客户交代并留痕');
  if (!counts.promises) tips.push('尚未签发任何承诺，建议对核心航线先签一条可验证承诺');
  if (!tips.length) tips.push('承诺兑现记录良好');
  return { generatedAt: Date.now(), counts, tips };
}

function taskSosScan() {
  const now = Date.now();
  const tickets = live('sosTickets');
  const open = tickets.filter(t => openState(t.status));
  const overdueSla = open.filter(t => t.needBy && num(t.needBy) < now);
  const offers = live('sosOffers').filter(o => openState(o.status));
  const counts = { tickets: tickets.length, open: open.length, overdueSla: overdueSla.length, offersPending: offers.length };
  const tips = [];
  if (counts.overdueSla) tips.push('超 SLA 救急工单 ' + counts.overdueSla + ' 单，立即升级处理');
  if (counts.open) tips.push('未闭合救急 ' + counts.open + ' 单，逐单确认响应');
  if (!tips.length) tips.push('无进行中的救急工单');
  return {
    generatedAt: Date.now(), counts, tips,
    open: open.slice(0, 6).map(t => ({ ref: str(t.sosNo || t.id, 40), type: str(t.type, 20), status: str(t.status, 20) }))
  };
}


// ---------- 覆盖补全（2026-12-09 功能覆盖审计）：客户与运价（市场销售） ----------
function taskAccountScan() {
  const contacts = live('contacts');
  const companies = live('companies');
  const rules = live('priceRules');
  const noBasis = rules.filter(r => !r.sourceUrl && !r.formula);
  const campaigns = live('prospectCampaigns');
  const running = campaigns.filter(c => openState(c.status));
  const counts = {
    contacts: contacts.length,
    companies: companies.length,
    priceRules: rules.length,
    rulesNoBasis: noBasis.length,
    campaignsRunning: running.length
  };
  const tips = [];
  if (counts.rulesNoBasis) tips.push('有 ' + counts.rulesNoBasis + ' 条运价规则缺依据（无官网价源/公式），报价时无法溯源');
  if (!counts.campaignsRunning && !counts.contacts) tips.push('客户主数据与开发活动都为空，先建往来单位再谈跟进');
  if (!counts.priceRules) tips.push('运价规则为空，报价将无自动依据');
  if (!tips.length) tips.push('客户与运价主数据齐备');
  return { generatedAt: Date.now(), counts, tips };
}

// ---------- 覆盖补全：仓储与库存（操作岗） ----------
/** 2026-12-14：「有据自动推进」候选探测（只读，不写库）。
 * 与 /api/projects/batch 的 advanceStep 同一护栏：只认「第一个未完成、且已有回填数据」的步骤。
 * 数字员工只负责找出清单，人点「批量推进」确认——自动判断、人工拍板。 */
function taskAutoAdvanceScan(ctx) {
  const cid = String((ctx && ctx.companyId) || '');
  const byProject = {};
  live('steps').forEach(s => {
    if (!s || s.deleted) return;
    if (!byProject[s.projectId]) byProject[s.projectId] = [];
    byProject[s.projectId].push(s);
  });
  const projects = live('projects');
  const list = [];
  projects.forEach(p => {
    if (!p || p.deleted) return;
    if (cid) {
      const owner = data.users && data.users[p.ownerId];
      if (owner && owner.companyId && owner.companyId !== cid) return;
    }
    const steps = (byProject[p.id] || []).slice().sort((a, b) => (a.stepIndex || 0) - (b.stepIndex || 0));
    const cur = steps.find(s => String(s.status || '').toUpperCase() !== 'DONE');
    if (!cur) return;
    const hasData = !!(
      (cur.fieldsJson && cur.fieldsJson !== '{}' && cur.fieldsJson !== '[]') ||
      (cur.note && String(cur.note).trim()) ||
      cur.generatedDoc ||
      (cur.attachmentsJson && cur.attachmentsJson !== '[]')
    );
    if (hasData) list.push({ title: str(cur.title || cur.key, 60), project: str(p.name || p.id, 50) });
  });
  const tips = [];
  if (list.length) tips.push('有 ' + list.length + ' 单当前步骤已回填数据，可一键批量推进');
  else tips.push('暂无可自动推进的订单（当前步骤都还没回填数据）');
  return { generatedAt: Date.now(), counts: { autoAdvanceable: list.length }, list: list.slice(0, 8), tips };
}

function taskWarehouseScan() {
  const whs = live('warehouses');
  const moves = live('inventory');
  const now = Date.now();
  const inQty = moves.filter(m => String(m.direction).toUpperCase() === 'IN').reduce((s, m) => s + num(m.quantity), 0);
  const outQty = moves.filter(m => String(m.direction).toUpperCase() === 'OUT').reduce((s, m) => s + num(m.quantity), 0);
  const moves24 = moves.filter(m => within(m.createdAt || m.at, DAY));
  // 库存 = 流水聚合（与仓储页同口径）：按仓库×货名净额，找负库存与零库存告警。
  const net = {};
  moves.forEach(m => {
    const k = String(m.warehouseId || '') + '|' + String(m.itemName || '');
    const sign = String(m.direction).toUpperCase() === 'OUT' ? -1 : 1;
    net[k] = (net[k] || 0) + sign * num(m.quantity);
  });
  const negative = Object.keys(net).filter(k => net[k] < 0);
  const counts = {
    warehouses: whs.length,
    moves: moves.length,
    moves24h: moves24.length,
    inTotal: inQty,
    outTotal: outQty,
    netTotal: inQty - outQty,
    negativeItems: negative.length
  };
  const tips = [];
  if (counts.negativeItems) tips.push('有 ' + counts.negativeItems + ' 项库存为负（流水方向或数量录错），先对账');
  if (!counts.warehouses) tips.push('未建仓库主数据，进出仓无处记账');
  if (!counts.moves24h && counts.warehouses) tips.push('近 24 小时无进出仓流水，确认是否有漏登记');
  if (!tips.length) tips.push('库存账实节奏正常');
  return { generatedAt: Date.now(), counts, tips };
}

// ---------- 覆盖补全：资源与渠道——甩货板/海外代理/目的港台账（操作岗） ----------
function taskResourceScan() {
  const now = Date.now();
  const loads = live('peerLoads');
  const openLoads = loads.filter(l => l.status === 'OPEN' && (!l.expiresAt || num(l.expiresAt) > now));
  const expiring = openLoads.filter(l => num(l.expiresAt) - now <= 2 * DAY);
  const agents = live('agentProfiles');
  const activeAgents = agents.filter(a => a.status === 'ACTIVE');
  const destActuals = live('destActuals').filter(d => within(d.createdAt || d.at, 30 * DAY));
  const counts = {
    peerLoadsOpen: openLoads.length,
    peerLoadsExpiring: expiring.length,
    agentsActive: activeAgents.length,
    agentsTotal: agents.length,
    destActuals30: destActuals.length
  };
  const tips = [];
  if (counts.peerLoadsExpiring) tips.push('甩货板挂牌 ' + counts.peerLoadsExpiring + ' 条 48 小时内到期，到期自动下架');
  if (counts.agentsTotal && !counts.agentsActive) tips.push('有海外代理档案但无 ACTIVE 状态，目的港派送无可用渠道');
  if (!counts.agentsTotal) tips.push('未建海外代理档案，目的港费用与派送无对标样本');
  if (!tips.length) tips.push('资源与渠道在架正常');
  return {
    generatedAt: Date.now(), counts, tips,
    loads: openLoads.slice(0, 5).map(l => ({ ref: str(l.loadNo || l.id, 40), lane: str(l.lane || '', 60), status: str(l.status, 20) }))
  };
}

// ---------- 覆盖补全：执行链与存证缺口（单证岗，出单前把关） ----------
function taskChainScan() {
  const links = live('chainLinks');
  const pending = links.filter(l => !l.doneAt);
  const uncertified = links.filter(l => l.certified === false);
  const docs = live('documents');
  const notary = live('notaryRecords');
  const notarized = new Set(notary.map(n => String(n.refId || '')));
  const needNotary = notary.length
    ? docs.filter(d => !notarized.has(String(d.id)))
    : [];
  const counts = {
    links: links.length,
    linksPending: pending.length,
    linksUncertified: uncertified.length,
    docs: docs.length,
    notaried: notary.length,
    docsNeedNotary: needNotary.length
  };
  const tips = [];
  if (counts.linksPending) tips.push('执行链还有 ' + counts.linksPending + ' 环未走完，出单前把关');
  if (counts.linksUncertified) tips.push('有 ' + counts.linksUncertified + ' 环未认证（缺哈希留痕），补证据再放行');
  if (counts.notaried && counts.docsNeedNotary) tips.push('已开始存证，但还有 ' + counts.docsNeedNotary + ' 份单证未存证');
  if (!counts.notaried) tips.push('尚未开始单证存证，重要单证建议先存证再对外出示');
  if (!tips.length) tips.push('执行链与存证无缺口');
  return { generatedAt: Date.now(), counts, tips };
}

// ====================================================================
// 三、岗位表
// ====================================================================
const ROLES = [
  {
    id: 'sales', name: '市场销售', icon: '📣',
    desc: '商机盘点 → 数据诊断 → 内容草稿 → 触达计划（需放行）→ 今日跟进清单',
    steps: [
      { key: 'oppscan', kind: 'task', title: '商机盘点', run: taskSalesScan },
      { key: 'accounts', kind: 'task', title: '客户与运价盘点', run: taskAccountScan },
      { key: 'diagnose', kind: 'job', skill: 'analytics.digest', title: '数据诊断与建议', params: {} },
      { key: 'content', kind: 'job', skill: 'content.draft', title: '营销内容草稿', params: { tone: '朋友圈' } },
      { key: 'outreach', kind: 'job', skill: 'lead.outreach', title: '线索触达计划（对外·需放行）', params: { channel: 'email', count: 5, targetSegment: '外贸企业/货主' } },
      { key: 'followup', kind: 'task', title: '今日跟进清单', run: taskFollowupList }
    ]
  },
  {
    id: 'ops', name: '操作岗', icon: '🚢',
    desc: '在途盘点 → 异常预警 → 作业摘要 → 操作日报',
    steps: [
      { key: 'opscan', kind: 'task', title: '在途作业盘点', run: taskOpsScan },
      { key: 'opalert', kind: 'task', title: '异常预警扫描', run: taskOpsAlert },
      { key: 'warehouse', kind: 'task', title: '仓储与库存扫描', run: taskWarehouseScan },
      { key: 'resource', kind: 'task', title: '资源与渠道盘点（甩货板/海外代理/目的港）', run: taskResourceScan },
      { key: 'digest', kind: 'job', skill: 'daily.digest', title: '作业计数摘要', params: {} },
      { key: 'autoadv', kind: 'task', title: '可推进订单探测', run: taskAutoAdvanceScan },
      { key: 'opreport', kind: 'task', title: '操作日报', run: taskOpsReport }
    ]
  },
  {
    id: 'docs', name: '单证岗', icon: '🧾',
    desc: '单证盘点 → 报关与现场回传 → 单单一致复核',
    steps: [
      { key: 'docscan', kind: 'task', title: '单证状态盘点', run: taskDocsScan },
      { key: 'customs', kind: 'task', title: '报关与现场回传扫描', run: taskCustomsScan },
      { key: 'consistency', kind: 'task', title: '单单一致复核', run: taskConsistencyScan },
      { key: 'chain', kind: 'task', title: '执行链与存证缺口（出单前把关）', run: taskChainScan },
      { key: 'docneeds', kind: 'task', title: '出单前缺口清单（只读盘点）', run: taskDocNeeds }
    ]
  },
  {
    id: 'finance', name: '财务岗', icon: '💰',
    desc: '应收盘点 → 信用风险 → 账单寄送计划（需放行）→ 财务日报',
    steps: [
      { key: 'arscan', kind: 'task', title: '应收账款盘点', run: taskFinanceScan },
      { key: 'credit', kind: 'task', title: '信用与垫资风险扫描', run: taskCreditScan },
      { key: 'billout', kind: 'job', skill: 'finance.legal', title: '账单寄送计划（对外·需放行）', params: { actionType: '账单寄送', subject: '应收账款账单寄送提醒' } },
      { key: 'finreport', kind: 'task', title: '财务日报', run: taskFinanceReport }
    ]
  },
  {
    id: 'legal', name: '法务岗', icon: '⚖️',
    desc: '合同与审批盘点 → 制裁筛查复核 → 理赔纠纷盘点 → 合规函件计划（需放行）',
    steps: [
      { key: 'contract', kind: 'task', title: '合同与审批盘点', run: taskContractScan },
      { key: 'sanction', kind: 'task', title: '制裁筛查复核', run: taskSanctionScan },
      { key: 'claim', kind: 'task', title: '理赔与纠纷盘点', run: taskClaimScan },
      { key: 'compliance', kind: 'job', skill: 'finance.legal', title: '合规函件计划（对外·需放行）', params: { actionType: '合规函件', subject: '合规风险提示函（草稿）' } }
    ]
  },
  {
    id: 'service', name: '客服岗', icon: '🎧',
    desc: '待办盘点 → 承诺兑现核查 → 救急工单跟踪 → 服务日报',
    steps: [
      { key: 'todscan', kind: 'task', title: '待办与到期盘点', run: taskServiceScan },
      { key: 'promise', kind: 'task', title: '承诺兑现核查', run: taskPromiseScan },
      { key: 'sos', kind: 'task', title: '救急工单跟踪', run: taskSosScan },
      { key: 'digest', kind: 'job', skill: 'daily.digest', title: '服务计数摘要', params: {} }
    ]
  }
];

const ROLE_MAP = {};
ROLES.forEach(r => { ROLE_MAP[r.id] = r; });

/** 启动自检：job 步骤的技能必须已注册，且 sideEffect 口径由 registry 决定（不信任步骤表）。 */
function validateRoles() {
  const bad = [];
  ROLES.forEach(role => role.steps.forEach(s => {
    if (s.kind === 'job' && !registry.getSkill(s.skill)) bad.push(role.id + '/' + s.key + '→' + s.skill);
    if (s.kind === 'task' && typeof s.run !== 'function') bad.push(role.id + '/' + s.key + '→非函数任务');
  }));
  return bad;
}

// ====================================================================
// 四、运行记录与引擎
// ====================================================================
function runsColl() {
  if (!data[RUNS] || typeof data[RUNS] !== 'object') data[RUNS] = {};
  return data[RUNS];
}
function getRun(id) { return (id && runsColl()[id]) || null; }
// ROLE_MAP 是启动时的快照；运行期往 ROLES 追加岗位（如测试/扩展）也能被找到。
function getRole(id) {
  if (ROLE_MAP[id]) return ROLE_MAP[id];
  const hit = ROLES.find(r => r && r.id === id);
  if (hit) ROLE_MAP[id] = hit;
  return hit || null;
}

function pruneRuns() {
  const all = Object.values(runsColl()).filter(Boolean);
  if (all.length <= MAX_RUNS) return;
  const finals = all.filter(r => FINAL_RUN.has(r.status)).sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
  let over = all.length - MAX_RUNS;
  for (const r of finals) {
    if (over <= 0) break;
    delete runsColl()[r.id];
    over--;
  }
}

function save(run) {
  run.updatedAt = Date.now();
  persist();
}

function publicRun(run, withResult) {
  if (!run) return null;
  return {
    id: run.id, roleId: run.roleId, companyId: run.companyId || '', status: run.status,
    helpReason: run.helpReason || '', current: run.current || 0,
    startedAt: run.startedAt || 0, updatedAt: run.updatedAt || 0,
    finishedAt: run.finishedAt || 0, createdBy: run.createdBy || '',
    steps: (run.steps || []).map(s => ({
      key: s.key, title: s.title, kind: s.kind, status: s.status,
      jobId: s.jobId || '', error: s.error || '',
      startedAt: s.startedAt || 0, finishedAt: s.finishedAt || 0,
      result: withResult ? (s.result === undefined ? null : s.result) : undefined
    }))
  };
}

// ---------- 推进调度（去重 + 异步出栈，避免状态机回调里重入） ----------
const scheduled = new Set();
function scheduleAdvance(runId) {
  if (!runId || scheduled.has(runId)) return;
  scheduled.add(runId);
  setImmediate(() => {
    scheduled.delete(runId);
    try { advance(runId); }
    catch (e) {
      console.warn('[digital-staff] advance 异常：' + ((e && e.message) || e));
      const run = getRun(runId);
      if (run && ACTIVE_RUN.has(run.status)) {
        run.status = 'NEEDS_HELP';
        run.helpReason = '引擎内部错误：' + String((e && e.message) || e).slice(0, 200);
        save(run);
      }
    }
  });
}

function markStepDone(run, step, job) {
  step.status = 'DONE';
  step.result = slimResult(job && job.result);
  step.error = '';
  step.finishedAt = Date.now();
  run.status = 'RUNNING';
  run.helpReason = '';
}
function markStepFailed(run, step, why) {
  step.status = 'FAILED';
  step.error = String(why || '未知错误').slice(0, 300);
  step.finishedAt = Date.now();
  run.status = 'NEEDS_HELP';
  run.helpReason = '「' + step.title + '」未能完成：' + step.error;
}
function setWaiting(run, step, reason) {
  step.status = 'WAIT_APPROVAL';
  run.status = 'WAITING_USER';
  run.helpReason = reason;
}

/**
 * 任务状态 → 步骤/运行状态（钩子与 advance 对账共用，幂等）。
 * 这是「只有解决不了才找人」的唯一分流点：
 *   SUCCEEDED  → 自动继续下一步；WAIT_APPROVAL/APPROVED → 等人放行（安全闸门）；
 *   QUEUED     → 失败退避重试中（自动重试，不打扰人）；
 *   DEAD/REJECTED/EXEC_FAILED → NEEDS_HELP（找人）；CANCELLED → 运行终止。
 */
function applyJobState(run, step, job) {
  if (!run || FINAL_RUN.has(run.status) || !job) return;
  const st = job.status;
  if (st === 'SUCCEEDED') {
    const before = step.status;
    markStepDone(run, step, job);
    save(run);
    if (before !== 'DONE') scheduleAdvance(run.id);
  } else if (st === 'WAIT_APPROVAL') {
    if (step.status !== 'WAIT_APPROVAL' || run.status !== 'WAITING_USER') {
      setWaiting(run, step, '「' + step.title + '」生成了对外动作，等你确认后自动继续');
      save(run);
    }
  } else if (st === 'APPROVED') {
    if (run.helpReason !== '「' + step.title + '」已放行，执行器处理中，稍后自动继续') {
      setWaiting(run, step, '「' + step.title + '」已放行，执行器处理中，稍后自动继续');
      save(run);
    }
  } else if (st === 'QUEUED') {
    step.status = 'RUNNING';
    run.status = 'RUNNING';
    run.helpReason = '';
    save(run);
    const delay = Math.max(0, (job.notBefore || 0) - Date.now()) + 60;
    setTimeout(() => scheduleAdvance(run.id), delay);
  } else if (st === 'DEAD' || st === 'REJECTED' || st === 'EXEC_FAILED' || st === 'FAILED') {
    const why = st === 'REJECTED'
      ? ('人工驳回' + (job.rejectReason ? '：' + job.rejectReason : ''))
      : String(job.lastError || (st === 'DEAD' ? '重试次数用尽仍失败' : '对外动作执行失败'));
    if (!(step.status === 'FAILED' && run.status === 'NEEDS_HELP' && step.error === why)) {
      markStepFailed(run, step, why);
      save(run);
    }
  } else if (st === 'CANCELLED') {
    run.status = 'CANCELLED';
    run.finishedAt = Date.now();
    run.helpReason = '运行被取消';
    save(run);
  }
}

// ---------- 钩子：状态机每次迁移后把工作流接上 ----------
function onJobChanged(job) {
  if (!job || !job.id) return;
  const active = Object.values(runsColl()).filter(r => r && !FINAL_RUN.has(r.status));
  for (const run of active) {
    const idx = (run.steps || []).findIndex(s => s.jobId === job.id);
    if (idx < 0) continue;
    applyJobState(run, run.steps[idx], job);
    return;
  }
}
agentJobs.onJobChanged(onJobChanged);

// ---------- 内联执行一个 job 步骤 ----------
function executeJob(run, step, jobId) {
  const job = agentJobs.getJob(jobId);
  if (!job) { markStepFailed(run, step, '关联任务丢失'); save(run); return; }
  if (job.status === 'QUEUED' && (job.notBefore || 0) > Date.now()) {
    setTimeout(() => scheduleAdvance(run.id), (job.notBefore - Date.now()) + 60);
    return;
  }
  const claimed = agentJobs.claimJobById(jobId, ENGINE);
  if (!claimed) {
    const j = agentJobs.getJob(jobId);
    if (j && j.status === 'QUEUED') { setTimeout(() => scheduleAdvance(run.id), 200); }
    // RUNNING（真实 worker 接管）或其它状态：交给钩子/对账推进，不重复执行。
    return;
  }
  let failed = false, errMsg = '', out = null;
  try {
    const reg = registry.getSkill(claimed.skill);
    if (!reg) { const e = new Error('unknown_skill'); e.code = 'unknown_skill'; throw e; }
    out = registry.runSkill(claimed.skill, claimed.params || {}, agentJobs.snapshot());
  } catch (e) { failed = true; errMsg = String((e && e.message) || e); }
  try {
    if (failed) agentJobs.failJob(jobId, ENGINE, errMsg);
    else agentJobs.completeJob(jobId, ENGINE, out);
  } catch (e) {
    // 回写被拒分两种：
    //  ① 状态已被别人改写（真实 worker / 管理员操作）→ 交由下一轮 advance 对账自愈；
    //  ② 任务仍归本引擎且 RUNNING（典型：技能结果超 64KB 上限被 safePayload 拒绝）
    //     → 必须转 failJob 走「退避重试 → 死信 → NEEDS_HELP」，否则任务会一直挂着
    //     孤儿 RUNNING，advance 每轮都把它当崩溃残留去取消重建，形成自旋。
    const j = agentJobs.getJob(jobId);
    if (j && j.status === 'RUNNING' && j.workerId === ENGINE) {
      try { agentJobs.failJob(jobId, ENGINE, '结果回写失败：' + String((e && e.message) || e)); }
      catch (e2) { console.warn('[digital-staff] 失败回写也被拒：' + String((e2 && e2.message) || e2)); }
    } else {
      console.warn('[digital-staff] 任务回写被拒，交由对账推进：' + String((e && e.message) || e));
    }
  }
}

// 2026-12-14：给对外动作步骤补真实收件人，消除「永远空跑」。
// 原实现 params 写死无 to/email → 执行器必然 DEMO_RECORDED，一条都没发。
function resolveJobParams(run, def) {
  const base = Object.assign({}, def.params || {});
  if (def.skill !== 'lead.outreach' && def.skill !== 'finance.legal') return base;
  if (base.to || base.email) return base;
  const cid = String(run.companyId || '');
  const pick = (name, fields) => {
    const rows = Object.values(data[name] || {}).filter(x => x && !x.deleted && (!cid || !x.companyId || x.companyId === cid));
    for (const r of rows) for (const f of fields) {
      const v = r[f];
      if (typeof v === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim())) return v.trim();
    }
    return '';
  };
  // 2026-12-14 修复：finance.legal（账单/合规文书）绝不允许用获客线索池邮箱兜底——
  // 那会把财务/法务文书寄给还没成交的线索。只允许用客户联系人（已有业务关系）。
  // 取不到就保持空 → 执行器如实记 DEMO_RECORDED（未发送），不伪造收件人。
  const to = def.skill === 'finance.legal'
    ? pick('contacts', ['email'])
    : (pick('prospectLeads', ['email', 'contactEmail']) || pick('contacts', ['email']));
  if (to) {
    base.to = to; base.email = to;
    base.subject = base.subject || (def.skill === 'finance.legal' ? '应收账款账单提醒' : '海运服务介绍');
  }
  return base;
}

function createAndExecute(run, step, def) {
  const reg = registry.getSkill(def.skill);
  if (!reg) { markStepFailed(run, step, '技能未注册：' + def.skill); save(run); return; }
  let job;
  try {
    job = agentJobs.createJob({
      skill: def.skill,
      params: resolveJobParams(run, def),
      sideEffect: reg.sideEffect,          // 一律以 registry 为准，审批闸门不可绕过
      createdBy: 'digital-staff:' + run.id,
      companyId: run.companyId || ''
    });
  } catch (e) { markStepFailed(run, step, '建单失败：' + String((e && e.message) || e)); save(run); return; }
  step.jobId = job.id;
  step.status = 'RUNNING';
  step.startedAt = step.startedAt || Date.now();
  save(run);
  executeJob(run, step, job.id);
}

function runTask(run, step, def) {
  step.status = 'RUNNING';
  step.startedAt = step.startedAt || Date.now();
  run.status = 'RUNNING';
  save(run);
  const prev = {};
  (run.steps || []).forEach(s => { if (s.status === 'DONE' && s.result) prev[s.key] = s.result; });
  let out;
  // 2026-12-14 P0：任务执行窗口内限定公司范围，live() 据此剔除别家租户的行；
  // 同时把 companyId 显式放进 ctx（此前 taskAutoAdvanceScan 读 ctx.companyId 恒为 undefined，
  // 于是它自以为做了公司过滤、实际一次都没过滤）。def.run 是同步函数，finally 必然还原。
  const prevCompany = RUN_COMPANY;
  RUN_COMPANY = String(run.companyId || '');
  try {
    out = def.run({ run: publicRun(run, false), prev, companyId: RUN_COMPANY });
  } catch (e) {
    markStepFailed(run, step, String((e && e.message) || e));
    save(run);
    return;
  } finally {
    RUN_COMPANY = prevCompany;
  }
  step.status = 'DONE';
  step.result = slimResult(out);
  step.error = '';
  step.finishedAt = Date.now();
  run.status = 'RUNNING';
  run.helpReason = '';
  save(run);
  scheduleAdvance(run.id);
}

function finishRun(run) {
  run.status = 'DONE';
  run.finishedAt = Date.now();
  run.helpReason = '';
  run.current = (run.steps || []).length;
  save(run);
  logOp(null, {
    action: 'DIGITAL_STAFF', entity: 'DS_RUN', entityId: run.id,
    summary: '数字员工「' + (getRole(run.roleId) || {}).name + '」工作流完成',
    detail: { roleId: run.roleId, steps: (run.steps || []).length }
  });
}

function advance(runId) {
  const run = getRun(runId);
  if (!run || FINAL_RUN.has(run.status)) return;
  const role = getRole(run.roleId);
  if (!role) { run.status = 'NEEDS_HELP'; run.helpReason = '岗位定义缺失：' + run.roleId; save(run); return; }

  const idx = (run.steps || []).findIndex(s => s.status !== 'DONE');
  if (idx < 0) { finishRun(run); return; }
  run.current = idx;
  const step = run.steps[idx];
  const def = role.steps[idx];
  if (!def) { markStepFailed(run, step, '步骤定义缺失'); save(run); return; }

  // job 步骤：按任务当前状态分流（对账自愈）
  if (def.kind === 'job') {
    if (step.jobId) {
      const job = agentJobs.getJob(step.jobId);
      if (!job) { step.jobId = ''; step.status = 'PENDING'; save(run); scheduleAdvance(run.id); return; }
      if (job.status === 'RUNNING' && job.workerId === ENGINE) {
        // 本进程留下的孤儿 RUNNING（回写中断）：先解绑再取消，避免取消事件误标运行终止
        step.jobId = ''; step.status = 'PENDING'; save(run);
        try { agentJobs.cancelJob(job.id, 'digital-staff-recovery'); } catch (e) { /* 已被接管则忽略 */ }
        scheduleAdvance(run.id);
        return;
      }
      applyJobState(run, step, job);
      if (step.status === 'DONE') scheduleAdvance(run.id);
      else if (step.status === 'RUNNING' && job.status === 'QUEUED') executeJob(run, step, job.id);
      return;
    }
    createAndExecute(run, step, def);
    return;
  }

  // task 步骤：主进程内联执行
  if (step.status === 'RUNNING' || step.status === 'WAIT_APPROVAL') return; // 防重入
  runTask(run, step, def);
}

// ====================================================================
// 五、对外 API（供 routes 调用）
// ====================================================================
function startRun(roleId, by, companyId) {
  const role = getRole(roleId);
  if (!role) throw httpError(404, 'unknown_role');
  const cid = String(companyId || '');
  const active = Object.values(runsColl()).find(r => r && r.roleId === roleId && (r.companyId || '') === cid && ACTIVE_RUN.has(r.status));
  if (active) throw httpError(409, 'run_already_active');
  pruneRuns();
  const id = newId('dsr');
  const now = Date.now();
  const run = {
    id, roleId, companyId: cid, status: 'RUNNING', helpReason: '',
    current: 0, startedAt: now, updatedAt: now, finishedAt: 0,
    createdBy: String(by || ''),
    steps: role.steps.map(s => ({
      key: s.key, title: s.title, kind: s.kind,
      status: 'PENDING', jobId: '', result: null, error: '',
      startedAt: 0, finishedAt: 0
    }))
  };
  runsColl()[id] = run;
  save(run);
  logOp(by ? { id: String(by), name: String(by), role: '' } : null, {
    action: 'DIGITAL_STAFF', entity: 'DS_RUN', entityId: id,
    summary: '启动数字员工「' + role.name + '」工作流（' + role.steps.length + ' 步）',
    detail: { roleId, steps: role.steps.length }
  });
  scheduleAdvance(id);
  return publicRun(run, false);
}

function cancelRun(id, by, companyId) {
  const run = getRun(id);
  if (!run || (companyId !== undefined && (run.companyId || '') !== companyId)) throw httpError(404, 'run_not_found');
  if (FINAL_RUN.has(run.status)) throw httpError(409, 'run_not_active');
  const step = (run.steps || []).find(s => s.status !== 'DONE');
  if (step && step.jobId) {
    const job = agentJobs.getJob(step.jobId);
    // 先落运行终态再取消任务：取消事件回来时运行已终态，applyJobState 会直接跳过。
    run.status = 'CANCELLED';
    run.finishedAt = Date.now();
    run.helpReason = '运行被取消';
    save(run);
    try { if (job) agentJobs.cancelJob(job.id, String(by || 'digital-staff')); }
    catch (e) { /* 任务已到不能取消的状态：忽略，运行已终止 */ }
  } else {
    run.status = 'CANCELLED';
    run.finishedAt = Date.now();
    run.helpReason = '运行被取消';
    save(run);
  }
  logOp(by ? { id: String(by), name: String(by), role: '' } : null, {
    action: 'DIGITAL_STAFF', entity: 'DS_RUN', entityId: run.id,
    summary: '取消数字员工运行', detail: { roleId: run.roleId }
  });
  return publicRun(run, false);
}

function retryRun(id, by, companyId) {
  const run = getRun(id);
  if (!run || (companyId !== undefined && (run.companyId || '') !== companyId)) throw httpError(404, 'run_not_found');
  if (run.status !== 'NEEDS_HELP') throw httpError(409, 'run_not_needing_help');
  const idx = (run.steps || []).findIndex(s => s.status !== 'DONE');
  if (idx < 0) { finishRun(run); return publicRun(run, false); }
  const step = run.steps[idx];
  step.status = 'PENDING';
  step.error = '';
  step.jobId = '';          // 旧任务（DEAD/REJECTED）保留作历史，本轮建新任务
  step.result = null;
  step.startedAt = 0;
  step.finishedAt = 0;
  run.status = 'RUNNING';
  run.helpReason = '';
  save(run);
  logOp(by ? { id: String(by), name: String(by), role: '' } : null, {
    action: 'DIGITAL_STAFF', entity: 'DS_RUN', entityId: run.id,
    summary: '重试数字员工运行', detail: { roleId: run.roleId, step: step.key }
  });
  scheduleAdvance(run.id);
  return publicRun(run, false);
}

function listRuns(limit, companyId) {
  let lim = parseInt(limit, 10);
  if (!(lim >= 1)) lim = 30;
  if (lim > 100) lim = 100;
  const all = Object.values(runsColl()).filter(r => r && (companyId === undefined || (r.companyId || '') === companyId));
  const items = all
    .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))
    .slice(0, lim)
    .map(r => publicRun(r, false));
  return { items, total: all.length };
}

/** 需要人处理的两类事项：待放行的对外动作 + 需要帮助的运行。 */
function helpItems(companyId) {
  const approvals = [];
  const failures = [];
  Object.values(runsColl()).filter(r => r && (companyId === undefined || (r.companyId || '') === companyId)).forEach(run => {
    if (!run) return;
    if (run.status === 'WAITING_USER') {
      const step = (run.steps || []).find(s => s.status !== 'DONE');
      const job = step && step.jobId ? agentJobs.getJob(step.jobId) : null;
      if (job && (job.status === 'WAIT_APPROVAL' || job.status === 'APPROVED')) {
        approvals.push({
          runId: run.id, roleId: run.roleId, stepKey: step.key, stepTitle: step.title,
          jobId: job.id, skill: job.skill, status: job.status,
          params: job.params, createdAt: job.createdAt
        });
      }
    } else if (run.status === 'NEEDS_HELP') {
      const step = (run.steps || []).find(s => s.status === 'FAILED') ||
        (run.steps || []).find(s => s.status !== 'DONE');
      failures.push({
        runId: run.id, roleId: run.roleId,
        stepKey: step ? step.key : '', stepTitle: step ? step.title : '',
        reason: run.helpReason || '', jobId: step ? (step.jobId || '') : ''
      });
    }
  });
  return { approvals, failures };
}

function overview(companyId) {
  const bad = validateRoles();
  const runs = Object.values(runsColl()).filter(r => r && (companyId === undefined || (r.companyId || '') === companyId));
  const roles = ROLES.map(role => {
    const roleRuns = runs.filter(r => r.roleId === role.id)
      .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
    const active = roleRuns.find(r => ACTIVE_RUN.has(r.status)) || null;
    // 卡片兜底展示最近一次运行（无论终态如何），失败的运行才不会从卡片上消失。
    const last = roleRuns[0] || null;
    return {
      id: role.id, name: role.name, icon: role.icon, desc: role.desc,
      steps: role.steps.map(s => ({ key: s.key, title: s.title, kind: s.kind, skill: s.kind === 'job' ? s.skill : '' })),
      activeRun: publicRun(active, false),
      lastRun: publicRun(last, false)
    };
  });
  const counts = { active: 0, waitingUser: 0, needsHelp: 0, done: 0 };
  runs.forEach(r => {
    if (r.status === 'RUNNING') counts.active++;
    else if (r.status === 'WAITING_USER') counts.waitingUser++;
    else if (r.status === 'NEEDS_HELP') counts.needsHelp++;
    else if (r.status === 'DONE') counts.done++;
  });
  return {
    generatedAt: Date.now(),
    roles, counts,
    help: helpItems(companyId),
    configIssues: bad
  };
}

/**
 * 启动恢复：进程重启后把未完结的运行接上。
 *   · 孤儿 RUNNING（本引擎回写中断）→ 解绑、取消旧任务、自动继续；
 *   · 其余状态按任务真实状态对账（SUCCEEDED 继续 / WAIT_APPROVAL 等人 / 失败求助）；
 *   · task 步骤被打断 → 回 PENDING 重跑（只读任务，重跑无副作用）。
 * 由 routes 装配时调用一次；异常只告警，绝不影响服务启动。
 */
function resumeInterrupted() {
  const runs = Object.values(runsColl()).filter(r => r && !FINAL_RUN.has(r.status));
  runs.forEach(run => {
    try {
      const role = getRole(run.roleId);
      if (!role) { run.status = 'NEEDS_HELP'; run.helpReason = '岗位定义缺失：' + run.roleId; save(run); return; }
      const idx = (run.steps || []).findIndex(s => s.status !== 'DONE');
      if (idx < 0) { finishRun(run); return; }
      run.current = idx;
      const step = run.steps[idx];
      const def = role.steps[idx];
      if (def && def.kind === 'job' && step.jobId) {
        const job = agentJobs.getJob(step.jobId);
        if (!job) { step.jobId = ''; step.status = 'PENDING'; save(run); scheduleAdvance(run.id); return; }
        if (job.status === 'RUNNING' && job.workerId === ENGINE) {
          step.jobId = ''; step.status = 'PENDING'; save(run);
          try { agentJobs.cancelJob(job.id, 'digital-staff-recovery'); } catch (e) { /* ignore */ }
          run.helpReason = '服务重启中断，已自动继续';
          save(run);
          scheduleAdvance(run.id);
          return;
        }
        applyJobState(run, step, job);
        if (step.status === 'DONE') scheduleAdvance(run.id);
        return;
      }
      if (step.status === 'RUNNING' || step.status === 'PENDING') {
        step.status = 'PENDING';
        save(run);
        scheduleAdvance(run.id);
      }
      // FAILED → 保持 NEEDS_HELP 等人点重试；WAIT_APPROVAL → 保持等人放行
    } catch (e) {
      console.warn('[digital-staff] 启动恢复失败（忽略）：' + String((e && e.message) || e));
    }
  });
}

module.exports = {
  ROLES, listRoles: () => ROLES.map(r => ({ id: r.id, name: r.name, icon: r.icon, desc: r.desc, steps: r.steps.map(s => ({ key: s.key, title: s.title, kind: s.kind, skill: s.kind === 'job' ? s.skill : '' })) })),
  validateRoles,
  startRun, cancelRun, retryRun, listRuns, getRun, helpItems, overview,
  resumeInterrupted, publicRun,
  __testables: { advance, applyJobState, executeJob, onJobChanged, runsColl }
};
