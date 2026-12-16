const { authUser, requireMain, requireAdmin, adminOnly } = require('./auth');
// 第六期 · 待办与审核流（site-spec-p6-delta-todo-approval）
// 公开：无；登录通道：/api/todos(CRUD)、/api/approvals(发起/处理)、/api/approval-flows(主账户配置)
//
// 依赖单向：store ← notify ← routes-todo；不反向、不引第三方。
const { data, persist, newId } = require('./store');
const { httpError, logOp } = require('./notify');

// ================= 鉴权中间件（本地实现，模式同 routes-files.js）=================
/** 仅主账户 */

// ================= 工具 =================
function todayStr() { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
/** 审核通过后按 flow 改关联单据状态（如 ORDER DRAFT→BOOKED）。实体不存在则留痕告警，不报错。 */
// 键名必须与 store.js 的集合一一对应：核销单是 writeOffs（大写 O）、往来单位是 contacts。
// 历史缺陷：曾写成 'writeoffs'/'customers'，WRITEOFF/CUSTOM 审核通过后静默不生效。
const REF_COLLECTIONS = { ORDER: 'projects', BILL: 'bills', WRITEOFF: 'writeOffs', CONTRACT: 'contracts', CUSTOM: 'contacts' };
// P0-3 修复：各集合状态字段名不同——projects 用 statusKey（+statusAt），bills/writeOffs/contracts 用 status。
// 曾对所有类型统一写 ent.status，导致 ORDER 审核通过后订单状态纹丝不动（写了没人读的字段、还不报错）。
const REF_STATUS_FIELD = { ORDER: 'statusKey', BILL: 'status', WRITEOFF: 'status', CONTRACT: 'status', CUSTOM: 'status' };
// 2026-12-15：relatedType 收口为枚举。原实现前端 <select> 存的是中文标签（订单/单证/账单/其他），
// 后端却写死默认值 'NONE' 并注释为枚举语义，前后端各用一套词表 —— 任何按枚举分支的代码都读不懂，
// 且编辑入口拿不回中文值时还会写空回 'NONE' 把已有关联冲掉。现在写入口统一归一：
// 已知中文标签 → 英文枚举，未知 → NONE（保持原默认值语义）。
const REL_TYPE_MAP = { '订单': 'ORDER', '单证': 'DOCUMENT', '账单': 'BILL', '其他': 'OTHER' };
const REL_TYPES = ['NONE', 'ORDER', 'DOCUMENT', 'BILL', 'WRITEOFF', 'CONTRACT', 'CUSTOM', 'OTHER'];
function relType(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return 'NONE';
  if (REL_TYPE_MAP[s]) return REL_TYPE_MAP[s];
  const up = s.toUpperCase();
  return REL_TYPES.indexOf(up) >= 0 ? up : 'NONE';
}
/**
 * 关联实体所属公司（2026-12-15 跨租户修复用）。
 * bills/writeOffs/contracts/contacts 自带 companyId；projects 只有 ownerId，
 * 要顺着 owner 取公司，否则 ORDER 类审批的公司校验永远拿不到值。
 */
function entCompany(ent, refType) {
  if (!ent) return '';
  if (ent.companyId) return String(ent.companyId);
  if (refType === 'ORDER') {
    const o = data.users[ent.ownerId];
    return o && o.companyId ? String(o.companyId) : '';
  }
  return '';
}
function applyApprovalStatus(approval) {
  const flow = data.approvalFlows[approval.flowId];
  if (!flow) return;
  const col = REF_COLLECTIONS[approval.refType];
  const ent = col && data[col] && data[col][approval.refId];
  if (ent) {
    const field = REF_STATUS_FIELD[approval.refType] || 'status';
    // 2026-12-15：回写前补两道校验（原实现一道都没有）——
    // (a) 归属公司必须一致：审批单在 A 公司发起，refId 却可指向 B 公司的订单/账单，
    //     审批一通过就直接改写他司单据状态（跨租户写）；
    // (b) 当前状态必须仍等于流程声明的 fromStatus：否则把已流转过的单据硬改回去，
    //     绕开 status.js 的状态机（CREATED→QUOTED→…）与状态变更日志。
    // 两处任一不符都只告警不回写——审批记录本身保留，便于人工发现。
    const ac = String(approval.companyId || '');
    const ec = entCompany(ent, approval.refType);
    if (ac && ec && ac !== ec) {
      console.warn('[approval] 关联实体归属公司不一致，拒绝回写状态：', approval.refType, approval.refId);
      return;
    }
    const from = String(flow.fromStatus || approval.fromStatus || '').trim();
    const cur = String(ent[field] == null ? '' : ent[field]);
    if (from && cur && cur !== from) {
      console.warn('[approval] 关联实体当前状态与流程 fromStatus 不符，拒绝回写：',
        approval.refType, approval.refId, '当前=' + cur, '期望=' + from);
      return;
    }
    ent[field] = flow.toStatus;
    if (approval.refType === 'ORDER') ent.statusAt = Date.now();
    persist();
  }
  else console.warn('[approval] 审核通过但关联实体不存在，状态未回写：', approval.refType, approval.refId);
}

// ================= 端点 =================
function register(app) {
  // ---------- 待办 ----------
  // 我的待办列表（主账户看公司全部，子账户看本人）；done/from/to 筛选
  app.get('/api/todos', authUser, (req, res) => {
    try {
      const u = req.user;
      let list = Object.values(data.todos || {}).filter(t => t && !t.deleted && t.companyId === u.companyId);
      if (!u.isMain) list = list.filter(t => t.ownerId === u.id);
      const q = req.query || {};
      if (q.done === '0' || q.done === '1') { const d = q.done === '1'; list = list.filter(t => !!t.done === d); }
      if (q.from) list = list.filter(t => (t.dueDate || '') >= q.from);
      if (q.to) list = list.filter(t => (t.dueDate || '') <= q.to);
      list.sort((a, b) => ((a.dueDate || '9999')).localeCompare(b.dueDate || '9999') || (a.createdAt || 0) - (b.createdAt || 0));
      res.json({ todos: list });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/todos', authUser, (req, res) => {
    try {
      const u = req.user;
      const b = req.body || {};
      const title = String(b.title || '').trim();
      if (!title) throw httpError(400, 'missing_title');
      const due = b.dueDate ? String(b.dueDate).slice(0, 10) : '';
      const id = newId('tdo');
      const now = Date.now();
      data.todos[id] = {
        id, companyId: u.companyId, ownerId: u.id,
        title, relatedType: relType(b.relatedType), relatedId: String(b.relatedId || '').trim(),
        relatedName: String(b.relatedName || '').trim().slice(0, 50),
        dueDate: due, done: false, doneAt: 0, createdAt: now
      };
      persist();
      logOp(u, { action: 'CREATE', entity: 'TODO', entityId: id, summary: '新建待办 ' + title });
      persist();
      res.json({ todo: data.todos[id] });
    } catch (e) { fail(res, e); }
  });

  app.put('/api/todos/:id', authUser, (req, res) => {
    try {
      const u = req.user;
      const t = data.todos[req.params.id];
      if (!t || t.deleted || t.companyId !== u.companyId) throw httpError(404, 'not_found');
      if (!u.isMain && t.ownerId !== u.id) throw httpError(403, 'forbidden');
      const b = req.body || {};
      if (b.title !== undefined) t.title = String(b.title).trim().slice(0, 200) || t.title;
      if (b.relatedType !== undefined) t.relatedType = relType(b.relatedType);
      if (b.relatedId !== undefined) t.relatedId = String(b.relatedId || '').trim();
      if (b.relatedName !== undefined) t.relatedName = String(b.relatedName || '').trim().slice(0, 50);
      if (b.dueDate !== undefined) t.dueDate = b.dueDate ? String(b.dueDate).slice(0, 10) : '';
      if (b.done !== undefined) { t.done = !!b.done; t.doneAt = t.done ? Date.now() : 0; }
      t.updatedAt = Date.now();
      persist();
      res.json({ todo: t });
    } catch (e) { fail(res, e); }
  });

  app.delete('/api/todos/:id', authUser, (req, res) => {
    try {
      const u = req.user;
      const t = data.todos[req.params.id];
      if (!t || t.deleted || t.companyId !== u.companyId) throw httpError(404, 'not_found');
      if (!u.isMain && t.ownerId !== u.id) throw httpError(403, 'forbidden');
      t.deleted = true;
      persist();
      logOp(u, { action: 'DELETE', entity: 'TODO', entityId: t.id, summary: '删除待办 ' + (t.title || '') });
      persist();
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  // ---------- 审核流 ----------
  app.get('/api/approvals', authUser, (req, res) => {
    try {
      const u = req.user;
      let list = Object.values(data.approvals || {}).filter(a => a && a.companyId === u.companyId);
      if (!u.isMain) list = list.filter(a => a.applicantId === u.id);
      const q = req.query || {};
      if (q.status) list = list.filter(a => a.status === q.status);
      list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      res.json({ approvals: list });
    } catch (e) { fail(res, e); }
  });

  // 发起审核：需指定一条已启用且 applyTo 匹配的审核流
  app.post('/api/approvals', authUser, (req, res) => {
    try {
      const u = req.user;
      const b = req.body || {};
      const flow = data.approvalFlows[b.flowId];
      if (!flow || flow.companyId !== u.companyId) throw httpError(404, 'flow_not_found');
      if (!flow.enabled) throw httpError(400, 'flow_disabled');
      const refType = String(b.refType || flow.applyTo).toUpperCase();
      if (refType !== flow.applyTo) throw httpError(400, 'ref_type_mismatch');
      const refId = String(b.refId || '').trim();
      if (!refId) throw httpError(400, 'missing_ref');
      const id = newId('apr');
      const now = Date.now();
      data.approvals[id] = {
        id, companyId: u.companyId, flowId: flow.id, type: flow.name,
        refType, refId: refId, title: String(b.title || flow.name).trim().slice(0, 200),
        fromStatus: flow.fromStatus, toStatus: flow.toStatus,
        applicantId: u.id, status: 'PENDING', resultNote: '', reviewerId: '', reviewedAt: 0, createdAt: now
      };
      persist();
      logOp(u, { action: 'CREATE', entity: 'APPROVAL', entityId: id, summary: '发起审核 ' + (data.approvals[id].title || '') });
      persist();
      res.json({ approval: data.approvals[id] });
    } catch (e) { fail(res, e); }
  });

  // 处理审核：APPROVED/REJECTED（仅主账户）；通过后按 flow 改关联单据状态
  app.put('/api/approvals/:id', authUser, requireMain, (req, res) => {
    try {
      const u = req.user;
      const a = data.approvals[req.params.id];
      if (!a || a.companyId !== u.companyId) throw httpError(404, 'not_found');
      if (a.status !== 'PENDING') throw httpError(409, 'already_processed');
      const b = req.body || {};
      const action = String(b.action || '').toUpperCase();
      if (action !== 'APPROVED' && action !== 'REJECTED') throw httpError(400, 'bad_action');
      a.status = action;
      a.resultNote = String(b.note || '').trim().slice(0, 300);
      a.reviewerId = u.id;
      a.reviewedAt = Date.now();
      if (action === 'APPROVED') applyApprovalStatus(a);
      persist();
      logOp(u, { action: action, entity: 'APPROVAL', entityId: a.id, summary: (action === 'APPROVED' ? '通过审核 ' : '驳回审核 ') + (a.title || '') });
      persist();
      res.json({ approval: a });
    } catch (e) { fail(res, e); }
  });

  // ---------- 审核流配置（主账户）----------
  app.get('/api/approval-flows', authUser, (req, res) => {
    try {
      const u = req.user;
      const list = Object.values(data.approvalFlows || {})
        .filter(f => f && f.companyId === u.companyId)
        .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      res.json({ flows: list });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/approval-flows', authUser, requireMain, (req, res) => {
    try {
      const u = req.user;
      const b = req.body || {};
      const name = String(b.name || '').trim();
      const applyTo = String(b.applyTo || '').toUpperCase();
      if (!name) throw httpError(400, 'missing_name');
      if (!['ORDER', 'BILL', 'WRITEOFF', 'CONTRACT', 'CUSTOM'].includes(applyTo)) throw httpError(400, 'bad_apply_to');
      const id = newId('afl');
      const now = Date.now();
      data.approvalFlows[id] = {
        id, companyId: u.companyId, name, applyTo,
        fromStatus: String(b.fromStatus || '').trim().slice(0, 30),
        toStatus: String(b.toStatus || '').trim().slice(0, 30),
        enabled: b.enabled !== false
      };
      persist();
      logOp(u, { action: 'CREATE', entity: 'APPROVAL_FLOW', entityId: id, summary: '新建审核流 ' + name });
      persist();
      res.json({ flow: data.approvalFlows[id] });
    } catch (e) { fail(res, e); }
  });

  app.put('/api/approval-flows/:id', authUser, requireMain, (req, res) => {
    try {
      const u = req.user;
      const f = data.approvalFlows[req.params.id];
      if (!f || f.companyId !== u.companyId) throw httpError(404, 'not_found');
      const b = req.body || {};
      if (b.name !== undefined) f.name = String(b.name).trim().slice(0, 50) || f.name;
      if (b.applyTo !== undefined) { const a = String(b.applyTo).toUpperCase(); if (['ORDER', 'BILL', 'WRITEOFF', 'CONTRACT', 'CUSTOM'].includes(a)) f.applyTo = a; }
      if (b.fromStatus !== undefined) f.fromStatus = String(b.fromStatus || '').trim().slice(0, 30);
      if (b.toStatus !== undefined) f.toStatus = String(b.toStatus || '').trim().slice(0, 30);
      if (b.enabled !== undefined) f.enabled = !!b.enabled;
      f.updatedAt = Date.now();
      persist();
      res.json({ flow: f });
    } catch (e) { fail(res, e); }
  });

  app.delete('/api/approval-flows/:id', authUser, requireMain, (req, res) => {
    try {
      const u = req.user;
      const f = data.approvalFlows[req.params.id];
      if (!f || f.companyId !== u.companyId) throw httpError(404, 'not_found');
      // 2026-12-15：删除前先清掉悬挂的 PENDING 审批。原实现硬删流程后，
      // 仍有 PENDING 的审批单永久卡死（applyApprovalStatus 取不到 flow 直接 return，
      // 既无状态回写也无提示），申请人无从得知。改为置为 CANCELLED 并保留记录供审计。
      let orphaned = 0;
      Object.values(data.approvals || {}).forEach(a => {
        if (a && a.flowId === f.id && a.status === 'PENDING') {
          a.status = 'CANCELLED'; a.reviewedAt = Date.now();
          a.resultNote = '审核流已删除，审批自动取消';
          orphaned++;
        }
      });
      if (orphaned) console.warn('[approval] 删除审核流时取消 ' + orphaned + ' 条 PENDING 审批：' + (f.name || f.id));
      delete data.approvalFlows[f.id];
      persist();
      logOp(u, { action: 'DELETE', entity: 'APPROVAL_FLOW', entityId: f.id, summary: '删除审核流 ' + (f.name || '') });
      persist();
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  console.log('[routes] 第六期待办/审核流路由已注册（/api/todos 4 + /api/approvals 3 + /api/approval-flows 4，共 11 个端点）');
}

function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.extra) Object.assign(body, e.extra);
  res.status((e && e.status) || 500).json(body);
}

module.exports = register;
