// 第三期路由 · 组 A 对外数据服务（A1–A8）（site-spec-v3-delta §5.4 / §5.5 / §6.2 / §6.3）
// 由 server.js 末尾 `require("./routes-openapi")(app);` 注入，**不改动 server.js 主体**（§8.1-1）。
//
// —— 两条鉴权通道，互不混用（§5.4 组 A 表）——
//   管理通道 A1–A4：Authorization: Bearer <JWT> → authUser → adminOnly → handler
//   开放通道 A5–A8：X-Api-Key: <plainKey>      → apiKeyGuard → requireScope → handler
//   · 开放通道不挂 authUser、不读 Authorization；管理通道不读 X-Api-Key。
//     任一通道收到另一通道的凭证，一律按「缺失本通道凭证」处理。
//   · 开放通道的数据范围来自**密钥签发人** users[key.createdBy].dataScope（visibleProjectIds）。
//   · 注册顺序：A1–A4 先于 A5–A8（§8.1-10）。
//
// —— 调用日志（§5.5）——
//   任何进入 /api/open/v1/* 的请求，无论鉴权成败、业务成败，一律写一条 apiCallLogs。
//   实现方式：openAudit 中间件挂在 apiKeyGuard **之前**，包裹 res.json / res.send，
//   在响应真正发出前落库（覆盖 200/400/401/403/429/5xx，含各 handler 内 fail() 的分支）。
//   不记录 query string 与请求体（防令牌/敏感数据入库），只记 method + 规范化 path。
//
// —— 依赖（单向无循环，§8.1-4）——
//   store ← notify ← integrations / stats / fin ← routes-openapi ← server
//   共享工具（httpError/logOp/visibleProjectIds/parsePage/dayOf/validDate/round2）全部取自 notify.js，
//   **不新建 common.js**（§8.1-3）；不引入任何 npm 包，密钥随机数走 Node 内置 crypto（§8.1-6）。
const crypto = require('crypto');
const { data, persist, newId } = require('./store');
const auth = require('./auth');
const { authUser, requireMain, requireAdmin, adminOnly } = auth;
const notify = require('./notify');
const { wrapAsync } = notify; // async handler 的 rejected Promise 转发给全局错误中间件（否则进程崩溃）
const integrations = require('./integrations'); // A8 实时运价转调 P2 适配层
const stats = require('./stats');               // balanceCny：与 S1/S2/R2 同一套余额口径
const fin = require('./fin');                   // billStatusCn：账单状态中文名唯一来源，避免多处复制漂移
const rl = require('./ratelimit');              // 第四期：匿名公开调用的 IP 限流
const { httpError, logOp, visibleProjectIds, validDate, dayOf, round2 } = notify;

// public:read 是第四期新增的**唯一可自助申请**的 scope。
// 它刻意不带任何租户数据权限：自助签发的密钥拿不到 orders / bills，
// 只能用于公开工具（目的港、承诺验证、情报、单单一致等）。
// 理由：自助申请无法验证对方身份，给它租户数据的读权限等于开了一个后门。
const API_SCOPES = ['orders:read', 'bills:read', 'rates:read', 'public:read'];
// 自助申请的密钥固定 30 天过期。自动化流程里没有人会记得轮换密钥，
// 所以让密钥自己过期，是防止「三年前发的 key 还在用」的唯一办法。
const SELF_SERVICE_TTL_MS = 30 * 24 * 3600 * 1000;
const SELF_SERVICE_RATE = 120;
const BILL_STATUSES = ['UNINVOICED', 'INVOICED', 'WRITEOFF'];
const DIRECTIONS = ['AR', 'AP'];
const KEY_NAME_MAX = 50;
const RATE_MIN = 1, RATE_MAX = 600, RATE_DEFAULT = 60;
const RATE_WINDOW_MS = 60000;
const CALL_LOG_MAX = 5000;
const SHORT_TEXT_MAX = 100;

// ================= 管理通道中间件（逐字复制 routes-stats.js / routes-integration.js 既有模式，§8.1-2）=================
function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.extra) Object.assign(body, e.extra);
  res.status((e && e.status) || 500).json(body);
}

// ================= 开放通道：限流 / 日志 / 鉴权（§5.5）=================
// 进程内滑动窗口：keyId → { start, count }。进程重启清零（单实例内部工具可接受，§10 R6）。
const rateBuckets = new Map();

function rateAllow(key) {
  const now = Date.now();
  const limit = Number(key.ratePerMin) || RATE_DEFAULT;
  const b = rateBuckets.get(key.id);
  if (!b || (now - b.start) >= RATE_WINDOW_MS) { rateBuckets.set(key.id, { start: now, count: 1 }); return true; }
  if (b.count >= limit) return false;          // 第 N+1 次拒绝
  b.count += 1;
  return true;
}

