// 端点组：运输执行 · 拖车装箱 + 报关（P3，方案文档 §3 P3）
// 由 server.js 末尾 require 注入，不改动 server.js 主体。
const { data, persist, newId } = require('./store');
const auth = require('./auth');
const { authUser, requireMain, requireAdmin, adminOnly } = auth;
const notify = require('./notify');
const trash = require('./trash');
const { httpError, logOp } = notify;

// ===== 拖车任务 =====
const TRK_STATUS = ['PENDING', 'DISPATCHED', 'LOADING', 'DONE', 'CANCELLED'];
const TRK_STATUS_NAMES = { PENDING: '待派车', DISPATCHED: '已派车', LOADING: '装箱中', DONE: '已完成', CANCELLED: '已取消' };
const TRK_NEXT = {
  PENDING: ['DISPATCHED', 'CANCELLED'],
  DISPATCHED: ['LOADING', 'CANCELLED'],
  LOADING: ['DONE'],
  DONE: [],
  CANCELLED: []
};

// ===== 报关单 =====
const DEC_STATUS = ['DRAFT', 'SUBMITTED', 'RELEASED', 'REJECTED'];
const DEC_STATUS_NAMES = { DRAFT: '草稿', SUBMITTED: '已申报', RELEASED: '已放行', REJECTED: '已退单' };
const DEC_NEXT = {
  DRAFT: ['SUBMITTED', 'REJECTED'],
  SUBMITTED: ['RELEASED', 'REJECTED'],
  RELEASED: [],
  REJECTED: []
};

function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.extra) Object.assign(body, e.extra);
  res.status((e && e.status) || 500).json(body);
}
function str(v, max) { const s = String(v == null ? '' : v).trim(); return max ? s.slice(0, max) : s; }

/* —— 执行环节 ↔ 供应商主数据：唯一的解析入口 ——
   为什么让后端按「名字」反查 supplierId，而不是让前端下拉直接提交 supplierId：
   ① 前端只有打开页面那一刻的列表快照，供应商后来改了名/停了用，存下来的 id 会悬空；
   ② 由输入框决定外键，等于把主数据完整性交给打字准确度，打错一个字就挂到别人账上；
   ③ 陌生供应商（没录进主数据）照样能记名字，解析失败只降级为「未关联」，不阻塞干活。
   匹配时还要核对类别与所属公司：同名但根本不是干这行的公司挂上去，比不挂更糟。 */
function resolveSupplierId(name, categories, user) {
  const key = str(name).toLowerCase();
  if (!key) return null;
  const scope = user && user.companyId;
  const cats = (categories || []).map(c => String(c).trim().toLowerCase()).filter(Boolean);
  let hit = null;
  Object.keys(data.suppliers || {}).forEach(id => {
    if (hit) return;
    const s = data.suppliers[id];
    if (!s || s.deleted || s.enabled === false) return;
    if (scope && s.ownerId && String(s.ownerId) !== String(scope)) return;
    if (cats.length && cats.indexOf(String(s.category || '').trim().toLowerCase()) < 0) return;
    const nm = String(s.name || '').trim().toLowerCase();
    const en = String(s.nameEn || '').trim().toLowerCase();
    if (nm === key || (en && en === key)) hit = s;
  });
  return hit ? hit.id : null;
}
// 项目级可见性：与「按 ID 变更」共用 notify.canMutateProjectRecord，
// 避免列表按 data.members 自算、详情却按统一口径判定而产生错配。
// 2026-11-05 收口：原实现只按 data.members 过滤，既没走 companyId/dataScope，
// 又让 ADMIN 恒看全部；与变更端点不同源，会出现「列表看得见却改不动」或反之。
function visibleTo(list, user) {
  return list.filter(x => notify.canMutateProjectRecord(user, x));
}
function canMutate(user, rec) {
  return notify.canMutateProjectRecord(user, rec);
}

