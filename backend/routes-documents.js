// 端点组：单证中心（P1，方案文档 §3 P1）
// 由 server.js 末尾 require 注入，不改动 server.js 主体。
const { data, persist, newId } = require('./store');
const auth = require('./auth');
const { authUser, requireMain, requireAdmin, adminOnly } = auth;
const notify = require('./notify');
const trash = require('./trash');
const { httpError, logOp } = notify;
const mrRoutes = require('./routes-multirole'); // 可见判据复用 canViewAttachment，不另写一套
const roleLib = require('./roles-multirole');

// 单证类型与状态枚举（既有 11 值不变；§4 加法扩展 20 值）
const DOC_TYPES = ['SI', 'BL', 'AWB', 'MANIFEST', 'INSURANCE', 'PACKING', 'BOOKING', 'INOUT', 'INNER', 'BL_CONFIRM', 'OTHER',
  'INVOICE', 'MANDATE', 'CUSTOMS_DECL', 'SO', 'VGM', 'RELEASE_NOTE', 'EIR', 'BL_COPY', 'CO', 'PHOTO', 'WEIGH_SLIP',
  'GATE_PASS', 'RELEASE2', 'BARGE_MANIFEST', 'TERMINAL_CONF', 'OVERWEIGHT', 'TRUCK_WINDOW', 'CONTRACT_SIGN', 'DO', 'POD'];
const DOC_TYPE_NAMES = {
  SI: '托运书/订舱委托', BL: '提单', AWB: '空运单', MANIFEST: '舱单', INSURANCE: '保单', PACKING: '装箱单',
  BOOKING: '订舱委托书', INOUT: '进出仓通知单', INNER: '内装通知书', BL_CONFIRM: '提单确认', OTHER: '其他单证',
  INVOICE: '商业发票', MANDATE: '报关委托书', CUSTOMS_DECL: '报关单', SO: '订舱确认SO', VGM: 'VGM申报磅单',
  RELEASE_NOTE: '放箱凭证', EIR: '设备交接单EIR', BL_COPY: '提单副本', CO: '原产地证', PHOTO: '现场照片',
  WEIGH_SLIP: '过磅单', GATE_PASS: '闸口预约凭证', RELEASE2: '二放凭证', BARGE_MANIFEST: '驳船舱单',
  TERMINAL_CONF: '码头确认单', OVERWEIGHT: '超重限高申报', TRUCK_WINDOW: '限行通行凭证',
  CONTRACT_SIGN: '委托书签章件', DO: '提货单D/O', POD: 'POD签收单'
};
const STATUS = ['DRAFT', 'PENDING', 'ISSUED', 'VOID'];
const STATUS_NAMES = { DRAFT: '草稿', PENDING: '待签发', ISSUED: '已签发', VOID: '已作废' };
// 状态流转：允许的目标状态（VOID 可从任意非 VOID 进入）
const NEXT_STATUS = { DRAFT: ['PENDING', 'VOID'], PENDING: ['ISSUED', 'VOID'], ISSUED: ['VOID'], VOID: [] };

// 鉴权中间件：与 routes-numbering.js 同逻辑（authUser 未从 server.js 导出，本地复用）
function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.extra) Object.assign(body, e.extra);
  res.status((e && e.status) || 500).json(body);
}
function str(v, max) { const s = String(v == null ? '' : v).trim(); return max ? s.slice(0, max) : s; }

function isInternal(user) { return !!user && (user.role === 'ADMIN' || user.role === 'FORWARDER'); }
function roleArray(v) {
  if (!Array.isArray(v)) return [];
  const allowed = Object.keys(roleLib.ROLES);
  return Array.from(new Set(v.filter(x => allowed.indexOf(x) >= 0)));
}
function broadcastDoc(doc) {
  if (!doc || !doc.projectId) return;
  // 必须带 projectId：角色页按 m.projectId 过滤，缺字段会让所有项目的角色页一起误刷新。
  try { global.__broadcast(doc.projectId, { type: 'document', projectId: doc.projectId, docId: doc.id, stepKey: doc.stepKey, at: Date.now() }); }
  catch (e) { /* ignore */ }
}
/**
 * 单据可见判据：项目范围（创建者 / 管理员 / 项目成员）+ routes-multirole.canViewAttachment。
 * 移除原 `!d.projectId` 全员放行：无项目的存量单证只有创建者与管理员可见。
 */
