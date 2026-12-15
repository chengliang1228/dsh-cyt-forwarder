// 端点组：供应商主数据（企业资源·供应商）
// 由 server.js 末尾 require 注入，不改动 server.js 主体。
// 访问控制：GET 全员可读；POST/PUT/DELETE 仅公司主账户（主数据集中管控）。
const { data, persist, CURRENCIES, SETTLEMENT_CYCLES } = require('./store');
const auth = require('./auth');
const { authUser, requireMain, requireAdmin, adminOnly } = auth;
const trash = require('./trash');
const crypto = require('crypto');

// 仅公司主账户（isMain）可写：非主账户返回 403 {error:'admin_only'}
function httpError(status, code) {
  const e = new Error(code);
  e.status = status; e.code = code;
  return e;
}
function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.extra) Object.assign(body, e.extra);
  res.status((e && e.status) || 500).json(body);
}
function str(v, max) { const s = String(v == null ? '' : v).trim(); return max ? s.slice(0, max) : s; }
// ③ 结算币种/周期：空→默认；非白名单→400（受控枚举，防脏数据进应付流程）
function normCurrency(v) {
  const c = String(v == null ? '' : v).trim().toUpperCase();
  if (!c) return 'CNY';
  if (CURRENCIES.indexOf(c) < 0) throw httpError(400, 'invalid_currency');
  return c;
}
function normCycle(v) {
  const c = String(v == null ? '' : v).trim().toUpperCase();
  if (!c) return 'TICKET';
  if (SETTLEMENT_CYCLES.indexOf(c) < 0) throw httpError(400, 'invalid_cycle');
  return c;
}

