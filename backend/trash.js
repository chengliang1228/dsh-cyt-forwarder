// 回收站：让「删除」这件事有退路（2026-10-31 第十八轮）
//
// 为什么要这一层：全系统的删除几乎都是软删（置 deleted = true），数据其实还躺在 data.json 里，
// 但**没有任何一条路径能把它拿回来**。于是对小白操作员来说，「删除」和「永久销毁」是同义词：
//   · 删订单 → 步骤 / 干系人 / 报价 / 运单 / 合同 / 账单 / 发票 / 核销 一并带走；
//   · 删账单 → 一张开出去的应收凭空消失，对账时怎么都拼不上。
// 更糟的是删除弹窗自己写的是「将从云端移除，且同步到所有登录设备」——
// 这句话在事实上成立（各端都看不见了），却让人以为找不回来。
//
// 设计上的三条硬边界（改这里之前请先读完）：
//  1) **回收站自己不能再制造一次不可恢复的删除**。所以不做定时清空、不做容量淘汰——
//     一条记录要么在回收站里，要么被显式恢复。宁可 data.json 长一点，也不引入第二个"删了就没了"的动作。
//  2) **只恢复「当时一起删掉的」**。删除订单是级联的，回收站按批记录子实体；
//     恢复时只还原这一批，不会把更早之前单独删掉的东西一并复活（那才是真正的意外）。
//  3) **恢复要过和删除同一道门禁**。谁删得掉，谁才恢复得了：模块权限 / 项目可见性 / 主账户专属，
//     一处不落。否则回收站就成了权限的旁路。
const { data, persist, newId } = require('./store');
const notify = require('./notify');

/** 实体登记表：type → 数据集合 + 展示名 + 删除所需的权限口径 */
const TYPES = {
  project:      { coll: 'projects',      label: '订单',     module: 'orders' },
  bill:         { coll: 'bills',         label: '账单',     module: 'finance' },
  invoice:      { coll: 'invoices',      label: '发票',     module: 'finance' },
  writeOff:     { coll: 'writeOffs',     label: '核销单',   module: 'finance' },
  document:     { coll: 'documents',     label: '单证',     module: 'documents' },
  claim:        { coll: 'claims',        label: '理赔单',   module: 'claims' },
  truckingTask: { coll: 'truckingTasks', label: '拖车任务', module: 'trucking' },
  customsDecl:  { coll: 'customsDecls',  label: '报关单',   module: 'customs' },
  inquiry:      { coll: 'inquiries',     label: '询价单',   module: 'inquiry' },
  supplier:     { coll: 'suppliers',     label: '供应商',   module: null, mainOnly: true }
};

/** 回收站里每一行要让人一眼认出是哪一条记录（没有单号就退回名称/ID，绝不造号） */
function titleOf(type, rec, fallback) {
  const r = rec || {};
  const t = r.orderNo || r.billNo || r.invoiceNo || r.inquiryNo || r.claimNo || r.taskNo || r.declNo
    || r.refNo || r.name || r.title || r.id || fallback || '';
  return String(t);
}

/**
 * 登记一条删除。约定：调用方先把实体置 deleted = true，再调 mark（顺序反了也能用，
 * 但 children 必须由调用方在级联时逐个 collect，见 collect()）。
 * @returns 回收站记录；类型未登记或实体不存在时返回 null（不抛错——删除本身不该因为回收站失败而失败）。
 */
function mark(type, id, user, opts) {
  const def = TYPES[type];
  if (!def) return null;
  const coll = data[def.coll];
  const rec = coll && coll[id];
  if (!rec) return null;
  const o = opts || {};
  if (!data.trash) data.trash = {};
  const tid = newId('tr');
  const children = Array.isArray(o.children) ? o.children.filter(Boolean) : [];
  const row = {
    id: tid,
    type,
    refId: id,
    title: o.title || titleOf(type, rec, id),
    projectId: o.projectId || rec.projectId || '',
    companyId: user && user.companyId ? user.companyId : '',
    deletedBy: (user && user.id) || '',
    deletedByName: (user && (user.name || user.phone)) || '',
    deletedAt: Date.now(),
    children
  };
  data.trash[tid] = row;
  return row;
}

/**
 * 级联收集器：把「本来活着、这次被删掉」的子实体登记进批次。
 * 已经 deleted 的不收——它属于更早那次删除，不该被这次的恢复带回来。
 */
function collect(list, coll) {
  const out = [];
  (list || []).forEach(x => {
    if (!x || x.deleted) return;
    x.deleted = true;
    x.updatedAt = Date.now();
    out.push({ coll, id: x.id });
  });
  return out;
}

/** 按 key 收集（shipments / contracts 这类以 pid 为主键的集合，没有 id 字段） */
function collectKeyed(obj, key, coll) {
  if (!obj || !obj[key] || obj[key].deleted) return [];
  obj[key].deleted = true;
  obj[key].updatedAt = Date.now();
  return [{ coll, id: key }];
}