/**
 * 单证是否与用户同公司（2026-12-15 跨租户修复）。
 * 背景：注册与建子账号一律写死 role:'FORWARDER'（server.js:308、routes-accounts.js:404），
 * 于是 isInternal 对每个租户账号都为 true；原 canViewDoc 里那句「isInternal 直接 return true」
 * 短路了后面全部归属校验，而 GET /api/documents 又只按 !deleted && canViewDoc 过滤、
 * 不带任何 companyId / projectId 条件 → 任一租户可读全库单证
 * （提单号、报关资料、fields 里的证件与银行信息）。
 * 本函数把「内部角色恒放行」重新限定在本公司边界内；归属取不到一律 fail-closed。
 */
function sameCompanyAsDoc(user, doc) {
  if (!user) return false;
  try { if (auth.isTruePlatformAdmin(user)) return true; } catch (e) { /* fallthrough */ }
  if (!doc || !doc.projectId) return false;
  const p = data.projects[doc.projectId];
  if (!p) return false;
  const o = data.users[p.ownerId];
  const docCo = o ? String(o.companyId || '') : '';     // owner 已注销 → 取不到归属
  const userCo = String(user.companyId || '');
  // 两侧都带公司归属且不相等 → 跨租户，拒绝。这是本修复要堵的洞：注册与建子账号
  // 必建公司（server.js:334-340），正常租户的项目 owner 都有 companyId，
  // 于是 A 公司账号拿不到 B 公司单证。
  if (userCo && docCo) return userCo === docCo;
  // 任一侧无公司归属（平台号 / 老数据 / owner 已注销）→ 保持既有「公司内恒可见」语义，
  // 不误伤存量单证与平台管理员建的公共项目。
  return true;
}
function canViewDoc(user, doc) {
  if (!user) return false;
  if (doc.createdBy === user.id) return true;          // 创建者始终可见自己的单据
  // 规格 §4：ADMIN / FORWARDER 为公司内部角色，恒放行（不限于项目成员/参与方）。
  // 注意：仍保留下面的 `!doc.projectId` 拦截，不对无项目单据全员放行。
  // 2026-12-15：恒放行之前必须先过公司边界，否则「内部角色」等于全库放行。
  if (isInternal(user) && sameCompanyAsDoc(user, doc)) return true;
  if (!doc.projectId) return false;                     // 不再全员放行
  const project = data.projects[doc.projectId] || { id: doc.projectId };
  // 项目范围：内部成员（data.members）或外部参与方（project.participants）才算在项目内；
  // 外部角色不在 data.members，若只按成员表过滤会把协作方全部误挡在门外。
  const isMember = Object.values(data.members || {}).some(m => !m.deleted && m.projectId === doc.projectId && m.userId === user.id);
  const isParticipant = ((project.participants || []).some(pt => !pt.removed && pt.userId === user.id));
  if (!isMember && !isParticipant) return false;
  const step = mrRoutes.findStep(doc.projectId, doc.stepKey);
  // 单证的 producerRole / visibleToRoles 与节点归属合并后交给统一判据；ADMIN/FORWARDER 由判据恒放行。
  const probe = {
    ownerType: doc.producerRole || (step && step.ownerType) || null,
    approvalFor: (step && step.approvalFor) || null,
    visibleToRoles: (Array.isArray(doc.visibleToRoles) && doc.visibleToRoles.length)
      ? doc.visibleToRoles : ((step && step.visibleToRoles) || [])
  };
  return mrRoutes.canViewAttachment(user, project, probe, mrRoutes.resolveRoles(project, user));
}
function viewDoc(doc, user) {
  // 2026-12-15：脱敏同样要过公司边界——跨公司可见者（如项目参与方）不得拿到明文 fields。
  if (isInternal(user) && sameCompanyAsDoc(user, doc)) return doc;
  const out = Object.assign({}, doc);
  out.fields = roleLib.maskSensitiveFields(doc.fields || {});
  return out;
}