/** 规范化路径：剥掉 query string，并把订单号段收敛成占位符。
 *  理由：/orders/:orderNo 的路径段是**用户可控自由文本**，原样入库等于开了一条
 *  「把任意字符串（含令牌、超长文本）写进 apiCallLogs」的写入通道；规范化后既防入库污染，
 *  又让 A4 的 path 筛选有稳定取值。契约 §6.3 只要求「不含 query」的规范化 path。
 *  注意用 originalUrl（而非 req.path）：本中间件以 app.use('/api/open/v1') 挂载，
 *  挂载点内 req.path 已被 Express 截断成相对路径。 */
function normalizeOpenPath(req) {
  let p = String((req.originalUrl || req.url || '')).split('?')[0];
  p = p.replace(/\/+$/, '') || '/';
  p = p.replace(/^\/api\/open\/v1\/orders\/.+$/, '/api/open/v1/orders/:orderNo');
  return p.slice(0, 120);
}

/** 写一条开放接口调用日志（不记 query / 请求体 / UA / 完整 URL）；滚动 5000 条（§8.1-9） */
function writeCallLog(req, status, durationMs) {
  if (!data.apiCallLogs) data.apiCallLogs = {};
  const key = req.apiKey || null;
  const id = newId('acl');
  data.apiCallLogs[id] = {
    id,
    keyId: key ? key.id : '',
    keyName: key ? String(key.name || '').slice(0, KEY_NAME_MAX) : '',
    method: String(req.method || ''),
    path: normalizeOpenPath(req),
    status: Number(status) || 0,
    durationMs: Math.max(0, Math.round(durationMs) || 0),
    ip: req.ip || '',
    at: Date.now()
  };
  const logs = Object.values(data.apiCallLogs);
  if (logs.length > CALL_LOG_MAX) {
    logs.sort((a, b) => a.at - b.at);
    const excess = logs.length - CALL_LOG_MAX;
    for (let i = 0; i < excess; i++) delete data.apiCallLogs[logs[i].id];
  }
  persist();
}

/** 统一收尾：包裹 res.json / res.send / res.end，保证成功与各类失败都留痕
 *  （§5.5「落日志放在响应发送之前」）。res.end 一并包裹是为了兜住 Express 默认 404
 *  （finalhandler 直接走 res.end，不经过 res.send），使未匹配路径也留痕。 */
function openAudit(req, res, next) {
  const t0 = Date.now();
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    try { writeCallLog(req, res.statusCode, Date.now() - t0); } catch (e) { /* 日志失败不阻塞业务响应 */ }
  };
  const origJson = res.json.bind(res);
  const origSend = res.send.bind(res);
  const origEnd = res.end.bind(res);
  res.json = (body) => { finish(); return origJson(body); };
  res.send = (body) => { finish(); return origSend(body); };
  res.end = (chunk, enc, cb) => { finish(); return origEnd(chunk, enc, cb); };
  next();
}

/** 密钥哈希：落盘只存 sha256，明文仅在 A2 签发响应出现一次（防 data.json 泄露即全部密钥可用） */
function keyHash(k) { return crypto.createHash('sha256').update(String(k)).digest('hex'); }

