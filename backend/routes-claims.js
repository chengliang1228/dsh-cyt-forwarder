// 端点组：异常理赔（P2，方案文档 §3 P2）
// 由 server.js 末尾 require 注入，不改动 server.js 主体。
const { data, persist, newId } = require('./store');
const auth = require('./auth');
const { authUser, requireMain, requireAdmin, adminOnly, isTruePlatformAdmin } = auth;
const notify = require('./notify');
const trash = require('./trash');
const { httpError, logOp } = notify;

// 理赔类型与状态枚举
const CLAIM_TYPES = ['DAMAGE', 'DELAY', 'LOSS', 'SHORT'];
const CLAIM_TYPE_NAMES = { DAMAGE: '货损/破损', DELAY: '延误', LOSS: '丢件', SHORT: '短装/少货' };
const STATUS = ['DRAFT', 'SUBMITTED', 'PROCESSING', 'SETTLED', 'REJECTED'];
const STATUS_NAMES = { DRAFT: '草稿', SUBMITTED: '已提交', PROCESSING: '处理中', SETTLED: '已理赔', REJECTED: '已拒赔' };
// 状态流转：SETTLED / REJECTED 为终态
const NEXT_STATUS = {
  DRAFT: ['SUBMITTED'],
  SUBMITTED: ['PROCESSING', 'REJECTED'],
  PROCESSING: ['SETTLED', 'REJECTED'],
  SETTLED: [],
  REJECTED: []
};
const CURRENCIES = ['CNY', 'USD', 'EUR', 'HKD', 'JPY'];

// 鉴权中间件：与 routes-numbering.js 同逻辑（authUser 未从 server.js 导出，本地复用）
function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.extra) Object.assign(body, e.extra);
  res.status((e && e.status) || 500).json(body);
}
function str(v, max) { const s = String(v == null ? '' : v).trim(); return max ? s.slice(0, max) : s; }

