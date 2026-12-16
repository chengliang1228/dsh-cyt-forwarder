// 端点组：订单流程节点级事件（甩柜 / 变更）
// 由 server.js 末尾 require 注入，不改动 server.js 主体。
// 背景（重构批次 §3，docs/site-spec-redesign-flow-nav.md）：
//   甩柜与变更原先是左侧导航里的独立入口，与订单流程割裂、无法定位到具体节点。
//   本模块把它们收编进订单流程节点：事件必须带 projectId + stepKey（流程节点键），
//   甩柜固定归属 booking（订舱）节点，变更可挂任意节点。
// 访问控制：需登录（authUser）+ orders 模块闸门；项目成员/主账号才可读写本项目事件。
const { data, persist, newId } = require('./store');
const auth = require('./auth');
const { authUser } = auth;
const notify = require('./notify');
const { httpError, logOp, canAccessProject } = notify;

// 事件类型枚举
const EVENT_TYPES = ['DROP_CONTAINER', 'CHANGE', 'INSPECTION'];
const EVENT_TYPE_NAMES = { DROP_CONTAINER: '甩柜', CHANGE: '变更', INSPECTION: '查验' };

// Q1 并发令牌（§7.2）：基于该票 shipment.updatedAt 派生；改单确认提交须回传，不符即 409 concurrent_change。
// 缺 shipment 时回退 '0'，此时任何非空 token 都会被判不一致。
function changeTokenFor(pid) {
  const s = data.shipments[pid];
  return s ? String(s.updatedAt != null ? s.updatedAt : 0) : '0';
}

// 流程节点键白名单：与 routes-inquiry.js STEP_SETS / routes-incoterm.js P9 三键同源
const STEP_KEYS = [
  'intake', 'quote', 'shipping_order', 'review', 'booking', 'dispatch',
  'pickup_load', 'customs', 'arrive', 'load_bl',
  'import_customs', 'duty', 'delivery'
];

function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.extra) Object.assign(body, e.extra);
  res.status((e && e.status) || 500).json(body);
}
function str(v, max) { const s = String(v == null ? '' : v).trim(); return max ? s.slice(0, max) : s; }

/** 项目访问判定：复用官方口径 notify.canAccessProject（按 dataScope ALL/OWN/DEPT 决定可见范围） */
function canAccess(user, pid) {
  if (!user) return false;
  const p = data.projects[pid];
  if (!p || p.deleted) return false;
  return canAccessProject(user, pid);
}