// ==========================================================================
// 匿名公开调用限流（第四期新增）
// --------------------------------------------------------------------------
// 前三期把 llms.txt / agent-manifest / MCP 全部开放，目的就是把 agent 流量引进来。
// 但被检查后发现：那些免登录的公开端点（pulse / facts / crossdoc / chain / dest / promise …）
// **完全没有限流**。一个失控的爬虫或死循环的 agent 就能把单进程打满。
// 免登录不等于无限量——开放是产品选择，无限量是工程缺口。
//
// 有有效 Key 的请求直接放行：它们走 apiKeyGuard 自己的 per-key 限流，
// 在这里再限一次会让「申请了 Key 反而更慢」，那是在惩罚对我们有善意的用户。
function openApiGuard(req, res, next) {
  // 免登录公开入口：申请接口自带更强的限流（keyApplyIpLimiter）；
  // directory 是公开企业名录入口，自带独立限流（DIRECTORY_RATE_MAX 默认 120 次/分钟），
  // 不在这里按 openApiIpLimiter 重复计数，避免正常的目录浏览把同一 IP 的其它公开 API 额度一起吃掉。
  // 注意：openAudit 仍挂在它们之前，这两个入口依旧逐条留痕。
  // 2026-11-26：leads（官网留资提交）已整体下线，从免登录白名单移除。
  if (/^\/(keys\/apply|directory)(\/|$)/.test(req.path || '')) return next();
  const k = String(req.headers['x-api-key'] || '');
  if (k) {
    const keys = data.apiKeys || {};
    const kh = keyHash(k);
    const hit = Object.values(keys).find(x => x && ((x.keyHash && x.keyHash === kh) || (!x.keyHash && x.key === k))
      && x.enabled && !x.revokedAt && (!x.expiresAt || x.expiresAt > Date.now()));
    if (hit) return next();
    // 带了 Key 但无效：不在这里拦，交给后续 apiKeyGuard 给出准确的 401 语义
    return next();
  }
  const ip = String(req.ip || req.headers['x-forwarded-for'] || 'unknown');
  const r = rl.openApiIpLimiter.hit('open:' + ip);
  if (!r.allowed) {
    res.set('Retry-After', String(r.retryAfter));
    return res.status(429).json({
      error: 'rate_limited',
      retryAfter: r.retryAfter,
      hint: '匿名调用有固定额度。如需更高配额，可自助申请一个只读 Key：POST /api/open/v1/keys/apply（免登录，30 天自动过期）。'
    });
  }
  res.set('X-RateLimit-Remaining', String(r.remaining));
  return next();
}

/** apiKeyGuard：X-Api-Key → 401 api_key_missing / 401 api_key_invalid / 429 rate_limited */
function apiKeyGuard(req, res, next) {
  const k = String(req.headers['x-api-key'] || '');
  if (!k) return res.status(401).json({ error: 'api_key_missing' });
  const keys = data.apiKeys || {};
  const kh = keyHash(k);
  // 优先按哈希匹配（新密钥只落哈希）；存量明文 key（无 keyHash）兼容比对，命中即升级为哈希并删明文字段
  let key = Object.values(keys).find(x => x && x.keyHash === kh && x.enabled && !x.revokedAt
    && (!x.expiresAt || x.expiresAt > Date.now()));
  if (!key) {
    const legacy = Object.values(keys).find(x => x && !x.keyHash && x.key === k && x.enabled && !x.revokedAt
      && (!x.expiresAt || x.expiresAt > Date.now()));
    if (legacy) { legacy.keyHash = kh; legacy.keyLast4 = String(k).slice(-4); delete legacy.key; persist(); key = legacy; }
  }
  // 第四期：自助签发的密钥 30 天自动过期。过期的 key 不是「无效」而是「已过期」，
  // 语义要说清楚，否则 agent 会以为自己被拉黑了而不知道该去重新申请。
  if (!key) {
    const expired = Object.values(keys).find(x => x && (x.keyHash === kh || (!x.keyHash && x.key === k))
      && x.enabled && !x.revokedAt && x.expiresAt && x.expiresAt <= Date.now());
    if (expired) {
      return res.status(401).json({
        error: 'api_key_expired',
        expiredAt: new Date(expired.expiresAt).toISOString(),
        hint: '自助申请的密钥 30 天自动过期。请到 POST /api/open/v1/keys/apply 重新申请。'
      });
    }
  }
  if (!key) {
    // 密钥不存在或已软吊销：若能定位到同哈希/同明文的记录（含已吊销），挂 req.apiKey 仅供日志归属
    // （§5.5 要求 api_key_invalid 一档「记 keyId」）；此处立即返回，不会走到任何业务 handler。
    const stale = Object.values(keys).find(x => x && (x.keyHash === kh || (!x.keyHash && x.key === k)));
    if (stale) req.apiKey = stale;
    return res.status(401).json({ error: 'api_key_invalid' });
  }
  req.apiKey = key;
  req.apiUser = data.users[key.createdBy] || null;
  if (!rateAllow(key)) {
    res.set('Retry-After', '60');
    return res.status(429).json({ error: 'rate_limited' });
  }
  // P2：lastUsedAt 节流落盘——API 密钥被高频调用时，避免每次都 persist() 写整库（写放大）。
  // 内存中始终更新显示值，仅当距上次落盘超过阈值才写盘（默认 60s，可经 APIKEY_LASTUSED_THROTTLE_MS 调整）。
  const now = Date.now();
  const THR = Number(process.env.APIKEY_LASTUSED_THROTTLE_MS) || 60000;
  key.lastUsedAt = now;
  if (!key._lastUsedPersistedAt || (now - key._lastUsedPersistedAt) > THR) {
    key._lastUsedPersistedAt = now;
    persist();
  }
  next();
}

