// 端点组：仓储（P3，方案文档 §3 P3）
// 由 server.js 末尾 require 注入，不改动 server.js 主体。
// 仓库=主数据（读全员/写仅管理员）；库存=流水（IN/OUT）聚合，流水不可改、可软删。
const { data, persist, newId } = require('./store');
const auth = require('./auth');
const { authUser, requireMain, requireAdmin, adminOnly } = auth;
const notify = require('./notify');
const { httpError, logOp } = notify;

const DIRECTIONS = ['IN', 'OUT'];
const DIRECTION_NAMES = { IN: '入库', OUT: '出库' };

function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.extra) Object.assign(body, e.extra);
  res.status((e && e.status) || 500).json(body);
}
function str(v, max) { const s = String(v == null ? '' : v).trim(); return max ? s.slice(0, max) : s; }

// 库存聚合：按 仓库+货名+单位 汇总（净库存 = ΣIN − ΣOUT）
function stockOf() {
  const map = {};
  Object.values(data.inventory || {}).filter(f => !f.deleted).forEach(f => {
    const k = f.warehouseId + '|' + f.itemName + '|' + f.unit;
    if (!map[k]) map[k] = { warehouseId: f.warehouseId, itemName: f.itemName, unit: f.unit, inQty: 0, outQty: 0, stock: 0, lastAt: 0 };
    const m = map[k];
    if (f.direction === 'IN') { m.inQty += f.quantity; m.stock += f.quantity; }
    else { m.outQty += f.quantity; m.stock -= f.quantity; }
    if ((f.occurredAt || 0) > m.lastAt) m.lastAt = f.occurredAt;
  });
  return Object.values(map);
}

