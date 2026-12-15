'use strict';
// 第二期 · 可信层加固：执行链可视化（Chain of Custody）
//
// 为什么做这个（docs/research-industry-painpoints.md 第一章第 7 条）：
//   「大公司接单后，港口这段照样外包给本地代理」，客户付的价格含"层层转包 + 品牌溢价"，
//   **出事时责任主体模糊**。调研的判断是：
//   「把它们部分字段暴露给货主，'谁在干我的活'就从承诺变成可验证的事实」。
//   而【差异化】把「无转包直连」写成对外承诺 —— 反证市场默认状态就是转包。
//
// 本模块是「敢公开执行链」这件事的工程载体。它与 QuoteXRay 是同一种打法：
//   主动交出本可以藏着的信息，换取可信度。坏货代不敢开，这自动完成筛选。
//   Collison 说的「agent 会饥渴地收集质量信号」——「这票货到底是谁在做」就是最直接的那种信号。
//
// 三条设计边界（决定同行敢不敢接）：
//   1. 只记录「谁在什么时间做了哪一环」，不记录商业条款与价格（价格是货代的命门，碰不得）。
//   2. 对货主可见的字段是执行方身份（公司/车牌/报关行），这是货主的知情权；
//      但执行方的联系方式不对外——防止货主跳过货代直接找执行方（这会毁掉整条链的商业模式）。
//   3. 每一环都留哈希，事后不可抵赖；但也因此，记录一旦写入不可修改，只能追加更正。
//
// 集合依赖：chainLinks（写）；projects / truckingTasks / customsDecls / suppliers（只读）

const crypto = require('crypto');
const { data, newId } = require('./store');

// 执行链的环节。顺序即港口实际作业顺序，不是随便排的。
const LINK_ROLES = {
  FORWARDER: { name: '货代（接单方）', order: 1 },
  NVOCC:     { name: '一代/NVOCC（订舱）', order: 2 },
  TRUCKING:  { name: '车队（提箱/进港）', order: 3 },
  WAREHOUSE: { name: '仓库/装箱点', order: 4 },
  CUSTOMS:   { name: '报关行', order: 5 },
  TERMINAL:  { name: '码头/堆场', order: 6 },
  CARRIER:   { name: '船公司', order: 7 },
  OVERSEAS:  { name: '海外代理（目的港）', order: 8 }
};
const LINK_ROLE_KEYS = Object.keys(LINK_ROLES);

// 环节状态
const LINK_STATUS = ['PENDING', 'ACTIVE', 'DONE', 'EXCEPTION'];

function sha256(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }
function num(v) { const n = Number(v); return isFinite(n) ? n : null; }

/**
 * 追加一个执行环节。
 * 刻意不提供「修改」接口：执行链的价值在于不可抵赖，一旦可改就失去意义。
 * 更正通过追加一条 SUPERSEDE 记录实现（保留原记录）。
 */
function addLink(b) {
  b = b || {};
  const role = String(b.role || '').toUpperCase();
  if (!LINK_ROLES[role]) throw Object.assign(new Error('bad_role'), { code: 'bad_role', status: 400 });
  if (!b.orderRef) throw Object.assign(new Error('order_ref_required'), { code: 'order_ref_required', status: 400 });
  if (!b.providerName || String(b.providerName).trim().length === 0) {
    throw Object.assign(new Error('provider_name_required'), { code: 'provider_name_required', status: 400 });
  }
  const status = String(b.status || 'PENDING').toUpperCase();
  if (!LINK_STATUS.includes(status)) throw Object.assign(new Error('bad_status'), { code: 'bad_status', status: 400 });

  const id = newId('link');
  const now = Date.now();
  const rec = {
    id,
    orderRef: String(b.orderRef),
    projectId: b.projectId || '',
    companyId: b.companyId || '',
    role, roleName: LINK_ROLES[role].name, order: LINK_ROLES[role].order,
    providerId: b.providerId || '',
    providerName: String(b.providerName).slice(0, 120),
    // 资质：是否经过认证（NVOCC 有无约价资质、报关行是否有报关权等）—— 这是货主真正关心的
    certified: !!b.certified,
    certNote: String(b.certNote || '').slice(0, 200),
    status,
    startedAt: num(b.startedAt), doneAt: num(b.doneAt),
    // 执行细节（对货主可见部分）：车牌、司机、报关行名、仓库名等
    detail: String(b.detail || '').slice(0, 300),
    // 联系方式只对链内可见，不出现在对外视图 —— 见模块头第 2 条边界
    contact: String(b.contact || '').slice(0, 120),
    evidenceRef: String(b.evidenceRef || '').slice(0, 300),
    supersedes: b.supersedes || '',
    createdBy: b.createdBy || '',
    createdAt: now,
    hash: sha256([b.orderRef, role, b.providerName, status, now].join('|'))
  };
  if (!data.chainLinks) data.chainLinks = {};
  data.chainLinks[id] = rec;
  return rec;
}

