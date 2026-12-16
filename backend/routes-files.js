// 第六期 · 附件 / 登录日志 / 邮件通道（site-spec-p6-delta-attachment-log）
// P1-3（外部评审整改）：附件字节落磁盘（storage.js），data.json 只存元数据；启动幂等迁移见文件末尾。
// 附件：POST/GET/DELETE（按 companyId 做数据范围，公司成员共享）
// 登录日志：GET（仅主账户，按公司过滤）
// 邮件通道：POST（node 内置 https 调外部 API，零 npm 依赖；未配置则 demo 降级，与 P5 短信同约定）
//
// 依赖单向：store ← notify ← routes-files；不反向、不引第三方。
const https = require('https');
const { data, persist, newId } = require('./store');
const auth = require('./auth');
const { authUser, requireMain, requireAdmin, adminOnly } = auth;
const notify = require('./notify');
const { wrapAsync } = notify; // async handler 的 rejected Promise 转发给全局错误中间件（否则进程崩溃）
const storage = require('./storage'); // P1-3：附件字节落磁盘，data.json 只存元数据
const membership = require('./routes-membership'); // P10：存盘配额闸门与 usedBytes 维护（该文件不反向依赖本文件，无循环 require）
const { httpError, requireModule } = notify;

// ================= 鉴权中间件（本地实现，模式同 routes-accounts.js / routes-integration.js）=================
/** 仅主账户 */

function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.extra) Object.assign(body, e.extra);
  res.status((e && e.status) || 500).json(body);
}

// ================= 常量 =================
const MAX_FILE_BYTES = 10 * 1024 * 1024;   // 单文件硬上限 10MB（base64 体积更小，按解码后字节计）
// P10 起公司总量闸改读 company.storageQuotaBytes（FREE 档 = 100MB = 本常量，存量零行为变化）；
// 本常量保留作兼容参照（可能被别处引用），不再作为上传闸门。
const MAX_TOTAL_BYTES = 100 * 1024 * 1024; // 单公司附件总量告警阈值 100MB
const ALLOWED_REF_TYPES = ['order', 'document', 'customer', 'project', 'bill', 'claim', 'inquiry'];

// 保留：按公司汇总附件字节（可能被别处引用）。配额闸已改走 membership.getQuotaBytes /
// company.storageUsedBytes（P10），本函数不再参与上传过闸。
function companyAttachmentBytes(companyId) {
  return Object.values(data.attachments || {})
    .filter(a => a && !a.deleted && a.companyId === companyId)
    .reduce((s, a) => s + (Number(a.size) || 0), 0);
}

// ================= 邮件（node 内置 https，零依赖）=================
/**
 * 调外部 HTTP 邮件 API 发送。未配置 EMAIL_API_URL 时返回 demo（不实际发送），与 P5 短信降级约定一致。
 * 配置：环境变量 EMAIL_API_URL（完整 URL）、EMAIL_API_KEY（Bearer Token）。
 */
const EMAIL_TIMEOUT_MS = 10000; // 邮件 API 响应超时（ms），与 notify.js sendEmailNotify 同口径

function sendEmail({ to, subject, text }) {
  const url = process.env.EMAIL_API_URL;
  const key = process.env.EMAIL_API_KEY;
  if (!url) return Promise.resolve({ ok: false, demo: true, note: 'EMAIL_API_URL 未配置，邮件通道处于 demo（不实际发送）' });
  let u;
  try { u = new URL(url); } catch (e) { return Promise.resolve({ ok: false, demo: true, note: 'EMAIL_API_URL 非法' }); }
  const body = JSON.stringify({ to, subject, text });
  const opts = {
    method: 'POST',
    hostname: u.hostname,
    port: u.port || (u.protocol === 'https:' ? 443 : 80),
    path: u.pathname + u.search,
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      ...(key ? { 'Authorization': 'Bearer ' + key } : {})
    }
  };
  return new Promise((resolve) => {
    // 2026-12-15：邮件 API 必须有超时。原实现只有 end/error 两个 settle 出口，
    // 对端挂起时 Promise 永不 settle → 通知链被拖死。10s 未响应即结算失败并销毁连接；
    // settled 守卫保证 end/error/timeout 三路只结算一次。
    let settled = false, timer = null;
    const done = (v) => { if (settled) return; settled = true; if (timer) clearTimeout(timer); resolve(v); };
    const req = https.request(opts, (r) => {
      let buf = '';
      r.on('data', (c) => { buf += c; });
      r.on('end', () => done({ ok: r.statusCode >= 200 && r.statusCode < 300, status: r.statusCode, body: buf.slice(0, 500) }));
    });
    timer = setTimeout(() => { done({ ok: false, demo: false, error: 'email_timeout' }); try { req.destroy(); } catch (e) {} }, EMAIL_TIMEOUT_MS);
    if (timer.unref) timer.unref();
    req.on('error', (e) => done({ ok: false, demo: false, error: String(e.message || e) }));
    req.write(body);
    req.end();
  });
}