module.exports = function register(app) {

  // ===================== 拖车任务 truckingTasks =====================

  // 1. GET /api/trucking-tasks —— 列表（管理员看全部，成员看自己参与项目的；支持 projectId/status 过滤）
  app.get('/api/trucking-tasks', authUser, notify.requireModule('trucking'), (req, res) => {
    let list = Object.values(data.truckingTasks || {}).filter(t => !t.deleted);
    list = visibleTo(list, req.user);
    const qp = String(req.query.projectId || ''); if (qp) list = list.filter(t => t.projectId === qp);
    const qs = String(req.query.status || ''); if (qs) list = list.filter(t => t.status === qs);
    list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    res.json({
      tasks: list,
      statuses: TRK_STATUS.map(k => ({ key: k, name: TRK_STATUS_NAMES[k] }))
    });
  });

  // 2. POST /api/trucking-tasks —— 新建（PENDING）
  app.post('/api/trucking-tasks', authUser, notify.requireModule('trucking'), (req, res) => {
    try {
      const b = req.body || {};
      const title = str(b.title, 120);
      if (!title) throw httpError(400, 'invalid_title');
      const now = Date.now();
      const id = newId('trk');
      const task = {
        id,
        taskNo: str(b.taskNo, 60) || ('TRK-' + now.toString(36).toUpperCase()),
        projectId: str(b.projectId, 40), title,
        // 车队公司：此前拖车任务只有司机/车牌，没有任何字段能记「这单是谁的车跑的」，
        // 供应商主数据里明明有「车队」类别却从无处引用，形成孤岛。
        truckCompany: str(b.truckCompany, 120),
        supplierId: resolveSupplierId(b.truckCompany, ['车队'], req.user),
        driver: str(b.driver, 60), truckNo: str(b.truckNo, 30),
        pickupFrom: str(b.pickupFrom, 120), destination: str(b.destination, 120),
        pickupAt: Number(b.pickupAt) || null, loadedAt: null, completedAt: null,
        status: 'PENDING', photos: [], note: str(b.note, 500),
        createdBy: req.user.id, createdAt: now, updatedAt: now, deleted: false
      };
      data.truckingTasks[id] = task;
      persist();
      logOp(req.user, {
        action: 'CREATE', entity: 'TRUCKING_TASK', entityId: id,
        summary: '新建拖车任务 ' + title, detail: { taskNo: task.taskNo, driver: task.driver }
      });
      persist();
      res.json({ task });
    } catch (e) { fail(res, e); }
  });

  // 3. PUT /api/trucking-tasks/:id —— 更新（status 走专用流转端点，此处不接受）
  app.put('/api/trucking-tasks/:id', authUser, notify.requireModule('trucking'), (req, res) => {
    try {
      const task = data.truckingTasks[req.params.id];
      if (!task || task.deleted || !canMutate(req.user, task)) throw httpError(404, 'not_found');
      const b = req.body || {};
      if (b.title !== undefined) { const t = str(b.title, 120); if (!t) throw httpError(400, 'invalid_title'); task.title = t; }
      if (b.taskNo !== undefined) task.taskNo = str(b.taskNo, 60);
      if (b.projectId !== undefined) task.projectId = str(b.projectId, 40);
      if (b.truckCompany !== undefined) {
        const next = str(b.truckCompany, 120);
        const changed = next !== String(task.truckCompany || '');
        task.truckCompany = next;
        // 【2026-10-31 修正】只在公司名真的改了才重新解析。
        // 原来写的是"每次保存都重新解析"，本意是让老任务补录主数据后自动挂上，
        // 但有个谁也没料到的后果：供应商后来被停用 / 删除 / 改了名，
        // 用户只是回来改个司机电话再保存——这条执行记录就会悄悄失去主数据关联，
        // 列表上那个「✓主数据」标记无声消失、按供应商汇总的结算也少算一笔，
        // 而界面上一句话都不会说。名字没动就等于绑定没动，这才符合人的直觉。
        if (changed) task.supplierId = resolveSupplierId(next, ['车队'], req.user);
      }
      if (b.driver !== undefined) task.driver = str(b.driver, 60);
      if (b.truckNo !== undefined) task.truckNo = str(b.truckNo, 30);
      if (b.pickupFrom !== undefined) task.pickupFrom = str(b.pickupFrom, 120);
      if (b.destination !== undefined) task.destination = str(b.destination, 120);
      if (b.pickupAt !== undefined) task.pickupAt = Number(b.pickupAt) || null;
      if (b.note !== undefined) task.note = str(b.note, 500);
      if (b.photos !== undefined && Array.isArray(b.photos)) {
        task.photos = b.photos.map(x => str(x, 300)).filter(Boolean).slice(0, 30);
      }
      task.updatedAt = Date.now();
      persist();
      logOp(req.user, { action: 'UPDATE', entity: 'TRUCKING_TASK', entityId: task.id, summary: '修改拖车任务 ' + task.title });
      persist();
      res.json({ task });
    } catch (e) { fail(res, e); }
  });

  // 4. POST /api/trucking-tasks/:id/status —— 状态流转（DONE 填 loadedAt/completedAt）
  app.post('/api/trucking-tasks/:id/status', authUser, notify.requireModule('trucking'), (req, res) => {
    try {
      const task = data.truckingTasks[req.params.id];
      if (!task || task.deleted || !canMutate(req.user, task)) throw httpError(404, 'not_found');
      const to = String((req.body || {}).to || '');
      if (TRK_STATUS.indexOf(to) < 0) throw httpError(400, 'invalid_status');
      const allowed = TRK_NEXT[task.status] || [];
      if (allowed.indexOf(to) < 0) throw httpError(409, 'status_transition_not_allowed');
      const prev = task.status;
      task.status = to;
      const now = Date.now();
      if (to === 'LOADING') task.loadingAt = now;
      if (to === 'DONE') { if (!task.loadedAt) task.loadedAt = now; task.completedAt = now; }
      task.updatedAt = now;
      persist();
      logOp(req.user, {
        action: 'TRUCKING_STATUS', entity: 'TRUCKING_TASK', entityId: task.id,
        summary: '拖车任务状态 ' + (TRK_STATUS_NAMES[prev] || prev) + ' → ' + (TRK_STATUS_NAMES[to] || to), detail: { from: prev, to }
      });
      persist();
      res.json({ task });
    } catch (e) { fail(res, e); }
  });

  // 5. DELETE /api/trucking-tasks/:id —— 软删
  app.delete('/api/trucking-tasks/:id', authUser, notify.requireModule('trucking'), (req, res) => {
    const task = data.truckingTasks[req.params.id];
    if (!task || task.deleted || !canMutate(req.user, task)) return res.status(404).json({ error: 'not_found' });
    task.deleted = true; task.updatedAt = Date.now();
    persist();
    trash.mark('truckingTask', task.id, req.user, { projectId: task.projectId });
    persist();
    logOp(req.user, { action: 'DELETE', entity: 'TRUCKING_TASK', entityId: task.id, summary: '删除拖车任务 ' + task.title });
    persist();
    res.json({ ok: true });
  });

  // ===================== 报关单 customsDecls =====================

  // 6. GET /api/customs-decls —— 列表（管理员看全部，成员看自己参与项目的；支持 projectId/status 过滤）
  app.get('/api/customs-decls', authUser, notify.requireModule('customs'), (req, res) => {
    let list = Object.values(data.customsDecls || {}).filter(d => !d.deleted);
    list = visibleTo(list, req.user);
    const qp = String(req.query.projectId || ''); if (qp) list = list.filter(d => d.projectId === qp);
    const qs = String(req.query.status || ''); if (qs) list = list.filter(d => d.status === qs);
    list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    res.json({
      decls: list,
      statuses: DEC_STATUS.map(k => ({ key: k, name: DEC_STATUS_NAMES[k] }))
    });
  });

  // 7. POST /api/customs-decls —— 新建（DRAFT）
  app.post('/api/customs-decls', authUser, notify.requireModule('customs'), (req, res) => {
    try {
      const b = req.body || {};
      const goodsName = str(b.goodsName, 120);
      if (!goodsName) throw httpError(400, 'invalid_goods_name');
      const hsCode = str(b.hsCode, 20);
      if (!hsCode) throw httpError(400, 'invalid_hs_code');
      const quantity = Number(b.quantity);
      if (!isFinite(quantity) || quantity <= 0) throw httpError(400, 'invalid_quantity');
      const now = Date.now();
      const id = newId('dec');
      const decl = {
        id,
        declNo: str(b.declNo, 60) || ('DEC-' + now.toString(36).toUpperCase()),
        projectId: str(b.projectId, 40), goodsName, hsCode, quantity,
        unit: str(b.unit, 20) || '件',
        customsBroker: str(b.customsBroker, 120), declaredAt: null, releasedAt: null,
        supplierId: resolveSupplierId(b.customsBroker, ['报关行'], req.user),
        status: 'DRAFT', note: str(b.note, 500),
        createdBy: req.user.id, createdAt: now, updatedAt: now, deleted: false
      };
      data.customsDecls[id] = decl;
      persist();
      logOp(req.user, {
        action: 'CREATE', entity: 'CUSTOMS_DECL', entityId: id,
        summary: '新建报关单 ' + decl.declNo + '（' + goodsName + '）', detail: { hsCode, quantity }
      });
      persist();
      res.json({ decl });
    } catch (e) { fail(res, e); }
  });

  // 8. PUT /api/customs-decls/:id —— 更新（status 走专用流转端点，此处不接受）
  app.put('/api/customs-decls/:id', authUser, notify.requireModule('customs'), (req, res) => {
    try {
      const decl = data.customsDecls[req.params.id];
      if (!decl || decl.deleted || !canMutate(req.user, decl)) throw httpError(404, 'not_found');
      const b = req.body || {};
      if (b.goodsName !== undefined) { const g = str(b.goodsName, 120); if (!g) throw httpError(400, 'invalid_goods_name'); decl.goodsName = g; }
      if (b.hsCode !== undefined) { const h = str(b.hsCode, 20); if (!h) throw httpError(400, 'invalid_hs_code'); decl.hsCode = h; }
      if (b.quantity !== undefined) { const q = Number(b.quantity); if (!isFinite(q) || q <= 0) throw httpError(400, 'invalid_quantity'); decl.quantity = q; }
      if (b.unit !== undefined) decl.unit = str(b.unit, 20) || '件';
      if (b.declNo !== undefined) decl.declNo = str(b.declNo, 60);
      if (b.projectId !== undefined) decl.projectId = str(b.projectId, 40);
      if (b.customsBroker !== undefined) {
        const next = str(b.customsBroker, 120);
        const changed = next !== String(decl.customsBroker || '');
        decl.customsBroker = next;
        // 同拖车任务：仅在报关行名字真的变化时重解析，避免因主数据停用/改名
        // 而在一次无关编辑中静默丢掉关联（详见上面 truckCompany 处的说明）。
        if (changed) decl.supplierId = resolveSupplierId(next, ['报关行'], req.user);
      }
      if (b.note !== undefined) decl.note = str(b.note, 500);
      decl.updatedAt = Date.now();
      persist();
      logOp(req.user, { action: 'UPDATE', entity: 'CUSTOMS_DECL', entityId: decl.id, summary: '修改报关单 ' + decl.declNo });
      persist();
      res.json({ decl });
    } catch (e) { fail(res, e); }
  });

  // 9. POST /api/customs-decls/:id/status —— 状态流转（SUBMITTED 填 declaredAt，RELEASED 填 releasedAt）
  app.post('/api/customs-decls/:id/status', authUser, notify.requireModule('customs'), (req, res) => {
    try {
      const decl = data.customsDecls[req.params.id];
      if (!decl || decl.deleted || !canMutate(req.user, decl)) throw httpError(404, 'not_found');
      const to = String((req.body || {}).to || '');
      if (DEC_STATUS.indexOf(to) < 0) throw httpError(400, 'invalid_status');
      const allowed = DEC_NEXT[decl.status] || [];
      if (allowed.indexOf(to) < 0) throw httpError(409, 'status_transition_not_allowed');
      const prev = decl.status;
      decl.status = to;
      const now = Date.now();
      if (to === 'SUBMITTED' && !decl.declaredAt) decl.declaredAt = now;
      if (to === 'RELEASED' && !decl.releasedAt) decl.releasedAt = now;
      decl.updatedAt = now;
      persist();
      logOp(req.user, {
        action: 'DECL_STATUS', entity: 'CUSTOMS_DECL', entityId: decl.id,
        summary: '报关单状态 ' + (DEC_STATUS_NAMES[prev] || prev) + ' → ' + (DEC_STATUS_NAMES[to] || to), detail: { from: prev, to }
      });
      persist();
      res.json({ decl });
    } catch (e) { fail(res, e); }
  });

  // 10. DELETE /api/customs-decls/:id —— 软删
  app.delete('/api/customs-decls/:id', authUser, notify.requireModule('customs'), (req, res) => {
    const decl = data.customsDecls[req.params.id];
    if (!decl || decl.deleted || !canMutate(req.user, decl)) return res.status(404).json({ error: 'not_found' });
    decl.deleted = true; decl.updatedAt = Date.now();
    persist();
    trash.mark('customsDecl', decl.id, req.user, { projectId: decl.projectId });
    persist();
    logOp(req.user, { action: 'DELETE', entity: 'CUSTOMS_DECL', entityId: decl.id, summary: '删除报关单 ' + decl.declNo });
    persist();
    res.json({ ok: true });
  });

  console.log('[routes] 运输执行路由已注册（拖车 5 端点 + 报关 5 端点）');
};