module.exports = function register(app) {

  // 1. GET /api/documents —— 列表（管理员看全部，成员看自己参与项目的；支持 projectId/docType 过滤）
  app.get('/api/documents', authUser, notify.requireModule('documents'), (req, res) => {
    let list = Object.values(data.documents || {}).filter(d => !d.deleted && canViewDoc(req.user, d));
    const qp = String(req.query.projectId || '');
    if (qp) list = list.filter(d => d.projectId === qp);
    const qt = String(req.query.docType || '');
    if (qt) list = list.filter(d => d.docType === qt);
    // 按流程节点过滤（重构批次 §2：节点内创建的单证自动归入该节点；留空=全部）
    const qk = String(req.query.stepKey || '');
    if (qk) list = list.filter(d => String(d.stepKey || '') === qk);
    list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    res.json({
      documents: list.map(d => viewDoc(d, req.user)),
      docTypes: DOC_TYPES.map(k => ({ key: k, name: DOC_TYPE_NAMES[k] })),
      statuses: STATUS.map(k => ({ key: k, name: STATUS_NAMES[k] }))
    });
  });

  // 2. POST /api/documents —— 新建
  app.post('/api/documents', authUser, notify.requireModule('documents'), (req, res) => {
    try {
      const b = req.body || {};
      const docType = String(b.docType || '');
      if (DOC_TYPES.indexOf(docType) < 0) throw httpError(400, 'invalid_doc_type');
      const title = str(b.title, 120);
      if (!title) throw httpError(400, 'invalid_title');
      const now = Date.now();
      const id = newId('doc');
      // 2026-12-15：POST 原先完全不校验 projectId 归属，任意登录用户可把单证
      // 挂到别家公司的订单上（跨租户写入 / 污染对方流程节点 / 伪造单证）。
      const newPid = str(b.projectId, 40);
      if (newPid && !sameCompanyAsDoc(req.user, { projectId: newPid })) throw httpError(404, 'not_found');
      const doc = {
        id, projectId: newPid, docType, refNo: str(b.refNo, 60), title,
        stepKey: str(b.stepKey, 40), // 流程节点键（重构批次 §2）：节点内创建即自动归档到该节点
        status: 'DRAFT', issuer: str(b.issuer, 80), issueTo: str(b.issueTo, 80),
        issuedAt: null, submittedTo: null, submittedAt: null, note: str(b.note, 500), files: [],
        fields: (b.fields && typeof b.fields === 'object' && !Array.isArray(b.fields)) ? b.fields : {}, // 单单一致比对用的结构化关键字段
        // 单据角色化：制作方缺省 FORWARDER；producerRef 内部 userId / 外部 share:<code>。
        producerRole: roleArray([b.producerRole || 'FORWARDER'])[0] || 'FORWARDER',
        producerRef: str(b.producerRef, 80) || req.user.id,
        visibleToRoles: roleArray(b.visibleToRoles),
        createdBy: req.user.id, createdAt: now, updatedAt: now, deleted: false
      };
      data.documents[id] = doc;
      persist();
      logOp(req.user, {
        action: 'CREATE', entity: 'DOCUMENT', entityId: id,
        summary: '新建单证 ' + title + '（' + docType + '）', detail: { docType, refNo: doc.refNo }
      });
      persist();
      res.json({ document: viewDoc(doc, req.user) });
    } catch (e) { fail(res, e); }
  });

  // 3. PUT /api/documents/:id —— 更新（status 走专用流转端点，此处不接受）
  app.put('/api/documents/:id', authUser, notify.requireModule('documents'), (req, res) => {
    try {
      const doc = data.documents[req.params.id];
      if (!doc || doc.deleted || !notify.canMutateProjectRecord(req.user, doc)) throw httpError(404, 'not_found');
      if (!canViewDoc(req.user, doc)) throw httpError(403, 'forbidden');
      const b = req.body || {};
      if (b.producerRole !== undefined) doc.producerRole = roleArray([b.producerRole])[0] || doc.producerRole;
      if (b.producerRef !== undefined) doc.producerRef = str(b.producerRef, 80);
      if (b.visibleToRoles !== undefined) doc.visibleToRoles = roleArray(b.visibleToRoles);
      if (b.docType !== undefined) { if (DOC_TYPES.indexOf(String(b.docType)) < 0) throw httpError(400, 'invalid_doc_type'); doc.docType = String(b.docType); }
      if (b.refNo !== undefined) doc.refNo = str(b.refNo, 60);
      if (b.title !== undefined) { const t = str(b.title, 120); if (!t) throw httpError(400, 'invalid_title'); doc.title = t; }
      if (b.projectId !== undefined) {
        // 2026-12-15：改挂项目要校验**新**项目的归属。原先直接赋值——判权用的是
        // 改之前的 projectId（原单证无 projectId 时 canMutateProjectRecord 还直接放行），
        // 于是可先建无归属单证再 PUT 改挂到任意公司项目，构成完整跨租户写原语。
        const np = str(b.projectId, 40);
        if (np && !sameCompanyAsDoc(req.user, { projectId: np })) throw httpError(404, 'not_found');
        doc.projectId = np;
      }
      if (b.stepKey !== undefined) doc.stepKey = str(b.stepKey, 40);
      if (b.issuer !== undefined) doc.issuer = str(b.issuer, 80);
      if (b.issueTo !== undefined) doc.issueTo = str(b.issueTo, 80);
      if (b.note !== undefined) doc.note = str(b.note, 500);
      if (b.fields !== undefined && typeof b.fields === 'object' && !Array.isArray(b.fields)) doc.fields = b.fields;
      doc.updatedAt = Date.now();
      persist();
      logOp(req.user, { action: 'UPDATE', entity: 'DOCUMENT', entityId: doc.id, summary: '修改单证 ' + doc.title });
      persist();
      res.json({ document: viewDoc(doc, req.user) });
    } catch (e) { fail(res, e); }
  });

  // 4. POST /api/documents/:id/status —— 状态流转（含合法性校验）
  app.post('/api/documents/:id/status', authUser, notify.requireModule('documents'), (req, res) => {
    try {
      const doc = data.documents[req.params.id];
      if (!doc || doc.deleted || !notify.canMutateProjectRecord(req.user, doc)) throw httpError(404, 'not_found');
      if (!canViewDoc(req.user, doc)) throw httpError(403, 'forbidden');
      const to = String((req.body || {}).to || '');
      if (STATUS.indexOf(to) < 0) throw httpError(400, 'invalid_status');
      const allowed = NEXT_STATUS[doc.status] || [];
      if (allowed.indexOf(to) < 0) throw httpError(409, 'status_transition_not_allowed');
      const prev = doc.status;
      doc.status = to;
      if (to === 'ISSUED' && !doc.issuedAt) doc.issuedAt = Date.now();
      if (to === 'VOID') doc.voidedAt = Date.now();
      doc.updatedAt = Date.now();
      persist();
      logOp(req.user, {
        action: 'DOC_STATUS', entity: 'DOCUMENT', entityId: doc.id,
        summary: '单证状态 ' + (STATUS_NAMES[prev] || prev) + ' → ' + (STATUS_NAMES[to] || to), detail: { from: prev, to }
      });
      persist();
      broadcastDoc(doc);
      res.json({ document: viewDoc(doc, req.user) });
    } catch (e) { fail(res, e); }
  });

  // 4b. POST /api/documents/:id/submit —— 提交船司 / 报关（触发重签第三闸，§7.2 / §9.0 AC32）
  // 语义：单证除"签发给客户(ISSUED)"外，还有"已交船司系统 / 已报关申报"这一更高管控态。
  // 一旦提交，submittedTo/submittedAt 必有值，重签三闸据此判为不可自动重签、转「待改单」。
  app.post('/api/documents/:id/submit', authUser, notify.requireModule('documents'), (req, res) => {
    try {
      const doc = data.documents[req.params.id];
      if (!doc || doc.deleted || !notify.canMutateProjectRecord(req.user, doc)) throw httpError(404, 'not_found');
      if (!canViewDoc(req.user, doc)) throw httpError(403, 'forbidden');
      const to = String((req.body || {}).to || '');
      if (['carrier', 'customs'].indexOf(to) < 0) throw httpError(400, 'invalid_submit_target');
      doc.submittedTo = to;
      doc.submittedAt = Date.now();
      doc.updatedAt = Date.now();
      persist();
      logOp(req.user, {
        action: 'DOC_SUBMIT', entity: 'DOCUMENT', entityId: doc.id,
        summary: '单证提交' + (to === 'carrier' ? '船司' : '报关'), detail: { submittedTo: to }
      });
      persist();
      broadcastDoc(doc);
      res.json({ document: viewDoc(doc, req.user) });
    } catch (e) { fail(res, e); }
  });

  // 5. DELETE /api/documents/:id —— 软删
  app.delete('/api/documents/:id', authUser, notify.requireModule('documents'), (req, res) => {
    // 2026-12-15：原实现无 try/catch 且连写 3 次 persist()。trash.mark 抛错时请求悬挂
    // 无响应、且单证已软删已落盘 → 删成功但回收站无记录 = 无法恢复。收敛为单次落盘。
    try {
      const doc = data.documents[req.params.id];
      if (!doc || doc.deleted || !notify.canMutateProjectRecord(req.user, doc)) return res.status(404).json({ error: 'not_found' });
      if (!canViewDoc(req.user, doc)) return res.status(403).json({ error: 'forbidden' });
      doc.deleted = true; doc.updatedAt = Date.now();
      trash.mark('document', doc.id, req.user, { projectId: doc.projectId });
      logOp(req.user, { action: 'DELETE', entity: 'DOCUMENT', entityId: doc.id, summary: '删除单证 ' + doc.title });
      persist();
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  console.log('[routes] 单证中心路由已注册（5 个端点）');
};
// 单证可见判据导出（2026-11-26 P0）：单证导出端点必须与列表端点共用同一判据，
// 否则「列表看不到却能被导出」= 越权。导出函数不改行为，仅供 routes-doctpl 复用。
module.exports.canViewDoc = canViewDoc;