module.exports = function register(app) {

  // ===================== 仓库主数据 warehouses =====================

  // 1. GET /api/warehouses —— 列表（全员可读，支持 city 过滤）
  app.get('/api/warehouses', authUser, notify.requireModule('warehouse'), (req, res) => {
    let list = Object.values(data.warehouses || {}).filter(w => !w.deleted);
    const qc = String(req.query.city || ''); if (qc) list = list.filter(w => w.city === qc);
    list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    res.json({ warehouses: list });
  });

  // 2. POST /api/warehouses —— 新建（仅管理员；code 唯一）
  app.post('/api/warehouses', authUser, notify.requireModule('warehouse'), adminOnly, (req, res) => {
    try {
      const b = req.body || {};
      const name = str(b.name, 120);
      if (!name) throw httpError(400, 'invalid_name');
      const code = str(b.code, 20).toUpperCase();
      if (!code) throw httpError(400, 'invalid_code');
      const dup = Object.values(data.warehouses || {}).some(w => !w.deleted && w.code === code);
      if (dup) throw httpError(409, 'warehouse_code_exists');
      const now = Date.now();
      const id = newId('wh');
      const wh = {
        id, name, code, city: str(b.city, 60), address: str(b.address, 200),
        contact: str(b.contact, 60), phone: str(b.phone, 40), note: str(b.note, 500),
        createdBy: req.user.id, createdAt: now, updatedAt: now, deleted: false
      };
      data.warehouses[id] = wh;
      persist();
      logOp(req.user, {
        action: 'CREATE', entity: 'WAREHOUSE', entityId: id,
        summary: '新建仓库 ' + name + '（' + code + '）', detail: { code, city: wh.city }
      });
      persist();
      res.json({ warehouse: wh });
    } catch (e) { fail(res, e); }
  });

  // 3. PUT /api/warehouses/:id —— 更新（仅管理员）
  app.put('/api/warehouses/:id', authUser, notify.requireModule('warehouse'), adminOnly, (req, res) => {
    try {
      const wh = data.warehouses[req.params.id];
      if (!wh || wh.deleted) throw httpError(404, 'not_found');
      const b = req.body || {};
      if (b.name !== undefined) { const n = str(b.name, 120); if (!n) throw httpError(400, 'invalid_name'); wh.name = n; }
      if (b.code !== undefined) { const c = str(b.code, 20).toUpperCase(); if (!c) throw httpError(400, 'invalid_code'); wh.code = c; }
      if (b.city !== undefined) wh.city = str(b.city, 60);
      if (b.address !== undefined) wh.address = str(b.address, 200);
      if (b.contact !== undefined) wh.contact = str(b.contact, 60);
      if (b.phone !== undefined) wh.phone = str(b.phone, 40);
      if (b.note !== undefined) wh.note = str(b.note, 500);
      wh.updatedAt = Date.now();
      persist();
      logOp(req.user, { action: 'UPDATE', entity: 'WAREHOUSE', entityId: wh.id, summary: '修改仓库 ' + wh.name });
      persist();
      res.json({ warehouse: wh });
    } catch (e) { fail(res, e); }
  });

  // 4. DELETE /api/warehouses/:id —— 软删（仅管理员）
  app.delete('/api/warehouses/:id', authUser, notify.requireModule('warehouse'), adminOnly, (req, res) => {
    const wh = data.warehouses[req.params.id];
    if (!wh || wh.deleted) return res.status(404).json({ error: 'not_found' });
    wh.deleted = true; wh.updatedAt = Date.now();
    persist();
    logOp(req.user, { action: 'DELETE', entity: 'WAREHOUSE', entityId: wh.id, summary: '删除仓库 ' + wh.name });
    persist();
    res.json({ ok: true });
  });

  // ===================== 库存流水 inventory =====================

  // 5. GET /api/inventory/stock —— 库存聚合（净库存 = ΣIN − ΣOUT，按 仓库+货名+单位）
  app.get('/api/inventory/stock', authUser, notify.requireModule('warehouse'), (req, res) => {
    let list = stockOf();
    const qw = String(req.query.warehouseId || ''); if (qw) list = list.filter(s => s.warehouseId === qw);
    list.sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0));
    res.json({ stock: list });
  });

  // 6. GET /api/inventory —— 流水列表（管理员看全部，成员看自己参与项目的；支持 warehouseId/direction 过滤）
  app.get('/api/inventory', authUser, notify.requireModule('warehouse'), (req, res) => {
    let list = Object.values(data.inventory || {}).filter(f => !f.deleted);
    if (!require('./auth').isTruePlatformAdmin(req.user)) {
      const myPids = Object.values(data.members || {})
        .filter(m => m.userId === req.user.id && !m.deleted).map(m => m.projectId);
      list = list.filter(f => !f.projectId || myPids.indexOf(f.projectId) >= 0);
    }
    const qw = String(req.query.warehouseId || ''); if (qw) list = list.filter(f => f.warehouseId === qw);
    const qd = String(req.query.direction || ''); if (qd) list = list.filter(f => f.direction === qd);
    const qp = String(req.query.projectId || ''); if (qp) list = list.filter(f => f.projectId === qp);
    list.sort((a, b) => (b.occurredAt || 0) - (a.occurredAt || 0));
    res.json({ flows: list, directions: DIRECTIONS.map(k => ({ key: k, name: DIRECTION_NAMES[k] })) });
  });

  // 7. POST /api/inventory —— 登记流水（OUT 不允许负库存 → 400 insufficient_stock）
  app.post('/api/inventory', authUser, notify.requireModule('warehouse'), (req, res) => {
    try {
      const b = req.body || {};
      const warehouseId = str(b.warehouseId, 40);
      const wh = data.warehouses[warehouseId];
      if (!wh || wh.deleted) throw httpError(400, 'warehouse_not_found');
      const direction = String(b.direction || '');
      if (DIRECTIONS.indexOf(direction) < 0) throw httpError(400, 'invalid_direction');
      const itemName = str(b.itemName, 120);
      if (!itemName) throw httpError(400, 'invalid_item_name');
      const quantity = Number(b.quantity);
      if (!isFinite(quantity) || quantity <= 0) throw httpError(400, 'invalid_quantity');
      const unit = str(b.unit, 20) || '件';
      if (direction === 'OUT') {
        const cur = stockOf().find(s => s.warehouseId === warehouseId && s.itemName === itemName && s.unit === unit);
        if (!cur || cur.stock < quantity) throw httpError(400, 'insufficient_stock');
      }
      const now = Date.now();
      const id = newId('inv');
      const flow = {
        id, warehouseId, projectId: str(b.projectId, 40), itemName, direction, quantity, unit,
        occurredAt: Number(b.occurredAt) || now, note: str(b.note, 500),
        createdBy: req.user.id, createdAt: now, updatedAt: now, deleted: false
      };
      data.inventory[id] = flow;
      persist();
      logOp(req.user, {
        action: 'CREATE', entity: 'INVENTORY_FLOW', entityId: id,
        summary: DIRECTION_NAMES[direction] + ' ' + quantity + ' ' + unit + ' ' + itemName + '（' + wh.name + '）',
        detail: { warehouseId, direction, quantity, unit }
      });
      persist();
      res.json({ flow });
    } catch (e) { fail(res, e); }
  });

  // 8. DELETE /api/inventory/:id —— 软删（流水不可改，删后库存自动重算）
  app.delete('/api/inventory/:id', authUser, notify.requireModule('warehouse'), (req, res) => {
    const flow = data.inventory[req.params.id];
    if (!flow || flow.deleted || !notify.canMutateProjectRecord(req.user, flow)) return res.status(404).json({ error: 'not_found' });
    flow.deleted = true; flow.updatedAt = Date.now();
    persist();
    logOp(req.user, {
      action: 'DELETE', entity: 'INVENTORY_FLOW', entityId: flow.id,
      summary: '删除库存流水 ' + flow.itemName + '（' + DIRECTION_NAMES[flow.direction] + '）'
    });
    persist();
    res.json({ ok: true });
  });

  console.log('[routes] 仓储路由已注册（仓库 4 端点 + 库存 4 端点）');
};