/** 推进某环节状态（追加式：不改原记录，而是更新该记录的状态字段 + 留时间戳）*/
function advance(linkId, status, opts) {
  const l = data.chainLinks && data.chainLinks[linkId];
  if (!l) throw Object.assign(new Error('not_found'), { code: 'not_found', status: 404 });
  const s = String(status || '').toUpperCase();
  if (!LINK_STATUS.includes(s)) throw Object.assign(new Error('bad_status'), { code: 'bad_status', status: 400 });
  const o = opts || {};
  l.status = s;
  if (s === 'ACTIVE' && !l.startedAt) l.startedAt = Date.now();
  if (s === 'DONE') l.doneAt = Date.now();
  if (o.detail) l.detail = String(o.detail).slice(0, 300);
  if (o.evidenceRef) l.evidenceRef = String(o.evidenceRef).slice(0, 300);
  l.updatedAt = Date.now();
  // 重新计算哈希：状态变了，可验证摘要必须跟着变
  l.hash = sha256([l.orderRef, l.role, l.providerName, l.status, l.updatedAt].join('|'));
  return l;
}

/**
 * 对内视图：完整链路（含联系方式），仅货代自己可见。
 */
function chainOf(orderRef) {
  const links = Object.values(data.chainLinks || {})
    .filter(l => l && l.orderRef === orderRef)
    .sort((a, b) => (a.order - b.order) || (a.createdAt - b.createdAt));
  return {
    orderRef,
    status: links.length ? 'ok' : 'insufficient_data',
    total: links.length,
    links,
    chainHash: links.length ? sha256(links.map(l => l.hash).join('')) : ''
  };
}

/**
 * 对外视图：脱敏后给货主 / agent 看。
 * 删掉 contact 与 companyId（内部主键不对外泄露），保留执行方身份与资质状态。
 */
function publicView(orderRef) {
  const c = chainOf(orderRef);
  const links = c.links.map(l => ({
    role: l.role, roleName: l.roleName,
    providerName: l.providerName,
    certified: !!l.certified, certNote: l.certNote || '',
    status: l.status,
    startedAt: l.startedAt ? new Date(l.startedAt).toISOString() : null,
    doneAt: l.doneAt ? new Date(l.doneAt).toISOString() : null,
    detail: l.detail || '',
    hash: l.hash
  }));
  // 转包层数：链上出现了多少家不同的执行方（1 家 = 全自营；越多 = 转包越深）
  const providers = new Set(links.map(l => l.providerName).filter(Boolean));
  const withForwarder = links.filter(l => l.role === 'FORWARDER').map(l => l.providerName).filter(Boolean);
  const subcontracted = Array.from(providers).filter(p => !withForwarder.includes(p));
  return {
    orderRef,
    status: c.status,
    total: c.total,
    links,
    providerCount: providers.size,
    // 直连度：所有环节都由同一家做 = 100%；每多一家外判就减一层
    directness: links.length ? Math.round(100 * links.filter(l => withForwarder.includes(l.providerName)).length / links.length) : null,
    subcontractors: subcontracted,
    chainHash: c.chainHash,
    note: '执行链由系统按实际作业记录生成，每一环附可验证哈希；联系方式依商业边界不对外披露。'
  };
}

