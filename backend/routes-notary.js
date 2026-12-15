// 蓝海落地 · 单证哈希存证（docs/site-spec-blueocean-selection.md，本期 MVP）
// 端点一览（全部鉴权，公司内隔离）：
//   POST   /api/notary           新建存证（authUser；content 实时哈希 或 自带 contentHash 二选一）
//   GET    /api/notary           列表（authUser；docType/keyword 过滤 + 分页）
//   GET    /api/notary/:id       详情（authUser；非本公司 → 403 forbidden）
//   POST   /api/notary/verify    验真（authUser；两种模式：按 id+内容比对 / 按内容或哈希反查）
//   DELETE /api/notary/:id       撤销（requireMain 主账户级；非本公司 → 403 forbidden）
//
// 设计要点：
//   ① 哈希用 SHA-256，存证即「内容指纹」，内容不出库——满足货代单证防篡改/可追溯诉求，零外部依赖；
//   ② 公司内隔离：所有读写按 req.user.companyId 过滤，跨公司一律 403（与订单/单证中心口径一致）；
//   ③ 撤销只给主账户（公司法律记录，防子账户误删），其余操作全员可用。
const { data, persist, newId } = require('./store');
const auth = require('./auth');
const { authUser, requireMain } = auth;
const { sha256Hex, ALGO, constantTimeEqual } = require('./notary');
const notify = require('./notify');
const { httpError, logOp, parsePage } = notify;

/** 便捷失败响应（与 routes-membership 范式一致） */
function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.extra) Object.assign(body, e.extra);
  res.status((e && e.status) || 500).json(body);
}

function register(app) {

  // ---------- 新建存证 ----------
  app.post('/api/notary', authUser, (req, res) => {
    try {
      const b = req.body || {};
      const title = String(b.title || '').trim();
      if (!title) throw httpError(400, 'missing_fields');
      const docType = String(b.docType || '').trim() || 'OTHER';
      const refType = String(b.refType || '').trim();
      const refId = String(b.refId || '').trim();
      // 哈希来源：优先 content 实时算（内容不出库）；否则用自带 contentHash（须 64 位 hex）
      let hash = '';
      const content = (b.content !== undefined && b.content !== null) ? String(b.content) : '';
      const contentHash = String(b.contentHash || '').trim().toLowerCase();
      if (content) {
        hash = sha256Hex(content);
      } else if (contentHash) {
        if (!/^[0-9a-f]{64}$/.test(contentHash)) throw httpError(400, 'invalid_hash');
        hash = contentHash;
      } else {
        throw httpError(400, 'missing_hash'); // 必须二选一提供
      }
      const note = String(b.note || '').slice(0, 500);
      const id = newId('not');
      const now = Date.now();
      data.notaryRecords[id] = {
        id, companyId: req.user.companyId, title: title.slice(0, 120), docType,
        refType, refId, hash, algorithm: ALGO, note,
        createdBy: req.user.id, createdAt: now, deleted: false
      };
      persist();
      logOp(req.user, {
        action: 'CREATE', entity: 'NOTARY', entityId: id,
        summary: '单证哈希存证：' + title.slice(0, 120) + '（' + hash.slice(0, 16) + '…）',
        detail: { docType, refType, refId, algorithm: ALGO }
      });
      persist();
      res.json({ ok: true, record: data.notaryRecords[id] });
    } catch (e) { fail(res, e); }
  });

  // ---------- 列表（公司内隔离 + 过滤 + 分页） ----------
  app.get('/api/notary', authUser, (req, res) => {
    try {
      const q = req.query || {};
      let list = Object.values(data.notaryRecords || {})
        .filter(r => r && !r.deleted && r.companyId === req.user.companyId);
      if (q.docType) list = list.filter(r => r.docType === String(q.docType));
      if (q.keyword) {
        const k = String(q.keyword).trim().toLowerCase();
        list = list.filter(r =>
          (r.title || '').toLowerCase().includes(k) || (r.refId || '').toLowerCase().includes(k));
      }
      list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      const total = list.length;
      const { page, pageSize } = parsePage(q);
      const items = list.slice((page - 1) * pageSize, page * pageSize);
      res.json({ records: items, total, page, pageSize });
    } catch (e) { fail(res, e); }
  });

  // ---------- 详情 ----------
  app.get('/api/notary/:id', authUser, (req, res) => {
    try {
      const r = data.notaryRecords[req.params.id];
      if (!r || r.deleted) throw httpError(404, 'not_found');
      if (r.companyId !== req.user.companyId) throw httpError(403, 'forbidden');
      res.json({ record: r });
    } catch (e) { fail(res, e); }
  });

  // ---------- 验真（两种模式） ----------
  app.post('/api/notary/verify', authUser, (req, res) => {
    try {
      const b = req.body || {};
      // 模式 A：凭 id + 待验内容，比对记录里存的哈希（用于「这份文件是否被改过」）
      if (b.id) {
        const r = data.notaryRecords[b.id];
        if (!r || r.deleted) throw httpError(404, 'not_found');
        if (r.companyId !== req.user.companyId) throw httpError(403, 'forbidden');
        const content = (b.content !== undefined && b.content !== null) ? String(b.content) : '';
        if (!content) throw httpError(400, 'missing_content');
        const recomputed = sha256Hex(content);
        const match = constantTimeEqual(recomputed, r.hash);
        res.json({
          match, mode: 'record',
          record: { id: r.id, title: r.title, hash: r.hash, algorithm: r.algorithm },
          providedHash: recomputed
        });
        return;
      }
      // 模式 B：凭内容（或自带 hash）反查本公司是否存在匹配存证（用于「这份文件是否存过证」）
      let target = '';
      if (b.content !== undefined && b.content !== null && String(b.content).length) {
        target = sha256Hex(String(b.content));
      } else if (b.hash) {
        target = String(b.hash).trim().toLowerCase();
      }
      if (!target) throw httpError(400, 'missing_hash');
      const hit = Object.values(data.notaryRecords || {}).find(
        r => r && !r.deleted && r.companyId === req.user.companyId && r.hash === target);
      res.json({
        match: !!hit, mode: 'lookup', exists: !!hit,
        record: hit ? { id: hit.id, title: hit.title, hash: hit.hash, algorithm: hit.algorithm, createdAt: hit.createdAt } : null
      });
    } catch (e) { fail(res, e); }
  });

  // ---------- 撤销（主账户级） ----------
  app.delete('/api/notary/:id', authUser, requireMain, (req, res) => {
    try {
      const r = data.notaryRecords[req.params.id];
      if (!r || r.deleted) throw httpError(404, 'not_found');
      if (r.companyId !== req.user.companyId) throw httpError(403, 'forbidden');
      r.deleted = true;
      persist();
      logOp(req.user, {
        action: 'DELETE', entity: 'NOTARY', entityId: r.id,
        summary: '撤销单证存证：' + (r.title || '')
      });
      persist();
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  console.log('[routes] 单证哈希存证路由已注册（建/列/详情/验真/撤销，共 5 个端点）');
}

module.exports = register;
