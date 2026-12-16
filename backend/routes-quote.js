// 第六期 · 报价专业化与转单（site-spec-p6-delta-quote-pro）
// 端点：POST /api/quotes/:qid/convert-to-order（一键转订单预填）、GET /api/quotes/history（引用历史报价）
// 注：PUT /api/projects/:pid/quotes/:qid 与 generate 在 server.js 内扩展（沿用 projectGuard）。
const { data, persist, newId, genShareCode } = require('./store');
const auth = require('./auth');
const { authUser, requireMain, requireAdmin, adminOnly } = auth;
const numbering = require('./numbering');
const { httpError, logOp, requireModule, canAccessProject } = require('./notify');
// 2026-12-15：引入 canAccessProject 统一判据（#9：owner 已注销时旧判据整条跳过，
// 任意人猜到报价 id 可跨公司克隆订单）；历史报价也改走同一判据（#16）。

// 分享码统一走 store.genShareCode()。旧实现是「时间戳 + Math.random」取后 8 位——
// 时间戳部分可预测，等于白送攻击者一段搜索空间；现在改为全随机。

// 老报价数据缺新字段时按默认补齐（P0-4 向后兼容）
function normItem(q) {
  q = q || {};
  const amt = Number(q.amount) || 0;
  const unitPrice = q.unitPrice !== undefined && q.unitPrice !== '' ? Number(q.unitPrice) : amt;
  const ratioPct = q.ratioPct !== undefined && q.ratioPct !== '' ? Number(q.ratioPct) : 100;
  let billing = Math.round(unitPrice * ratioPct / 100 * 100) / 100;
  const minA = q.minAmount !== undefined && q.minAmount !== '' ? Number(q.minAmount) : null;
  const maxA = q.maxAmount !== undefined && q.maxAmount !== '' ? Number(q.maxAmount) : null;
  if (minA !== null && billing < minA) billing = minA;
  if (maxA !== null && billing > maxA) billing = maxA;
  return {
    id: q.id, label: q.label || q.key || '', amount: amt,
    containerType: q.containerType || '', unitPrice, ratioPct,
    minAmount: minA, maxAmount: maxA, currency: q.currency || 'CNY',
    billingAmount: billing, note: q.note || '', source: q.source || ''
  };
}