module.exports = function register(app) {

  // 1. GET /api/step-events —— 列出节点事件（支持 projectId / stepKey / type 过滤）
  app.get('/api/step-events', authUser, notify.requireModule('orders'), (req, res) => {
    try {
      const qp = str(req.query.projectId, 40);
      const qk = str(req.query.stepKey, 40);
      const qt = str(req.query.type, 24);
      let list = Object.values(data.stepEvents || {}).filter(e => !e.deleted);
      if (qp) list = list.filter(e => e.projectId === qp);
      if (qk) list = list.filter(e => e.stepKey === qk);
      if (qt) list = list.filter(e => e.type === qt);
      // 可见性按官方 dataScope 口径过滤（ALL 作用域下同公司成员可见，与其他模块一致）
      list = list.filter(e => canAccess(req.user, e.projectId));
      list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      res.json({ ok: true, events: list });
    } catch (e) { fail(res, e); }
  });

  // 1b. GET /api/step-events/precheck —— 下发改单并发令牌（Q1，§7.2）
  // 客户端在打开「改单确认」弹层时调用，拿到的 changeToken = 该票 shipment.updatedAt 派生值；
  // 提交时回传，服务端比对，被他人抢先改过则 409 concurrent_change。
  app.get('/api/step-events/precheck', authUser, notify.requireModule('orders'), (req, res) => {
    try {
      const pid = str(req.query.projectId, 40);
      if (!pid) throw httpError(400, 'missing_project_id');
      if (!canAccess(req.user, pid)) throw httpError(403, 'forbidden');
      res.json({ ok: true, changeToken: changeTokenFor(pid) });
    } catch (e) { fail(res, e); }
  });

  // 2. POST /api/step-events —— 登记节点事件（甩柜 / 变更 / 查验）
  app.post('/api/step-events', authUser, notify.requireModule('orders'), (req, res) => {
    try {
      const b = req.body || {};
      const projectId = str(b.projectId, 40);
      if (!projectId) throw httpError(400, 'missing_project_id');
      const p = data.projects[projectId];
      if (!p || p.deleted) throw httpError(404, 'project_not_found');
      if (!canAccess(req.user, projectId)) throw httpError(403, 'forbidden');

      const type = str(b.type, 24);
      if (EVENT_TYPES.indexOf(type) < 0) throw httpError(400, 'invalid_event_type');

      const stepKey = str(b.stepKey, 40);
      if (!stepKey) throw httpError(400, 'missing_step_key');
      if (STEP_KEYS.indexOf(stepKey) < 0) throw httpError(400, 'invalid_step_key');
      // 甩柜固定归属「装船交单(load_bl)」节点（规格 §3）：其他节点登记甩柜直接拒，避免流程语义漂移
      if (type === 'DROP_CONTAINER' && stepKey !== 'load_bl') throw httpError(400, 'drop_container_requires_booking_step');

      const raw = (b.payload && typeof b.payload === 'object' && !Array.isArray(b.payload)) ? b.payload : {};
      const payload = {};
      if (type === 'DROP_CONTAINER') {
        payload.occurredAt = str(raw.occurredAt, 40) || null;
        payload.carrier = str(raw.carrier, 80);
        payload.originalSo = str(raw.originalSo, 60);
        payload.newSo = str(raw.newSo, 60);
        payload.handledBy = str(raw.handledBy, 80);
        payload.reason = str(raw.reason, 500);
      } else if (type === 'INSPECTION') {
        // 查验事件（§5.3）：闭环时间 closedAt 初始为空，由「闭环」动作写入；属人工事实层，须带录入人/时间
        payload.occurredAt = raw.occurredAt ? String(raw.occurredAt) : null;
        payload.inspectionType = str(raw.inspectionType, 20);
        payload.declaredBy = str(raw.declaredBy, 80);
        payload.closedAt = null;
      } else { // CHANGE
        payload.field = str(raw.field, 60);
        payload.fromValue = str(raw.fromValue, 200);
        payload.toValue = str(raw.toValue, 200);
        payload.reason = str(raw.reason, 500);
      }

      // Q1 并发校验：CHANGE 提交若带 changeToken，须与当前 shipment.updatedAt 派生值一致；不符即 409
      if (type === 'CHANGE' && b.changeToken !== undefined) {
        if (String(b.changeToken) !== changeTokenFor(projectId)) throw httpError(409, 'concurrent_change');
      }

      const now = Date.now();
      const id = newId('sev');
      const evt = { id, projectId, stepKey, type, payload, createdBy: req.user.id, createdAt: now, updatedAt: now, deleted: false };
      data.stepEvents[id] = evt;
      persist();
      logOp(req.user, {
        action: 'CREATE', entity: 'STEP_EVENT', entityId: id, projectId,
        summary: '登记流程节点' + (EVENT_TYPE_NAMES[type] || type) + '（节点 ' + stepKey + '）',
        detail: { type, stepKey, payload }
      });
      persist();
      if (global.__broadcast) global.__broadcast(projectId, { type: 'changed', projectId, entity: 'stepEvent', id, at: now });
      res.json({ ok: true, event: evt });
    } catch (e) { fail(res, e); }
  });

  // 3. DELETE /api/step-events/:id —— 软删
  app.delete('/api/step-events/:id', authUser, notify.requireModule('orders'), (req, res) => {
    try {
      const evt = data.stepEvents[req.params.id];
      if (!evt || evt.deleted) throw httpError(404, 'not_found');
      if (!canAccess(req.user, evt.projectId)) throw httpError(403, 'forbidden');
      evt.deleted = true;
      evt.updatedAt = Date.now();
      persist();
      logOp(req.user, {
        action: 'DELETE', entity: 'STEP_EVENT', entityId: evt.id, projectId: evt.projectId,
        summary: '删除流程节点' + (EVENT_TYPE_NAMES[evt.type] || evt.type) + '（节点 ' + evt.stepKey + '）'
      });
      persist();
      res.json({ ok: true, id: evt.id });
    } catch (e) { fail(res, e); }
  });

  // 3b. POST /api/step-events/:id/close —— 查验闭环（写 closedAt，§5.3 Q2②）
  // 闭环即把人工事实层「已处理」落时间戳；事实层不可改，故不提供「重开」，需新事件表达新状态。
  app.post('/api/step-events/:id/close', authUser, notify.requireModule('orders'), (req, res) => {
    try {
      const evt = data.stepEvents[req.params.id];
      if (!evt || evt.deleted) throw httpError(404, 'not_found');
      // 归属校验：与同文件的 DELETE / 列表 / 预检端点保持一致，防止跨项目篡改事实层状态。
      if (!canAccess(req.user, evt.projectId)) throw httpError(404, 'not_found');
      if (evt.type !== 'INSPECTION') throw httpError(400, 'not_inspection_event');
      if (evt.payload.closedAt) throw httpError(409, 'already_closed');
      const now = Date.now();
      evt.payload.closedAt = now;
      evt.updatedAt = now;
      persist();
      logOp(req.user, {
        action: 'INSPECTION_CLOSE', entity: 'STEP_EVENT', entityId: evt.id,
        projectId: evt.projectId, summary: '查验闭环', detail: { closedAt: now }
      });
      persist();
      // 与登记/删除保持同口径：闭环后即时通知同项目在线用户刷新节点事实层。
      if (global.__broadcast) {
        global.__broadcast(evt.projectId, {
          type: 'changed', projectId: evt.projectId, entity: 'stepEvent', id: evt.id, at: now
        });
      }
      res.json({ ok: true, event: evt });
    } catch (e) { fail(res, e); }
  });

  console.log('[routes] 流程节点事件路由已注册（step-events：列表 / 登记 / 删除 / 预检令牌 / 闭环，共 5 个端点）');
};

module.exports.EVENT_TYPES = EVENT_TYPES;
module.exports.STEP_KEYS = STEP_KEYS;