module.exports = function register(app) {

  // 1. GET /api/claims —— 列表（管理员看全部，成员看自己参与项目的；支持 projectId/type/status 过滤）
  app.get('/api/claims', authUser, notify.requireModule('claims'), (req, res) => {
    let list = Object.values(data.claims || {}).filter(c => !c.deleted);
    if (!req.user || !isTruePlatformAdmin(req.user)) {
      const myPids = Object.values(data.members || {})
        .filter(m => m.userId === req.user.id && !m.deleted).map(m => m.projectId);
      list = list.filter(c => !c.projectId || myPids.indexOf(c.projectId) >= 0);
    }
    const qp = String(req.query.projectId || '');
    if (qp) list = list.filter(c => c.projectId === qp);
    const qt = String(req.query.type || '');
    if (qt) list = list.filter(c => c.type === qt);
    const qs = String(req.query.status || '');
    if (qs) list = list.filter(c => c.status === qs);
    list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    res.json({
      claims: list,
      claimTypes: CLAIM_TYPES.map(k => ({ key: k, name: CLAIM_TYPE_NAMES[k] })),
      statuses: STATUS.map(k => ({ key: k, name: STATUS_NAMES[k] })),
      currencies: CURRENCIES
    });
  });

  // 2. POST /api/claims —— 新建（DRAFT）
  app.post('/api/claims', authUser, notify.requireModule('claims'), (req, res) => {
    try {
      const b = req.body || {};
      const type = String(b.type || '');
      if (CLAIM_TYPES.indexOf(type) < 0) throw httpError(400, 'invalid_type');
      const title = str(b.title, 120);
      if (!title) throw httpError(400, 'invalid_title');
      const amount = Number(b.amount);
      if (!isFinite(amount) || amount < 0) throw httpError(400, 'invalid_amount');
      const currency = String(b.currency || 'CNY').toUpperCase();
      if (CURRENCIES.indexOf(currency) < 0) throw httpError(400, 'invalid_currency');
      const now = Date.now();
      const id = newId('claim');
      const claim = {
        id,
        claimNo: str(b.claimNo, 60) || ('CLM-' + now.toString(36).toUpperCase()),
        projectId: str(b.projectId, 40), type, title, amount, currency,
        status: 'DRAFT', evidence: [], settledAt: null, billId: null,
        note: str(b.note, 500),
        createdBy: req.user.id, createdAt: now, updatedAt: now, deleted: false
      };
      data.claims[id] = claim;
      persist();
      logOp(req.user, {
        action: 'CREATE', entity: 'CLAIM', entityId: id,
        summary: '新建理赔 ' + title + '（' + CLAIM_TYPE_NAMES[type] + '）', detail: { type, amount, currency }
      });
      persist();
      res.json({ claim });
    } catch (e) { fail(res, e); }
  });

  // 3. PUT /api/claims/:id —— 更新（status 走专用流转端点，此处不接受）
  app.put('/api/claims/:id', authUser, notify.requireModule('claims'), (req, res) => {
    try {
      const claim = data.claims[req.params.id];
      if (!claim || claim.deleted || !notify.canMutateProjectRecord(req.user, claim)) throw httpError(404, 'not_found');
      const b = req.body || {};
      if (b.type !== undefined) { if (CLAIM_TYPES.indexOf(String(b.type)) < 0) throw httpError(400, 'invalid_type'); claim.type = String(b.type); }
      if (b.title !== undefined) { const t = str(b.title, 120); if (!t) throw httpError(400, 'invalid_title'); claim.title = t; }
      if (b.claimNo !== undefined) claim.claimNo = str(b.claimNo, 60);
      if (b.projectId !== undefined) claim.projectId = str(b.projectId, 40);
      if (b.amount !== undefined) { const a = Number(b.amount); if (!isFinite(a) || a < 0) throw httpError(400, 'invalid_amount'); claim.amount = a; }
      if (b.currency !== undefined) { const cur = String(b.currency).toUpperCase(); if (CURRENCIES.indexOf(cur) < 0) throw httpError(400, 'invalid_currency'); claim.currency = cur; }
      if (b.note !== undefined) claim.note = str(b.note, 500);
      if (b.evidence !== undefined && Array.isArray(b.evidence)) {
        claim.evidence = b.evidence.map(x => str(x, 200)).filter(Boolean).slice(0, 20);
      }
      claim.updatedAt = Date.now();
      persist();
      logOp(req.user, { action: 'UPDATE', entity: 'CLAIM', entityId: claim.id, summary: '修改理赔 ' + claim.title });
      persist();
      res.json({ claim });
    } catch (e) { fail(res, e); }
  });

  // 4. POST /api/claims/:id/status —— 状态流转（SETTLED 可带 billId 联动 bills，复用现有核销逻辑）
  app.post('/api/claims/:id/status', authUser, notify.requireModule('claims'), (req, res) => {
    try {
      const claim = data.claims[req.params.id];
      if (!claim || claim.deleted || !notify.canMutateProjectRecord(req.user, claim)) throw httpError(404, 'not_found');
      const to = String((req.body || {}).to || '');
      if (STATUS.indexOf(to) < 0) throw httpError(400, 'invalid_status');
      const allowed = NEXT_STATUS[claim.status] || [];
      if (allowed.indexOf(to) < 0) throw httpError(409, 'status_transition_not_allowed');
      // 联动 bills：SETTLED 时可带 billId（必须已存在），理赔款挂到既有账单上，不改动 bills 结构
      if (to === 'SETTLED') {
        const bid = str((req.body || {}).billId, 40);
        if (bid) {
          const bill = data.bills[bid];
          if (!bill || bill.deleted) throw httpError(400, 'bill_not_found');
          claim.billId = bid;
        }
      }
      const prev = claim.status;
      claim.status = to;
      if (to === 'SETTLED' && !claim.settledAt) claim.settledAt = Date.now();
      claim.updatedAt = Date.now();
      persist();
      logOp(req.user, {
        action: 'CLAIM_STATUS', entity: 'CLAIM', entityId: claim.id,
        summary: '理赔状态 ' + (STATUS_NAMES[prev] || prev) + ' → ' + (STATUS_NAMES[to] || to)
          + (claim.billId ? '（联动账单 ' + claim.billId + '）' : ''),
        detail: { from: prev, to, billId: claim.billId }
      });
      persist();
      res.json({ claim });
    } catch (e) { fail(res, e); }
  });

  // 5. DELETE /api/claims/:id —— 软删
  app.delete('/api/claims/:id', authUser, notify.requireModule('claims'), (req, res) => {
    const claim = data.claims[req.params.id];
    if (!claim || claim.deleted || !notify.canMutateProjectRecord(req.user, claim)) return res.status(404).json({ error: 'not_found' });
    claim.deleted = true; claim.updatedAt = Date.now();
    persist();
    trash.mark('claim', claim.id, req.user, { projectId: claim.projectId });
    persist();
    logOp(req.user, { action: 'DELETE', entity: 'CLAIM', entityId: claim.id, summary: '删除理赔 ' + claim.title });
    persist();
    res.json({ ok: true });
  });

  console.log('[routes] 异常理赔路由已注册（5 个端点）');
};