/**
 * 恢复权限：与删除同一道口径（模块 / 项目可见性 / 主账户专属），外加跨公司隔离。
 *
 * 这里有一个必须绕开的坑：可见性判据（visibleProjectIds）**默认跳过已删项目**，
 * 所以 `canAccessProject(user, 已删项目)` 恒为 false —— 包括删它的人自己。
 * 照搬删除时的判据，结果就是「谁删的谁都恢复不了」，回收站等于白做。
 * 因此项目已删时改按「删除者本人 / 项目 owner / 主账户」判定，这与删除订单的门禁
 * （ownerId 本人或项目内 OWNER）同强度，而不是把门敞开。
 */
function canRestore(user, row) {
  if (!user || !row) return false;
  const def = TYPES[row.type];
  if (!def) return false;
  if (def.mainOnly && !(user.isMain || require('./auth').isTruePlatformAdmin(user))) return false;
  if (def.module && !notify.hasModule(user, def.module)) return false;
  if (row.companyId && user.companyId && row.companyId !== user.companyId) return false;
  if (row.projectId) {
    const p = data.projects[row.projectId];
    if (p && !p.deleted) {
      if (!notify.canAccessProject(user, row.projectId)) return false;
    } else {
      const owner = p ? p.ownerId : null;
      if (!(row.deletedBy === user.id || (owner && owner === user.id) || user.isMain || require('./auth').isTruePlatformAdmin(user))) return false;
    }
  }
  return true;
}

/** 列表：按权限过滤 + 关键字 + 类型 + 倒序分页 */
function list(user, opts) {
  const o = opts || {};
  let rows = Object.values(data.trash || {});
  rows = rows.filter(r => canRestore(user, r));
  if (o.type) rows = rows.filter(r => r.type === o.type);
  if (o.projectId) rows = rows.filter(r => r.projectId === o.projectId);
  if (o.keyword) {
    const kw = String(o.keyword).toLowerCase();
    rows = rows.filter(r => String(r.title || '').toLowerCase().indexOf(kw) >= 0
      || String(r.refId || '').toLowerCase().indexOf(kw) >= 0);
  }
  rows.sort((a, b) => (b.deletedAt || 0) - (a.deletedAt || 0));
  const total = rows.length;
  const page = Math.max(1, parseInt(o.page, 10) || 1);
  const pageSize = Math.min(200, Math.max(1, parseInt(o.pageSize, 10) || 20));
  return {
    rows: rows.slice((page - 1) * pageSize, page * pageSize).map(r => ({
      id: r.id, type: r.type, typeLabel: (TYPES[r.type] || {}).label || r.type, title: r.title,
      refId: r.refId, projectId: r.projectId || '', deletedAt: r.deletedAt, deletedByName: r.deletedByName,
      cascade: (r.children || []).length
    })),
    total, page, pageSize
  };
}

/**
 * 恢复：先还原子实体，再还原主记录，最后移除回收站条目。
 * 返回 { ok, type, refId, restored }；restored = 实际被还原的记录数（含子实体）。
 * 失败以带 status/code 的 Error 抛出，由路由层转 4xx。
 */
function restore(tid, user) {
  const row = (data.trash || {})[tid];
  if (!row) { const e = new Error('回收站里没有这条记录。'); e.status = 404; e.code = 'trash_not_found'; throw e; }
  if (!canRestore(user, row)) { const e = new Error('你没有恢复这条记录的权限。'); e.status = 403; e.code = 'forbidden'; throw e; }
  let n = 0;
  (row.children || []).forEach(c => {
    const coll = data[c.coll];
    const rec = coll && coll[c.id];
    if (rec && rec.deleted) { rec.deleted = false; rec.updatedAt = Date.now(); n++; }
  });
  const def = TYPES[row.type];
  const rec = def && data[def.coll] && data[def.coll][row.refId];
  if (!rec) { const e = new Error('原记录已不存在，无法恢复。'); e.status = 410; e.code = 'trash_source_gone'; throw e; }
  if (rec.deleted) { rec.deleted = false; rec.updatedAt = Date.now(); n++; }
  else if (!n) { const e = new Error('这条记录已经恢复过了。'); e.status = 409; e.code = 'already_restored'; throw e; }

  // 财务三件套：恢复后必须把账单的已收额/发票号/状态重算一遍。
  // 删除核销时会回退 paidAmount、删除发票时会摘掉发票号，只把记录置回来 = 记录回来了、账上没回来。
  const notes = [];
  if (row.type === 'writeOff' || row.type === 'invoice') {
    const bill = require('./fin').resyncBillAfterRestore(rec.billId);
    if (!bill) notes.push('关联账单已不在（可能随订单一并删除），这条记录已恢复，但账单需单独恢复。');
  }
  // 账单恢复时刻意**不**回收已释放的开单标记：这些报价项可能已经被重新开到别的账单上，
  // 自动回收会把同一批报价同时挂在两张账单下，反而制造重复计价。宁可让人手动确认。
  if (row.type === 'bill') {
    notes.push('报价上的「已开单」标记不会自动回收（避免同一批报价被两张账单同时计入）。如确需重新标记，请在报价里手动处理。');
  }

  delete data.trash[tid];
  persist();
  return { ok: true, type: row.type, typeLabel: (TYPES[row.type] || {}).label || row.type, refId: row.refId, title: row.title, restored: n, notes };
}

module.exports = { TYPES, mark, collect, collectKeyed, list, restore, canRestore, titleOf };