module.exports = function register(app) {

  // 1. GET /api/suppliers —— 列表（全员可读；按公司隔离，防数据串户，见规格卡 §8.3）
  app.get('/api/suppliers', authUser, (req, res) => {
    const list = Object.values(data.suppliers || {})
      .filter(s => !s.deleted && s.ownerId === req.user.companyId);
    list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    res.json({ suppliers: list });
  });

  // 2. POST /api/suppliers —— 新建（仅主账户）
  app.post('/api/suppliers', authUser, requireMain, (req, res) => {
    try {
      const b = req.body || {};
      const name = str(b.name, 120);
      if (!name) throw httpError(400, 'invalid_name');
      const now = Date.now();
      const id = crypto.randomUUID();
      const supplier = {
        id,
        ownerId: req.user.companyId || req.user.id,
        name,
        category: str(b.category, 60),
        contact: str(b.contact, 60),
        phone: str(b.phone, 40),
        email: str(b.email, 80),
        address: str(b.address, 200),
        remark: str(b.remark, 500),
        // ③ 供应商主数据增强（纯增量，老记录缺省由前端降级）
        uscc: str(b.uscc, 32),
        nameEn: str(b.nameEn, 120),
        settlementCurrency: normCurrency(b.settlementCurrency),
        settlementCycle: normCycle(b.settlementCycle),
        bankName: str(b.bankName, 120),
        bankAccount: str(b.bankAccount, 40),
        enabled: true,
        createdAt: now,
        updatedAt: now,
        deleted: false
      };
      data.suppliers[id] = supplier;
      persist();
      res.json({ supplier });
    } catch (e) { fail(res, e); }
  });

  // 3. PUT /api/suppliers/:id —— 更新（仅主账户）
  app.put('/api/suppliers/:id', authUser, requireMain, (req, res) => {
    try {
      const supplier = data.suppliers[req.params.id];
      // 公司隔离：写路径同样校验 ownerId（GET §8.3 已有；PUT/DELETE 此前只按 id 查找=跨公司可改，回归测试 S2 暴露）
      if (!supplier || supplier.deleted || supplier.ownerId !== req.user.companyId) throw httpError(404, 'not_found');
      const b = req.body || {};
      if (b.name !== undefined) { const n = str(b.name, 120); if (!n) throw httpError(400, 'invalid_name'); supplier.name = n; }
      if (b.category !== undefined) supplier.category = str(b.category, 60);
      if (b.contact !== undefined) supplier.contact = str(b.contact, 60);
      if (b.phone !== undefined) supplier.phone = str(b.phone, 40);
      if (b.email !== undefined) supplier.email = str(b.email, 80);
      if (b.address !== undefined) supplier.address = str(b.address, 200);
      if (b.remark !== undefined) supplier.remark = str(b.remark, 500);
      // ③ 供应商主数据增强字段（纯增量）
      if (b.uscc !== undefined) supplier.uscc = str(b.uscc, 32);
      if (b.nameEn !== undefined) supplier.nameEn = str(b.nameEn, 120);
      if (b.settlementCurrency !== undefined) supplier.settlementCurrency = normCurrency(b.settlementCurrency);
      if (b.settlementCycle !== undefined) supplier.settlementCycle = normCycle(b.settlementCycle);
      if (b.bankName !== undefined) supplier.bankName = str(b.bankName, 120);
      if (b.bankAccount !== undefined) supplier.bankAccount = str(b.bankAccount, 40);
      if (b.enabled !== undefined) supplier.enabled = !!b.enabled;
      supplier.updatedAt = Date.now();
      persist();
      res.json({ supplier });
    } catch (e) { fail(res, e); }
  });

  // 4b. GET /api/suppliers/:id/usage —— 删除前的影响力统计（仅主账户）
  // 供删除确认框在用户按下「删除」之前把话说清楚：这家公司名下还挂着多少条真实执行记录。
  // 只读、不改数据，删和不删都能调。
  app.get('/api/suppliers/:id/usage', authUser, requireMain, (req, res) => {
    const supplier = data.suppliers[req.params.id];
    if (!supplier || supplier.deleted || supplier.ownerId !== req.user.companyId) return res.status(404).json({ error: 'not_found' });
    res.json({ usage: supplierUsage(req.params.id) });
  });

  // 4. DELETE /api/suppliers/:id —— 软删（仅主账户）
  // 【2026-10-31】删除前先数一遍它在用的地方，把影响范围回传给前端。
  // 供应商不是通讯录里的一行字：它背后挂着拖车任务、报关单这些真实发生过的执行记录。
  // 删掉之后这些记录上的公司名还在（业务事实不该被抹掉），但「✓主数据」关联会失效，
  // 按供应商汇总的结算也少算一笔。这件事必须让用户**在按下删除之前**就知道，
  // 而不是删完发现列表里少了一堆 ✓ 才回过头来问"是不是系统出错了"。
  function supplierUsage(id) {
    const n = (o) => Object.values(o || {}).filter(x => x && !x.deleted && x.supplierId === id).length;
    return { trucking: n(data.truckingTasks), customs: n(data.customsDecls),
      total: n(data.truckingTasks) + n(data.customsDecls) };
  }
  app.delete('/api/suppliers/:id', authUser, requireMain, (req, res) => {
  const supplier = data.suppliers[req.params.id];
  // 公司隔离：与 PUT 一致，跨公司按 not_found 处理（不暴露存在性）
  if (!supplier || supplier.deleted || supplier.ownerId !== req.user.companyId) return res.status(404).json({ error: 'not_found' });
    const usage = supplierUsage(req.params.id);
    supplier.deleted = true;
    supplier.updatedAt = Date.now();
    persist();
    // 供应商进回收站：它是主数据，删掉会让历史执行记录断链（上一轮刚修好的问题），
    // 误删后能一键拿回来，比让人重新录一遍、再一条条把旧单关联回去便宜得多。
    trash.mark('supplier', supplier.id, req.user, { title: supplier.name });
    persist();
    res.json({ ok: true, usage });
  });

  console.log('[routes] 供应商主数据路由已注册（4 个端点）');
};