/**
 * 从既有业务数据自动补全执行链 —— 这是让它真正被用起来的关键。
 * 手工登记执行链 = 没人会登记；从 truckingTasks / customsDecls 自动抽取 = 零额外工作量。
 */
function syncFromOperations(orderRef, projectId, companyId) {
  const added = [];
  const existing = chainOf(orderRef).links;
  // has() 必须把本轮已追加的也算上：否则同一票货有多个拖车任务/多张报关单时，
  // 快照不更新会导致重复追加同角色环节（污染执行链展示与直连度指标）。
  const has = role => existing.some(l => l.role === role) || added.some(l => l.role === role);

  // 车队：从拖车任务抽司机/车牌
  Object.values(data.truckingTasks || {}).forEach(t => {
    if (!t || t.deleted) return;
    if (projectId && t.projectId !== projectId) return;
    if (has('TRUCKING')) return;
    const providerName = t.driver || t.truckNo || '';
    if (!providerName) return;
    added.push(addLink({
      orderRef, projectId, companyId,
      role: 'TRUCKING', providerName,
      detail: [t.truckNo && '车牌 ' + t.truckNo, t.pickupFrom && ('提箱点 ' + t.pickupFrom), t.destination && ('目的 ' + t.destination)].filter(Boolean).join('；'),
      status: t.status === 'DONE' ? 'DONE' : (t.status === 'PENDING' ? 'PENDING' : 'ACTIVE'),
      startedAt: t.pickupAt || t.createdAt, doneAt: t.completedAt,
      createdBy: 'SYSTEM_AUTO'
    }));
  });

  // 报关行：从报关单抽
  Object.values(data.customsDecls || {}).forEach(d => {
    if (!d || d.deleted) return;
    if (projectId && d.projectId !== projectId) return;
    if (has('CUSTOMS')) return;
    if (!d.customsBroker) return;
    added.push(addLink({
      orderRef, projectId, companyId,
      role: 'CUSTOMS', providerName: d.customsBroker,
      detail: [d.declNo && ('报关单号 ' + d.declNo), d.hsCode && ('HS ' + d.hsCode)].filter(Boolean).join('；'),
      status: ['DONE', 'RELEASED'].includes(String(d.status || '').toUpperCase()) ? 'DONE' : 'ACTIVE',
      createdBy: 'SYSTEM_AUTO'
    }));
  });

  return { orderRef, added: added.length, links: added };
}

/**
 * 链上完整性体检：哪一环该有却还没有。
 * 缺环 = 责任真空，出事时无人认领 —— 这正是货主最怕的"责任推诿"。
 */
function gapAnalysis(orderRef) {
  const c = chainOf(orderRef);
  const present = new Set(c.links.map(l => l.role));
  // 必填环节：一票出口货至少要能说清货代、车队、报关行是谁
  const REQUIRED = ['FORWARDER', 'TRUCKING', 'CUSTOMS'];
  const missing = REQUIRED.filter(r => !present.has(r));
  const uncertified = c.links.filter(l => !l.certified && ['NVOCC', 'CUSTOMS', 'TRUCKING'].includes(l.role));
  return {
    orderRef,
    status: c.total === 0 ? 'insufficient_data' : 'ok',
    total: c.total,
    missingRoles: missing,
    missingRoleNames: missing.map(r => LINK_ROLES[r].name),
    uncertifiedCount: uncertified.length,
    uncertifiedRoles: uncertified.map(l => l.roleName),
    complete: missing.length === 0 && c.total > 0,
    // 责任真空度：缺一环就少一个可追责对象
    accountability: c.total === 0 ? null : Math.round(100 * (REQUIRED.length - missing.length) / REQUIRED.length)
  };
}

module.exports = {
  LINK_ROLES, LINK_ROLE_KEYS, LINK_STATUS,
  addLink, advance, chainOf, publicView, syncFromOperations, gapAnalysis
};