// ================= 计费吨规则（P6 多箱明细）=================
/**
 * 取当前启用中的计费吨规则（取第一条 enabled）。无规则时返回 null（调用方按 MAX 兜底）。
 */
function enabledChargeTonRule() {
  return Object.values(data.chargeTonRules || {}).find(r => r && r.enabled) || null;
}
/**
 * 计费吨 = MAX(毛重吨, 体积) 或 毛重吨×系数 + 体积×系数（site-spec-p6-delta-box-detail §2）。
 * 毛重单位为 kg，换算吨除以 1000；体积单位 CBM。
 */
function computeChargeableTon(box, rule) {
  const gw = Number(box.grossWeight) || 0;
  const vol = Number(box.volume) || 0;
  if (!rule || rule.mode === 'MAX') return Math.max(gw / 1000, vol);
  const wr = Number(rule.weightRatio) || 1;
  const vr = Number(rule.volumeRatio) || 1;
  return gw / 1000 * wr + vol * vr;
}

// ================= 端点 =================
function register(app) {

  // ---------- 附件：按公司共享 ----------
  app.post('/api/attachments', authUser, (req, res) => {
    try {
      const b = req.body || {};
      const refType = String(b.refType || '').trim();
      const refId = String(b.refId || '').trim();
      const fileName = String(b.fileName || '').trim();
      const data64 = String(b.data || '');
      if (!refType || !refId || !fileName) throw httpError(400, 'missing_fields');
      if (ALLOWED_REF_TYPES.indexOf(refType) < 0) throw httpError(400, 'invalid_ref_type');
      if (!/^data:/.test(data64) && !/^[A-Za-z0-9+/=]+$/.test(data64)) throw httpError(400, 'invalid_data');
      // 体积：base64 解码后字节数 ≈ 长度 * 0.75
      const bytes = Math.floor(data64.replace(/^data:.*?;base64,/, '').length * 0.75);
      if (bytes <= 0) throw httpError(400, 'empty_file');
      if (bytes > MAX_FILE_BYTES) throw httpError(413, 'file_too_large', { maxMB: 10 });
      const companyId = req.user.companyId || '__none__';
      // P10 存盘配额闸（site-spec-p10-membership §4.6）：公司总量上限由常量 MAX_TOTAL_BYTES
      // 改为读 company.storageQuotaBytes（FREE=100MB，与旧常量等价 → 存量公司零行为变化）。
      // 安全底线：noQuota 仅作模型字段由服务端内部设置，**绝不接受客户端传入**
      // （否则任何用户可借 noQuota 绕过配额）；对账统计同样排除 noQuota。
      const company = data.companies[companyId] || null;
      // P1-2：上传闸在读 quota 前先惰性回收「已过期套餐」配额（与 GET /company/plan|storage 同一判据）。
      // 命中回收则 persist（回收后配额回落，后续 413 拒绝按回收后口径生效，关闭第三套配额口径）。
      if (membership.reconcileExpiredPlan(company)) persist();
      const quota = membership.getQuotaBytes(company);
      const used = Number(company && company.storageUsedBytes) || 0;
      if (used + bytes > quota) {
        throw httpError(413, 'quota_exceeded', {
          usedBytes: used, quotaBytes: quota, remaining: Math.max(0, quota - used),
          maxMB: Math.round(quota / (1024 * 1024)) // 兼容旧契约字段（FREE 档 = 100）
        });
      }
      const id = newId('att');
      const mime = (/^data:(.*?);/.exec(data64) || [])[1] || 'application/octet-stream';
      // P1-3：字节先落盘再落库——data.json 只存元数据（storage/path/size/mime），
      // 不再存 data(base64)。盘写失败抛 500 storage_write_failed，此时尚未建库记录，
      // 不会留下「库里有、盘上没有」的半条状态。
      const relPath = storage.save(companyId, id, data64);
      // 单据角色化（site-spec-doc-ownership §5）：docId/producerRole/projectId 为可选加法元数据。
      // producerRole 只允许 ROLES 枚举值，防任意字符串污染角色过滤判据。
      const ROLES = require('./roles-multirole').ROLES;
      const docId = b.docId == null || String(b.docId).trim() === '' ? null : String(b.docId).trim().slice(0, 40);
      const producerRole = b.producerRole === undefined ? null
        : (Object.keys(ROLES).indexOf(String(b.producerRole)) >= 0 ? String(b.producerRole) : null);
      const projectId = b.projectId == null || String(b.projectId).trim() === '' ? null : String(b.projectId).trim().slice(0, 40);
      data.attachments[id] = {
        id, companyId, refType, refId, fileName,
        docId, producerRole, projectId,
        mime, size: bytes,
        storage: 'disk', path: relPath,
        uploadedBy: req.user.id, uploadedByName: req.user.name || req.user.phone,
        createdAt: Date.now(), deleted: false
      };
      membership.addStorageUsed(company, bytes); // P10：上传成功维护公司已用字节（company 为空则助手内部跳过，不报错）
      persist();
      res.json({ ok: true, id, size: bytes });
    } catch (e) { fail(res, e); }
  });

  // 列表（仅元数据，不含 base64，避免大体积回传）
  app.get('/api/attachments', authUser, (req, res) => {
    try {
      const refType = String(req.query.refType || '').trim();
      const refId = String(req.query.refId || '').trim();
      const companyId = req.user.companyId;
      const list = Object.values(data.attachments || {})
        .filter(a => a && !a.deleted && a.companyId === companyId && (!refType || a.refType === refType) && (!refId || a.refId === refId))
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
        .map(a => ({
          id: a.id, refType: a.refType, refId: a.refId, fileName: a.fileName,
          mime: a.mime, size: a.size, uploadedByName: a.uploadedByName || '',
          createdAt: a.createdAt || 0
        }));
      res.json({ attachments: list });
    } catch (e) { fail(res, e); }
  });

  // 取单条（含 base64，供前端下载/预览）
  app.get('/api/attachments/:id', authUser, (req, res) => {
    try {
      const a = data.attachments[req.params.id];
      if (!a || a.deleted) throw httpError(404, 'not_found');
      if (a.companyId !== req.user.companyId) throw httpError(403, 'forbidden');
      // P1-3：盘上存储的记录读文件重组 data-URL 塞回 attachment.data，前端无感；
      // 老数据（未迁移、仍带 a.data）原样返回。响应结构一字未改。
      let out = a;
      if (a.path && !a.data) {
        const buf = storage.read(a.path); // 读失败 → 404 storage_not_found / 500，不裸抛
        out = Object.assign({}, a, {
          data: 'data:' + (a.mime || 'application/octet-stream') + ';base64,' + buf.toString('base64')
        });
      } else if (a.storage === 'step-ref' && !a.data) {
        // AQ-1 配套：门户免登上传的字节只存一份在 step.attachmentsJson，data.attachments 仅元数据。
        // 不回读该引用时后台下载按钮拿到无 data 的对象直接报「下载失败」（admin/index.html:5888）。
        // 回读前复用 canAccessAttachmentProject（FORWARDER 公司边界 / 外部角色项目参与关系），
        // 避免伪造 companyId 的同一公司账号读到不属于本项目的字节；与多角色端点同一判据，不另写一套。
        const p = a.projectId ? data.projects[a.projectId] : null;
        if (p && !require('./routes-multirole').canAccessAttachmentProject(req.user, p)) throw httpError(403, 'forbidden');
        const hitStep = Object.values(data.steps || {}).find(s => s && !s.deleted && s.id === a.refId && s.projectId === a.projectId)
          || Object.values(data.laneSteps || {}).find(s => s && !s.deleted && s.id === a.refId && s.projectId === a.projectId);
        let refs = [];
        try { refs = JSON.parse((hitStep && hitStep.attachmentsJson) || '[]'); } catch (e) { refs = []; }
        const hit = Array.isArray(refs) && refs.find(x => x && !x.deleted && x.attachmentId === a.id && x.data);
        if (hit) out = Object.assign({}, a, { data: hit.data });
      }
      res.json({ attachment: out });
    } catch (e) { fail(res, e); }
  });

  app.delete('/api/attachments/:id', authUser, (req, res) => {
    try {
      const a = data.attachments[req.params.id];
      if (!a || a.deleted) throw httpError(404, 'not_found');
      if (a.companyId !== req.user.companyId) throw httpError(403, 'forbidden');
      a.deleted = true;
      // P10：软删同步释放公司已用字节（下限截 0，防历史漂移扣成负数）
      membership.subStorageUsed(data.companies[a.companyId] || null, a.size || 0);
      persist();
      // P1-3：软删同步清盘（配额语义不变——companyAttachmentBytes 本就排除 deleted）。
      // 删文件失败不阻断软删（库状态已生效），仅记日志，残留文件由运维清理。
      if (a.path) {
        try { storage.remove(a.path); }
        catch (e) { console.warn('[attachments] 删除附件文件失败（不影响软删）:', a.path, (e && e.code) || e); }
      }
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  // ---------- 登录日志：仅主账户，按公司过滤 ----------
  app.get('/api/login-logs', authUser, requireMain, (req, res) => {
    try {
      const from = String(req.query.from || '').trim();
      const to = String(req.query.to || '').trim();
      const fTs = from ? new Date(from + 'T00:00:00').getTime() : 0;
      const tTs = to ? new Date(to + 'T23:59:59.999').getTime() : Date.now() + 1e9;
      const companyId = req.user.companyId;
      const list = Object.values(data.loginLogs || {})
        .filter(l => {
          if (!l) return false;
          // 仅本公司的用户日志；额外排除已注销账号的历史日志（数据不删，仅查询层隐藏，保合规审计）
          const u = data.users[l.userId];
          if (!u || u.deleted) return false;
          if (companyId && u.companyId !== companyId) return false;
          const at = l.at || 0;
          return at >= fTs && at <= tTs;
        })
        .sort((a, b) => (b.at || 0) - (a.at || 0))
        .slice(0, 500)
        .map(l => ({
          id: l.id, userId: l.userId, phone: l.phone || '', ip: l.ip || '',
          ua: (l.ua || '').slice(0, 120), ok: !!l.ok, at: l.at || 0
        }));
      res.json({ logs: list });
    } catch (e) { fail(res, e); }
  });

  // ---------- 邮件通道：仅主账户，外部 HTTP API（零依赖）----------
  app.post('/api/notify/email', authUser, requireMain, wrapAsync(async (req, res) => {
    try {
      const b = req.body || {};
      const to = String(b.to || '').trim();
      const subject = String(b.subject || '').trim();
      const text = String(b.text || '');
      if (!to || !subject) throw httpError(400, 'missing_fields');
      const r = await sendEmail({ to, subject, text });
      if (r.demo) return res.json({ ok: false, demo: true, note: r.note });
      res.json({ ok: r.ok, status: r.status || null, error: r.error || null });
    } catch (e) { fail(res, e); }
  }));

  // ---------- 计费吨规则（主账户配置）----------
  app.get('/api/charge-ton-rules', authUser, (req, res) => {
    try {
      const list = Object.values(data.chargeTonRules || {})
        .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      res.json({ rules: list });
    } catch (e) { fail(res, e); }
  });
  app.post('/api/charge-ton-rules', authUser, requireMain, (req, res) => {
    try {
      const b = req.body || {};
      const name = String(b.name || '').trim();
      if (!name) throw httpError(400, 'missing_fields');
      const mode = (b.mode === 'W+V') ? 'W+V' : 'MAX';
      const id = newId('ctr');
      data.chargeTonRules[id] = {
        id, name, mode,
        weightRatio: mode === 'W+V' ? (Number(b.weightRatio) || 1) : 1,
        volumeRatio: mode === 'W+V' ? (Number(b.volumeRatio) || 1) : 1,
        enabled: b.enabled !== false, createdAt: Date.now()
      };
      persist();
      res.json({ ok: true, rule: data.chargeTonRules[id] });
    } catch (e) { fail(res, e); }
  });
  app.put('/api/charge-ton-rules/:id', authUser, requireMain, (req, res) => {
    try {
      const r = data.chargeTonRules[req.params.id];
      if (!r) throw httpError(404, 'not_found');
      const b = req.body || {};
      if (b.name !== undefined) r.name = String(b.name).trim();
      if (b.mode !== undefined) r.mode = (b.mode === 'W+V') ? 'W+V' : 'MAX';
      if (r.mode === 'W+V') {
        if (b.weightRatio !== undefined) r.weightRatio = Number(b.weightRatio) || 1;
        if (b.volumeRatio !== undefined) r.volumeRatio = Number(b.volumeRatio) || 1;
      }
      if (b.enabled !== undefined) r.enabled = !!b.enabled;
      persist();
      res.json({ ok: true, rule: r });
    } catch (e) { fail(res, e); }
  });
  app.delete('/api/charge-ton-rules/:id', authUser, requireMain, (req, res) => {
    try {
      if (!data.chargeTonRules[req.params.id]) throw httpError(404, 'not_found');
      delete data.chargeTonRules[req.params.id];
      persist();
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  // ---------- 多箱明细（订单运单，按启用规则回填计费吨）----------
  function projGuard(req, res) {
    const p = data.projects[req.params.pid];
    if (!p || p.deleted) { res.status(404).json({ error: 'not_found' }); return null; }
    // 用统一的项目归属判据（按 companyId / dataScope 收口，已确认按公司边界过滤），
    // 移除原先 `req.user.isMain` 直接放行的越权短路——注册用户默认 isMain=true，
    // 该短路会让任意主账户读写任意公司任意项目的箱明细（跨租户 IDOR）。
    if (!notify.canMutateProjectRecord(req.user, { projectId: p.id })) { res.status(404).json({ error: 'not_found' }); return null; }
    return p;
  }
  app.put('/api/projects/:pid/shipment/boxes', authUser, requireModule('orders'), (req, res) => {
    try {
      if (!projGuard(req, res)) return;
      const pid = req.params.pid;
      const arr = Array.isArray(req.body && req.body.boxes) ? req.body.boxes : [];
      if (arr.length > 200) throw httpError(400, 'too_many_boxes');
      const rule = enabledChargeTonRule();
      const boxes = arr.map((b, i) => ({
        idx: i,
        containerNo: String(b.containerNo || '').trim().slice(0, 40),
        sealNo: String(b.sealNo || '').trim().slice(0, 40),
        containerType: String(b.containerType || '').trim().slice(0, 20),
        packages: Math.max(0, Number(b.packages) || 0),
        grossWeight: Math.max(0, Number(b.grossWeight) || 0),
        volume: Math.max(0, Number(b.volume) || 0),
        vgmWeight: Math.max(0, Number(b.vgmWeight) || 0),
        chargeableTon: Math.round(computeChargeableTon(b, rule) * 1000) / 1000
      }));
      const cur = data.shipments[pid] || { projectId: pid, updatedAt: 0, deleted: false };
      cur.boxes = boxes;
      cur.updatedAt = Date.now();
      data.shipments[pid] = cur;
      persist();
      if (global.__broadcast) global.__broadcast(pid, { type: 'changed', projectId: pid, entity: 'shipment', id: pid, at: cur.updatedAt });
      res.json({ ok: true, shipment: cur });
    } catch (e) { fail(res, e); }
  });
}

// ================= P1-3 启动迁移：base64 → 磁盘（幂等）=================
// 背景：外部评审要求附件字节不得进 data.json。历史记录仍带 a.data，启动时搬一次：
//   · 条件 a.data && !a.path && !a.deleted —— 已迁移（有 path）自动跳过，重复启动零副作用；
//   · 单条失败只跳过该条并记日志（保留 base64 原样，下次启动重试），不影响其余记录与启动；
//   · 全程不删数据：先写盘成功，才 delete a.data，崩溃最坏是「盘上有、库里还有」，下次迁移自动收敛。
function migrateAttachmentsToDisk() {
  let migrated = 0, failed = 0;
  try {
    Object.values(data.attachments || {}).forEach(a => {
      if (!a || a.deleted || !a.data || a.path) return;
      try {
        const relPath = storage.save(a.companyId || '__none__', a.id, a.data);
        a.path = relPath;
        a.storage = 'disk';
        delete a.data;
        migrated++;
      } catch (e) {
        failed++;
        console.warn('[migrate] 附件迁移失败，跳过（保留 base64 原样，下次启动重试）:', a.id, (e && e.code) || e);
      }
    });
    if (migrated > 0) persist();
  } catch (e) {
    console.warn('[migrate] 附件 base64 → 磁盘迁移整体异常（不影响启动）:', e.message);
    return;
  }
  console.log('[migrate] 附件 base64 → 磁盘迁移完成：迁移 ' + migrated + ' 条' +
    (failed ? '，失败 ' + failed + ' 条' : '') + '（幂等，已迁移记录自动跳过）');
}

module.exports = register;
module.exports.migrateAttachmentsToDisk = migrateAttachmentsToDisk;