/** requireScope 中间件工厂：密钥 scopes 不含所需权限 → 403 scope_denied */
function requireScope(scope) {
  return (req, res, next) => {
    const scopes = (req.apiKey && Array.isArray(req.apiKey.scopes)) ? req.apiKey.scopes : [];
    if (scopes.indexOf(scope) < 0) return res.status(403).json({ error: 'scope_denied' });
    next();
  };
}

// ================= 入参校验 =================
/** 开放通道严格分页：非法值不静默兜底，直接 400 invalid_page */
function strictPage(q) {
  const rawPage = q && q.page, rawSize = q && q.pageSize;
  if (rawPage !== undefined && rawPage !== '') {
    if (!/^\d+$/.test(String(rawPage)) || Number(rawPage) < 1) throw httpError(400, 'invalid_page');
  }
  if (rawSize !== undefined && rawSize !== '') {
    if (!/^\d+$/.test(String(rawSize)) || Number(rawSize) < 1 || Number(rawSize) > 100) throw httpError(400, 'invalid_page');
  }
  const { page, pageSize } = notify.parsePage(q);
  return { page, pageSize };
}
function checkDateParam(v, code) {
  if (v === undefined || v === '' || v === null) return '';
  if (!validDate(String(v))) throw httpError(400, code || 'invalid_date');
  return String(v);
}
function shortText(v) { return String(v == null ? '' : v).trim().slice(0, SHORT_TEXT_MAX); }

// ================= 行组装 =================
function keyView(k) {
  return {
    id: k.id, name: k.name || '',
    keyMasked: k.keyLast4 ? '***' + k.keyLast4 : (k.key ? '***' + String(k.key).slice(-4) : ''),
    scopes: Array.isArray(k.scopes) ? k.scopes.slice() : [],
    enabled: k.enabled !== false,
    ratePerMin: Number(k.ratePerMin) || RATE_DEFAULT,
    lastUsedAt: Number(k.lastUsedAt) || 0,
    createdBy: k.createdBy || '', createdByName: k.createdByName || '',
    revokedAt: k.revokedAt || null,
    createdAt: k.createdAt || 0, updatedAt: k.updatedAt || 0
  };
}
function statusCnOf(key) {
  const n = Object.values(data.statusNodes || {}).find(x => x && x.key === key && !x.deleted);
  return n ? n.cnName : (key || '');
}
function stepsOf(pid) {
  return Object.values(data.steps || {})
    .filter(s => s && s.projectId === pid && !s.deleted)
    .sort((a, b) => (a.stepIndex || 0) - (b.stepIndex || 0));
}
function orderRow(p) {
  const owner = data.users[p.ownerId] || {};
  const steps = stepsOf(p.id);
  const done = steps.filter(s => s.status === 'DONE').length;
  return {
    orderNo: p.orderNo || '', orderName: p.name || '', customerName: p.customerName || '',
    serviceTypes: Array.isArray(p.serviceTypes) ? p.serviceTypes.filter(s => typeof s === 'string') : [],
    statusKey: p.statusKey || '', statusCn: statusCnOf(p.statusKey),
    ownerName: owner.name || '',
    createdAt: dayOf(p.createdAt), statusAt: p.statusAt ? dayOf(p.statusAt) : '',
    progress: done + '/' + steps.length
  };
}
/** A6 账单行：字段白名单逐个列出（契约 §5.4 A6）——不含 invoiceNos 等内部税务信息 */
function orderBillRow(b) {
  return {
    billNo: b.billNo || '', direction: b.direction || '', currency: b.currency || '',
    amount: round2(Number(b.amount) || 0), cnyAmount: round2(Number(b.cnyAmount) || 0),
    paidAmount: round2(Number(b.paidAmount) || 0), balanceCny: stats.balanceCny(b),
    status: b.status || '', statusCn: fin.billStatusCn(b), dueDate: b.dueDate || ''
  };
}
/** A7 账单行：字段白名单（契约 §5.4 A7 精简版）——**不含 invoiceNos** */
function openBillRow(b) {
  const p = data.projects[b.projectId] || {};
  const due = b.dueDate ? String(b.dueDate) : '';
  const overdueDays = due
    ? Math.max(0, Math.floor((new Date(dayOf(Date.now()) + 'T00:00:00') - new Date(due + 'T00:00:00')) / 86400000))
    : 0;
  return {
    billNo: b.billNo || '', orderNo: p.orderNo || '',
    direction: b.direction || '', directionCn: b.direction === 'AP' ? '应付' : '应收',
    partyName: b.partyName || '', currency: b.currency || '',
    amount: round2(Number(b.amount) || 0), cnyAmount: round2(Number(b.cnyAmount) || 0),
    fxRate: Number(b.fxRate) || 0, fxDate: b.fxDate || '',
    paidAmount: round2(Number(b.paidAmount) || 0), balanceCny: stats.balanceCny(b),
    status: b.status || '', statusCn: fin.billStatusCn(b),
    dueDate: due, overdueDays,
    createdAt: dayOf(b.createdAt)
  };
}