function register(app) {
  // 克隆报价为新订单：以该报价所属订单为蓝本，整单克隆（项目/成员/步骤/干系人/运单/全部报价条目），
  // 所有信息一并带入新订单；步骤状态重置为 TODO，由用户重新推进。返回新订单 pid 供前端直接跳转。
  app.post('/api/quotes/:qid/convert-to-order', authUser, requireModule('orders'), (req, res) => {
    try {
      const u = req.user;
      const q = data.quotes[req.params.qid];
      if (!q || q.deleted) throw httpError(404, 'quote_not_found');
      const src = data.projects[q.projectId];
      if (!src || src.deleted) throw httpError(404, 'project_not_found');
      // P1-7 公司隔离（2026-12-15 加固）：能确定源订单属于「别的」公司时挡下，防猜到 qid 跨公司克隆。
      // 原判据 `srcOwner && srcOwner.companyId && u.companyId`：只要 owner 用户记录不存在
      // （用户注销走硬删 delete data.users[id]，routes-system.js:146-158）隔离就整条跳过，
      // 任何人猜到报价 id 即可把他司项目克隆走。改用 notify.canAccessProject 统一判据，
      // 该判据对「取不到归属」同样拒绝（fail-closed）。
      if (!canAccessProject(u, src.id)) throw httpError(404, 'project_not_found');
      const now = Date.now();
      const pid = newId('prj');
      // 克隆单命名：源名 + 「（克隆）」；若已存在同名克隆则追加序号（克隆多次也不重名，便于列表区分）
      const owned = new Set(Object.values(data.projects).filter(p => !p.deleted && p.ownerId === u.id).map(p => p.name));
      let cloneName = src.name + '（克隆）';
      if (owned.has(cloneName)) {
        let n = 2;
        while (owned.has(src.name + '（克隆' + n + '）')) n++;
        cloneName = src.name + '（克隆' + n + '）';
      }
      // 项目主记录（当前用户为拥有者，分享码重新生成）
      data.projects[pid] = {
        id: pid, name: cloneName, customerName: src.customerName || '',
        ownerId: u.id, shareCode: genShareCode(), shareCodeExpiresAt: now + 90 * 24 * 3600 * 1000, shareCodeRevokedAt: 0, createdAt: now, updatedAt: now,
        deleted: false, serviceTypes: (src.serviceTypes || []).slice(),
        stage: 'ORDER'   // 克隆语义即转正式订单：源若为 QUOTE 询价草稿，显式落 ORDER，防被白名单过滤漏单
      };
      // 成员：当前用户为 OWNER，其余成员（客户/车队/报关行等）一并克隆
      const mem0 = newId('mem');
      data.members[mem0] = { id: mem0, userId: u.id, projectId: pid, roleInProject: 'OWNER', joinedAt: now, deleted: false };
      Object.values(data.members).forEach(m => {
        if (m.projectId === src.id && !m.deleted && m.userId !== u.id) {
          const mid = newId('mem');
          data.members[mid] = { id: mid, userId: m.userId, projectId: pid, roleInProject: m.roleInProject, joinedAt: now, deleted: false };
        }
      });
      // 步骤：克隆来源步骤的 key/title/stepIndex，状态重置为 TODO
      Object.values(data.steps).filter(s => s.projectId === src.id && !s.deleted).forEach(s => {
        const sid = newId('stp');
        data.steps[sid] = {
          id: sid, projectId: pid, stepIndex: s.stepIndex, key: s.key, title: s.title,
          status: 'TODO', note: '', generatedDoc: '', updatedAt: now, deleted: false
        };
      });
      // 干系人：整组克隆
      Object.values(data.stakeholders).filter(st => st.projectId === src.id && !st.deleted).forEach(st => {
        const nid = newId('stk');
        data.stakeholders[nid] = Object.assign({}, st, { id: nid, projectId: pid, createdAt: now, updatedAt: now, deleted: false });
      });
      // 运单：整份接单信息克隆（boxes 深拷贝，避免与源订单共享数组引用）
      const sSrc = data.shipments[src.id];
      if (sSrc && !sSrc.deleted) {
        const ns = Object.assign({}, sSrc, { projectId: pid, createdAt: now, updatedAt: now, deleted: false });
        if (Array.isArray(ns.boxes)) ns.boxes = ns.boxes.map(b => Object.assign({}, b));
        data.shipments[pid] = ns;
      }
      // 报价：全部报价条目克隆（新 id，归属新项目）
      Object.values(data.quotes).filter(x => x.projectId === src.id && !x.deleted).forEach(x => {
        const nid = newId('qte');
        // 2026-12-15：克隆时必须清掉「已开账单」标记。fin.js:99 用 billedBillId 排除已开票报价，
        // 源报价若开过账单，克隆件会带着 billedBillId 进新订单 → 新订单生成应收账单时
        // 全部被排除 → 409 no_quotes/all_billed，**新订单永远开不出账单**（应收链路断）。
        // invoiceNos 等单据级字段同理，不随报价克隆。
        const cq = Object.assign({}, x, { id: nid, projectId: pid, updatedAt: now, deleted: false });
        delete cq.billedBillId;
        if (Array.isArray(cq.invoiceNos)) cq.invoiceNos = [];
        data.quotes[nid] = cq;
      });
      // 编号（ORDER 规则启用时自动取号）
      // 2026-12-14 修复：原空 catch 吞掉编号失败，订单会静默缺 orderNo 而无人知晓。
      // 编号规则缺失/冲突时订单仍建（不阻断业务），但必须写日志告警，不能静默。
      try { const r = numbering.next('ORDER'); if (r && r.docNo) data.projects[pid].orderNo = r.docNo; }
      catch (e) {
        console.error('[quote] ORDER 编号生成失败（订单 ' + pid + ' 将无单号）：' + ((e && e.message) || e));
        try {
          logOp(u, { action: 'WARNING', entity: 'PROJECT', entityId: pid, projectId: pid,
            summary: '克隆订单编号生成失败，订单将无单号：' + ((e && e.message) || e) });
          persist();  // 2026-12-15：警告日志同样要落盘（#11）
        } catch (e2) { /* 日志失败不阻断建单 */ }
      }
      persist();
      if (global.__broadcast) global.__broadcast(pid, { type: 'changed', projectId: pid, at: now });
      logOp(u, { action: 'CONVERT', entity: 'QUOTE', entityId: q.id, summary: '克隆报价为新订单 ' + (data.projects[pid].orderNo || data.projects[pid].name) });
      res.json({ pid, orderNo: data.projects[pid].orderNo || '', project: data.projects[pid] });
    } catch (e) { fail(res, e); }
  });

  // 引用历史报价：按客户名（customerId 兼容传客户名）筛选本公司可访问项目的报价，返回最近 50 条
  app.get('/api/quotes/history', authUser, requireModule('orders'), (req, res) => {
    try {
      const u = req.user;
      const q = req.query || {};
      const cust = String(q.customerName || q.customerId || '').trim();
      const myPids = new Set();
      Object.values(data.projects || {}).forEach(p => {
        if (p.deleted) return;
        // P1-7 公司隔离（2026-12-15 加固 #16）：统一走 canAccessProject，
        // 顺带把 dataScope='OWN' 的越界项目也挡掉；原判据在 owner 已注销时整条跳过，
        // 等于没有任何隔离。取不到可见集时 canAccessProject 逐条回退到成员判定，
        // 保持与全系统同一口径。
        if (!canAccessProject(u, p.id)) return;
        if (cust && (p.customerName || '').indexOf(cust) < 0) return;
        myPids.add(p.id);
      });
      let list = Object.values(data.quotes || {})
        .filter(x => x && !x.deleted && myPids.has(x.projectId))
        .map(x => {
          const pj = data.projects[x.projectId] || {};
          const ni = normItem(x);
          return {
            id: x.id, projectId: x.projectId, orderNo: pj.orderNo || '', customerName: pj.customerName || '',
            label: ni.label, billingAmount: ni.billingAmount, currency: ni.currency, updatedAt: x.updatedAt || 0
          };
        })
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
        .slice(0, 50);
      res.json({ quotes: list });
    } catch (e) { fail(res, e); }
  });

  console.log('[routes] 第六期报价专业化路由已注册（convert-to-order + history，共 2 个端点）');
}

function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.extra) Object.assign(body, e.extra);
  res.status((e && e.status) || 500).json(body);
}
module.exports = register;