module.exports = function register(app) {

  // ================================================================
  // 组 A 管理通道（A1–A4）：Bearer JWT + ADMIN
  // 纪律 §8.1-10：必须先于 A5–A8 注册
  // ================================================================

  // ===== A1：密钥列表（明文永不回显，只给掩码）=====
  app.get('/api/openapi/keys', authUser, notify.requireModule('integration'), adminOnly, (req, res) => {
    try {
      const list = Object.values(data.apiKeys || {})
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
        .map(keyView);
      res.json({ keys: list });
    } catch (e) { fail(res, e); }
  });

  // ===== A2：签发密钥（plainKey 仅在此响应出现一次）=====
  app.post('/api/openapi/keys', authUser, notify.requireModule('integration'), adminOnly, (req, res) => {
    try {
      const b = req.body || {};
      const name = String(b.name == null ? '' : b.name).trim();
      if (!name || name.length > KEY_NAME_MAX) throw httpError(400, 'empty_name');

      if (!Array.isArray(b.scopes)) throw httpError(400, 'invalid_api_scope');
      const scopes = [];
      b.scopes.forEach(s => {
        const v = String(s == null ? '' : s).trim();
        if (API_SCOPES.indexOf(v) < 0) throw httpError(400, 'invalid_api_scope');
        if (scopes.indexOf(v) < 0) scopes.push(v);
      });
      if (scopes.length < 1) throw httpError(400, 'invalid_api_scope');

      let ratePerMin = RATE_DEFAULT;
      if (b.ratePerMin !== undefined && b.ratePerMin !== null && b.ratePerMin !== '') {
        const raw = String(b.ratePerMin);
        if (!/^\d+$/.test(raw)) throw httpError(400, 'invalid_rate');
        ratePerMin = parseInt(raw, 10);
        if (ratePerMin < RATE_MIN || ratePerMin > RATE_MAX) throw httpError(400, 'invalid_rate');
      }

      const now = Date.now();
      const plainKey = 'cyk_' + crypto.randomBytes(16).toString('hex');
      const id = newId('key');
      const key = {
        id, name,
        keyHash: keyHash(plainKey),          // 只落 sha256 哈希；明文仅在下方签发响应返回一次
        keyLast4: plainKey.slice(-4),        // 列表掩码用（不回显明文）
        scopes, ratePerMin,
        enabled: true,
        createdBy: req.user.id, createdByName: req.user.name || req.user.phone || '',
        lastUsedAt: 0, revokedAt: null,
        createdAt: now, updatedAt: now
      };
      data.apiKeys[id] = key;
      persist();
      logOp(req.user, {
        action: 'CREATE', entity: 'API_KEY', entityId: id,
        summary: '签发对外 API 密钥：' + name,
        detail: { scopes, ratePerMin }        // 明文不入操作日志
      });
      persist();
      res.json({ key: keyView(key), plainKey });
    } catch (e) { fail(res, e); }
  });

  // ===== A3：软吊销密钥（保留记录与历史日志；吊销后立即失效）=====
  app.delete('/api/openapi/keys/:id', authUser, notify.requireModule('integration'), adminOnly, (req, res) => {
    try {
      const key = (data.apiKeys || {})[req.params.id];
      if (!key) throw httpError(404, 'not_found');
      if (!key.revokedAt) {
        key.enabled = false;
        key.revokedAt = Date.now();
        key.updatedAt = key.revokedAt;
        persist();
        logOp(req.user, {
          action: 'UPDATE', entity: 'API_KEY', entityId: key.id,
          summary: '吊销对外 API 密钥：' + (key.name || ''),
          detail: { scopes: key.scopes }
        });
        persist();
      }
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  // ===== A4：调用日志（筛选 + 分页，at 倒序）=====
  app.get('/api/openapi/logs', authUser, notify.requireModule('integration'), adminOnly, (req, res) => {
    try {
      const q = req.query || {};
      const from = checkDateParam(q.from);
      const to = checkDateParam(q.to);
      if (from && to && from > to) throw httpError(400, 'invalid_date');

      let logs = Object.values(data.apiCallLogs || {});
      if (q.keyId) logs = logs.filter(l => l.keyId === String(q.keyId));
      if (q.path) logs = logs.filter(l => l.path === String(q.path));
      if (q.status !== undefined && q.status !== '') {
        if (!/^\d{3}$/.test(String(q.status)) || Number(q.status) < 100 || Number(q.status) > 599) {
          throw httpError(400, 'invalid_param');
        }
        logs = logs.filter(l => l.status === Number(q.status));
      }
      if (from) logs = logs.filter(l => dayOf(l.at) >= from);
      if (to) logs = logs.filter(l => dayOf(l.at) <= to);
      logs.sort((a, b) => (b.at || 0) - (a.at || 0));

      const { page, pageSize } = strictPage(q);
      res.json({
        logs: logs.slice((page - 1) * pageSize, page * pageSize).map(l => ({
          id: l.id, keyId: l.keyId || '', keyName: l.keyName || '',
          method: l.method || '', path: l.path || '',
          status: l.status || 0, durationMs: l.durationMs || 0,
          ip: l.ip || '', at: l.at || 0
        })),
        total: logs.length, page, pageSize
      });
    } catch (e) { fail(res, e); }
  });

  // ================================================================
  // 组 A 开放通道（A5–A8）：X-Api-Key + scope，**不挂 authUser**
  // 中间件链：openAudit → apiKeyGuard → requireScope → handler
  // openAudit 挂在整个前缀上（而非逐路由），保证「任何进入 /api/open/v1/* 的请求」
  // —— 包括未匹配路径的 404 —— 都留痕（§5.5 统一原则）。
  // ================================================================
  app.use('/api/open/v1', openAudit);
  // 匿名公开调用的 IP 限流挂在 openAudit 之后、具体路由之前。
  // 位置是硬要求：它必须由 routes-openapi（本文件）注册，才能早于 routes-pulse / routes-chain /
  // routes-dest / routes-promise 等后注册模块里的公开端点生效。挂在那些文件里会漏掉彼此。
  app.use('/api/open/v1', openApiGuard);

  // ================================================================
  // 自助申请 API Key（第四期：解决 agent-manifest 里 self_service:false 这个最大摩擦点）
  // ----------------------------------------------------------------
  // 为什么必须有这个：
  //   前三期把可发现层全部做好了，但 agent 拿到 manifest 后看到
  //   「申请方式：在后台由管理员签发」就只能放弃——**agent 做不了人工申请流程**。
  //   这一条不解决，前面所有 llms.txt / manifest / MCP 的工作都会在这一步折损。
  //
  // 为什么它只能拿到 public:read：
  //   自助申请无法验证对方身份。给一个匿名请求者 orders / bills 的读权限，
  //   等于在墙上开了一个谁都能进的后门。租户数据的 key 仍然只能由租户自己签发。
  //
  // 为什么必须 30 天过期：
  //   自动化流程里没有人会记得轮换密钥。让密钥自己过期，
  //   是防止「三年前随手申请的 key 至今还挂在某个脚本里」的唯一可靠办法。
  // ================================================================
  app.post('/api/open/v1/keys/apply', (req, res) => {
    try {
      const b = req.body || {};
      const name = String(b.name == null ? '' : b.name).trim().slice(0, KEY_NAME_MAX);
      if (!name) throw httpError(400, 'empty_name');
      const contact = String(b.contact == null ? '' : b.contact).trim().slice(0, 120);
      if (!contact) throw httpError(400, 'contact_required');
      // 8 字下限而不是 4 字：「test」这种填法对事后追溯没有意义，
      // 而自助签发意味着我们无法事先核实对方身份，用途说明是唯一留下的线索。
      const purpose = String(b.purpose == null ? '' : b.purpose).trim().slice(0, 200);
      if (purpose.length < 8) throw httpError(400, 'purpose_required');
      // 必须显式同意条款。这不是形式主义：自助签发意味着我们无法事后追责到具体的人，
      // 让对方勾选一次，至少把「我知道这是公开数据的只读凭证」这件事留下来了。
      if (b.agree !== true && String(b.agree) !== 'true') throw httpError(400, 'agree_required');

      const ip = String(req.ip || req.headers['x-forwarded-for'] || 'unknown');
      const rr = rl.keyApplyIpLimiter.hit('apply:' + ip);
      if (!rr.allowed) {
        res.set('Retry-After', String(rr.retryAfter));
        throw httpError(429, 'rate_limited', { retryAfter: rr.retryAfter });
      }

      const now = Date.now();
      const plainKey = 'cyp_' + crypto.randomBytes(16).toString('hex');
      const id = newId('key');
      const key = {
        id, name: '[自助] ' + name,
        keyHash: keyHash(plainKey),
        keyLast4: plainKey.slice(-4),
        scopes: ['public:read'],
        ratePerMin: SELF_SERVICE_RATE,
        enabled: true,
        selfService: true,
        contact, purpose,
        expiresAt: now + SELF_SERVICE_TTL_MS,
        createdBy: null, createdByName: 'self-service',
        createdIp: ip,
        lastUsedAt: 0, revokedAt: null,
        createdAt: now, updatedAt: now
      };
      data.apiKeys[id] = key;
      persist();
      res.json({
        keyId: id, plainKey,
        scopes: key.scopes, ratePerMin: key.ratePerMin,
        expiresAt: key.expiresAt, expiresAtText: new Date(key.expiresAt).toISOString().slice(0, 10),
        usage: '请求头带 X-Api-Key: ' + plainKey.slice(0, 7) + '…（完整值仅此一次返回）',
        note: '该密钥仅用于公开工具接口（目的港费用、承诺验证、港口情报、单单一致、执行链、车队档期、救急画像、报价穿透、履约评分），'
          + '**不含订单/账单/客户等任何租户数据**——自助申请无法验证身份，不给租户权限是故意的。',
        warning: '明文密钥只出现这一次，请立即保存。30 天后自动失效，届时重新申请即可。'
      });
    } catch (e) { fail(res, e); }
  });

  // 自助申请的条款说明（让 agent 在申请前就能读到，不用先撞一次 400 才知道要同意什么）
  app.get('/api/open/v1/keys/terms', (req, res) => {
    res.json({
      selfService: true,
      required: { name: 'string(1-50)', contact: 'string，联系方式（邮箱或域名）', purpose: 'string(>=8)，用途说明', agree: 'boolean，须为 true' },
      grants: { scopes: ['public:read'], ratePerMin: SELF_SERVICE_RATE, ttlDays: 30 },
      limits: [
        '仅可用于公开工具接口，不含订单/账单/客户等租户数据',
        '30 天后自动失效，需重新申请',
        '同一 IP 每小时最多申请 5 次',
        '滥用（高频抓取、转售、绕过限额）会被吊销且不再签发'
      ],
      endpoints: [
        'GET /api/open/v1/dest/estimate', 'POST /api/open/v1/dest/dd_calc', 'POST /api/open/v1/dest/dd_watch',
        'POST /api/open/v1/dest/bill_check', 'GET /api/open/v1/dest/facts', 'GET /api/open/v1/dest/tariff',
        'GET /api/open/v1/promise/verify/:no', 'GET /api/open/v1/promise/keep_rate', 'GET /api/open/v1/promise/leaderboard',
        'GET /api/open/v1/pulse', 'GET /api/open/v1/facts', 'GET /api/open/v1/capacity/board',
        'POST /api/open/v1/crossdoc/check', 'GET /api/open/v1/chain/:orderRef', 'GET /api/open/v1/trust/:companyId',
        'POST /api/open/v1/quote/xray', 'GET /api/open/v1/carrier-reliability'
      ],
      note: '其实以上绝大多数端点**不带 Key 也能直接调用**（匿名有 IP 额度）。申请 Key 的唯一用途是获得更高配额。这一点是故意的——免登录是产品选择，不是疏漏。'
    });
  });

  // ===== A5：订单列表（scope orders:read）=====
  app.get('/api/open/v1/orders', apiKeyGuard, requireScope('orders:read'), (req, res) => {
    try {
      const q = req.query || {};
      const from = checkDateParam(q.from);
      const to = checkDateParam(q.to);
      if (from && to && from > to) throw httpError(400, 'invalid_date');
      if (q.status !== undefined && q.status !== '' && !/^[A-Z_]{1,32}$/.test(String(q.status))) {
        throw httpError(400, 'invalid_param');
      }
      const { page, pageSize } = strictPage(q);

      // 数据范围：密钥签发人的 dataScope / dept（§5.4 A5 口径说明）
      const vis = visibleProjectIds(req.apiUser);
      let list = Object.values(data.projects || {}).filter(p => p && !p.deleted);
      if (vis) list = list.filter(p => vis.has(p.id));
      if (q.status) list = list.filter(p => (p.statusKey || '') === String(q.status));
      if (from) list = list.filter(p => dayOf(p.createdAt) >= from);
      if (to) list = list.filter(p => dayOf(p.createdAt) <= to);
      list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

      const total = list.length;
      res.json({
        orders: list.slice((page - 1) * pageSize, page * pageSize).map(orderRow),
        total, page, pageSize
      });
    } catch (e) { fail(res, e); }
  });

  // ===== A6：订单详情（scope orders:read；含步骤 + 账单）=====
  app.get('/api/open/v1/orders/:orderNo', apiKeyGuard, requireScope('orders:read'), (req, res) => {
    try {
      const no = String(req.params.orderNo || '').trim();
      if (!no || no.length > 64) throw httpError(400, 'invalid_param');
      const vis = visibleProjectIds(req.apiUser);
      const p = Object.values(data.projects || {}).find(x =>
        x && !x.deleted && (x.orderNo || '') === no && (!vis || vis.has(x.id)));
      // 越权与不存在返回同一个 404，不泄露订单号是否存在
      if (!p) throw httpError(404, 'not_found');

      const order = orderRow(p);
      order.steps = stepsOf(p.id).map(s => ({ stepIndex: s.stepIndex || 0, title: s.title || '', status: s.status || '' }));
      order.bills = Object.values(data.bills || {})
        .filter(b => b && b.projectId === p.id && !b.deleted)
        .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
        .map(orderBillRow);
      res.json({ order });
    } catch (e) { fail(res, e); }
  });

  // ===== A7：账单列表（scope bills:read；**不含发票号**）=====
  app.get('/api/open/v1/bills', apiKeyGuard, requireScope('bills:read'), (req, res) => {
    try {
      const q = req.query || {};
      const from = checkDateParam(q.from);
      const to = checkDateParam(q.to);
      if (from && to && from > to) throw httpError(400, 'invalid_date');
      if (q.direction !== undefined && q.direction !== '' && DIRECTIONS.indexOf(String(q.direction)) < 0) {
        throw httpError(400, 'invalid_direction');
      }
      if (q.status !== undefined && q.status !== '' && BILL_STATUSES.indexOf(String(q.status)) < 0) {
        throw httpError(400, 'invalid_param');
      }
      if (q.currency !== undefined && q.currency !== '' && !/^[A-Za-z]{3}$/.test(String(q.currency))) {
        throw httpError(400, 'invalid_param');
      }
      const { page, pageSize } = strictPage(q);

      const vis = visibleProjectIds(req.apiUser);
      let list = Object.values(data.bills || {}).filter(b => b && !b.deleted);
      if (vis) list = list.filter(b => vis.has(b.projectId));
      if (q.direction) list = list.filter(b => b.direction === String(q.direction));
      if (q.status) list = list.filter(b => b.status === String(q.status));
      if (q.currency) list = list.filter(b => (b.currency || '') === String(q.currency).toUpperCase());
      if (from) list = list.filter(b => dayOf(b.createdAt) >= from);
      if (to) list = list.filter(b => dayOf(b.createdAt) <= to);
      list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

      const total = list.length;
      res.json({
        bills: list.slice((page - 1) * pageSize, page * pageSize).map(openBillRow),
        total, page, pageSize
      });
    } catch (e) { fail(res, e); }
  });

  // ===== A8：实时运价（scope rates:read；转调 P2 integrations.dispatch）=====
  app.get('/api/open/v1/freight-rates', apiKeyGuard, requireScope('rates:read'), wrapAsync(async (req, res) => {
    try {
      const q = req.query || {};
      const origin = shortText(q.origin);
      const destPort = shortText(q.destPort);
      const containerType = shortText(q.containerType);
      if (!origin || !destPort || !containerType) throw httpError(400, 'invalid_param');
      let containerMode = 'FCL';
      if (q.containerMode !== undefined && q.containerMode !== '') {
        const m = shortText(q.containerMode).toUpperCase();
        if (m !== 'FCL' && m !== 'LCL') throw httpError(400, 'invalid_param');
        containerMode = m;
      }

      let r;
      try {
        r = await integrations.dispatch('freight_rates',
          { origin, destPort, containerType, containerMode }, req.apiUser);
      } catch (e) {
        // dispatch 自身只抛 404 key_not_found（适配器未配置）；A8 契约的错误面里没有 404，
        // 统一收敛到 502 fetch_failed，避免开放接口出现契约外错误码。
        throw httpError(502, 'fetch_failed', { reason: (e && e.code) || 'dispatch_failed' });
      }
      res.json({
        source: r.source, degraded: r.degraded, rates: r.data,
        provider: r.provider, elapsedMs: r.elapsedMs
      });
    } catch (e) { fail(res, e); }
  }));

  console.log('[routes] 第三期对外数据服务路由已注册（A 组：管理通道 4 + 开放通道 4 + 第四期自助凭证 2，共 10 个端点）');
};
