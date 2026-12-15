'use strict';
// routes-agentops.js — P0 Agent 地基：worker 内部端点 + 管理端点。
// 形态：module.exports = function(app) { ... }（由 server.js 装配，本文件不自行装配）。
const { data } = require('./store');                 // 仅 /workers 只读使用
const { httpError, wrapAsync, todayStr } = require('./notify');
const { authUser, requireAdmin, adminOnly, isTruePlatformAdmin } = require('./auth');
// 公司隔离（2026-12-09 整改）：真平台管理员看全部；公司主账户只看本公司。
// req.user.companyId 为空的历史账号（无公司）按全局处理，与既有兼容口径一致。
function scopeCompanyId(req) {
  const u = req.user || {};
  if (isTruePlatformAdmin(u)) return undefined;
  return u.companyId || '';
}
// 2026-12-14 严格隔离：状态变更用严格 companyId（平台管理员可跨公司，其它主体仅限本公司）。
function scopeForMutation(req) {
  const u = req.user || {};
  if (isTruePlatformAdmin(u)) return undefined;
  return u.companyId || '';
}
function jobVisible(req, job) {
  const cid = scopeCompanyId(req);
  return cid === undefined || (job.companyId || '') === cid;
}
function assertJobVisible(req, id) {
  const job = agentJobs.getJob(id);
  if (!job || !jobVisible(req, job)) throw httpError(404, 'job_not_found');
  return job;
}
const { RateLimiter } = require('./ratelimit');
const agentJobs = require('./agent-jobs');
const registry = require('./agent-registry');
const audit = require('./agent-audit');
const executor = require('./agent-executor');

// 统一错误响应（与 server.js 全局错误中间件同形）。
function fail(res, e) {
  res.status((e && e.status) || 400).json({
    error: (e && e.code) || 'bad_request',
    message: (e && e.message) || undefined
  });
}

// ===== 内部组闸门：来源网络 + X-Agent-Token 双重校验 =====
// 令牌是唯一真正的边界，网络校验只是「缩小暴露面」的第二道闸，绝不替代令牌。
//   · 未配置 AGENT_INTERNAL_TOKEN → 内部端点一律 503，绝不裸奔。
//   · 令牌比较用等长摘要 + timingSafeEqual，避免长度/前缀差异泄露。
//   · 来源默认只信任回环（本机 worker 直连）。
//   · Docker Compose 里 worker 走服务名 yangshan-backend，来源是桥接私网（172.x）而非回环，
//     必须显式 AGENT_INTERNAL_TRUST_NETWORK=1 才放行私网；容器端口只 expose 不 ports 映射。
//   · 需要更精确的网段收口时用 AGENT_INTERNAL_ALLOW_IPS=172.17.0.0/16,10.0.0.5，
//     命中即放行、优先级高于 TRUST_NETWORK（仍要求带对令牌）。
const crypto = require('crypto');

function safeTokenEqual(a, b) {
  // 先各自取 SHA-256 再比较：长度差异不会提前返回，也不泄露令牌长度。
  const ha = crypto.createHash('sha256').update(String(a == null ? '' : a), 'utf8').digest();
  const hb = crypto.createHash('sha256').update(String(b == null ? '' : b), 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb);
}

function ipv4ToInt(ip) {
  const parts = String(ip || '').split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n >>> 0;
}

/** 单个 IP 是否命中「精确 IP」或「IPv4 CIDR」规则 */
function ipMatchesRule(ip, rule) {
  const r = String(rule || '').trim();
  const v = String(ip || '').trim();
  if (!r || !v) return false;
  // Node 可能把 IPv4 报成 ::ffff:1.2.3.4，先归一化再比较
  const v4 = v.startsWith('::ffff:') ? v.slice(7) : v;
  if (r === v || r === v4) return true;
  const slash = r.indexOf('/');
  if (slash < 0) return false;
  const bits = Number(r.slice(slash + 1));
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  const a = ipv4ToInt(v4);
  const b = ipv4ToInt(r.slice(0, slash));
  if (a === null || b === null) return false;
  if (bits === 0) return true;
  const mask = (0xffffffff << (32 - bits)) >>> 0;
  return (a & mask) === (b & mask);
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
function isLoopback(v) { return LOOPBACK.has(String(v || '')); }

/** 私网/回环（RFC1918 + IPv6 ULA/link-local + IPv4-mapped 归一化） */
function isPrivateNet(v) {
  const raw = String(v || '').trim();
  if (!raw) return false;
  if (isLoopback(raw)) return true;
  const ip = raw.startsWith('::ffff:') ? raw.slice(7) : raw;
  if (ip === raw) {
    // 纯 IPv6：ULA fc00::/7、link-local fe80::/10
    const low = raw.toLowerCase();
    if (low.startsWith('fc') || low.startsWith('fd') || low.startsWith('fe8') ||
        low.startsWith('fe9') || low.startsWith('fea') || low.startsWith('feb')) return true;
  }
  const n = ipv4ToInt(ip);
  if (n === null) return false;
  return (n >= ipv4ToInt('10.0.0.0') && n <= ipv4ToInt('10.255.255.255')) ||
         (n >= ipv4ToInt('172.16.0.0') && n <= ipv4ToInt('172.31.255.255')) ||
         (n >= ipv4ToInt('192.168.0.0') && n <= ipv4ToInt('192.168.255.255')) ||
         (n >= ipv4ToInt('127.0.0.0') && n <= ipv4ToInt('127.255.255.255')) ||
         (n >= ipv4ToInt('169.254.0.0') && n <= ipv4ToInt('169.254.255.255'));
}

/** 读取 AGENT_INTERNAL_ALLOW_IPS（逗号/空白分隔），每次调用现读，便于测试与热改 env */
function allowRules() {
  return String(process.env.AGENT_INTERNAL_ALLOW_IPS || '')
    .split(/[,\s]+/).map(s => s.trim()).filter(Boolean);
}

/**
 * 来源网络是否可信。ip = req.ip（可能来自代理），sock = 真实 TCP 对端。
 * 两个都要过（有则校验），避免只改一个头就绕过。
 */
function networkAllowed(ip, sock) {
  const rules = allowRules();
  if (rules.length) {
    const match = (v) => !!v && rules.some(r => ipMatchesRule(v, r));
    return match(ip) && match(sock);
  }
  const trustNet = process.env.AGENT_INTERNAL_TRUST_NETWORK === '1';
  const check = trustNet ? isPrivateNet : isLoopback;
  return check(ip) && check(sock);
}

function internalGuard(req, res, next) {
  const token = process.env.AGENT_INTERNAL_TOKEN;
  // 未配置令牌时内部端点一律 503，绝不裸奔。
  if (!token) return res.status(503).json({ error: 'agent_disabled' });

  // 内部端点不允许经反向代理抵达：Caddy/Nginx 会补 X-Forwarded-For / X-Real-IP / Forwarded。
  // 本机与同网容器直连都不带这些头，所以这条规则不会误伤，却能把「公网 → 反代 → 内部端点」整条路封死。
  if (req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.headers['forwarded']) {
    return res.status(403).json({ error: 'forbidden' });
  }

  // req.ip 受 trust proxy 影响可能被 X-Forwarded-For 伪造，叠加真实 TCP 对端一起校验。
  const sock = req.socket && req.socket.remoteAddress;
  if (!networkAllowed(req.ip, sock)) return res.status(403).json({ error: 'forbidden' });

  if (!safeTokenEqual(req.headers['x-agent-token'], token)) {
    return res.status(403).json({ error: 'forbidden' });
  }
  next();
}

// 仅供测试断言：网络/令牌判定是纯函数，导出后可在不启真实网卡的情况下覆盖各分支。
// （生产代码只经由 internalGuard 调用，此处不构成额外攻击面。）
const __testables = { safeTokenEqual, ipv4ToInt, ipMatchesRule, isLoopback, isPrivateNet, networkAllowed, allowRules };

// 防止管理端点被刷导致 data.json 膨胀（复用 ratelimit.RateLimiter）。
const createLimiter = new RateLimiter({ windowMs: 60 * 1000, max: 120 });

function actorOf(req) {
  const u = req.user || {};
  return u.name || u.id || 'admin';
}

module.exports = function (app) {
  // ================= 内部组（仅供本机 worker 进程）=================
  app.get('/internal/agent/snapshot', internalGuard, (req, res) => {
    try { res.json(agentJobs.snapshot()); } catch (e) { fail(res, e); }
  });

  app.post('/internal/agent/claim', internalGuard, (req, res) => {
    try {
      const b = req.body || {};
      const workerId = String(b.workerId || '');
      if (!workerId) throw httpError(400, 'invalid_worker');
      const job = agentJobs.claimJob(workerId); // 空队列返回 null，且不写库
      res.json({ job: job || null });
    } catch (e) { fail(res, e); }
  });

  app.post('/internal/agent/complete', internalGuard, (req, res) => {
    try {
      const b = req.body || {};
      // 与 claim 同口径：回写方必须自报 workerId，否则状态机的租约归属校验会被空串短路。
      const workerId = String(b.workerId || '');
      if (!workerId) throw httpError(400, 'invalid_worker');
      agentJobs.completeJob(String(b.id || ''), workerId, b.result);
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  app.post('/internal/agent/fail', internalGuard, (req, res) => {
    try {
      const b = req.body || {};
      const workerId = String(b.workerId || '');
      if (!workerId) throw httpError(400, 'invalid_worker');
      agentJobs.failJob(String(b.id || ''), workerId, b.errMsg);
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  app.post('/internal/agent/heartbeat', internalGuard, (req, res) => {
    try {
      const b = req.body || {};
      agentJobs.heartbeat(String(b.workerId || ''), b.meta);
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  // 【2026-11-25 AC-7】长任务执行期租约续期：worker 每 20s 调一次，把当前 job 的 leaseUntil
  // 顺延一个完整租约。与 claim/complete/fail 同口径——必须自报 workerId 且归属匹配，
  // 旧 worker 失租后无法再续；internalGuard 保证仅本机持令牌调用。
  app.post('/internal/agent/renew', internalGuard, (req, res) => {
    try {
      const b = req.body || {};
      const workerId = String(b.workerId || '');
      if (!workerId) throw httpError(400, 'invalid_worker');
      const r = agentJobs.renewLease(String(b.id || ''), workerId);
      res.json(Object.assign({ ok: true }, r));
    } catch (e) { fail(res, e); }
  });

  // 数字员工「不间断」自动排程入口：worker 周期性把只读技能塞进队列。
  // 安全闸门：① internalGuard（回环 + 令牌）；② 只接受 registry 中存在的技能；
  // ③ 若技能 sideEffect 为真则直接拒绝——自动排程绝不碰任何对外副作用技能，
  //    对外动作必须走「人工审批闸门 + 独立执行器」，绝不允许被自动排程绕过。
  app.post('/internal/agent/enqueue', internalGuard, (req, res) => {
    try {
      const b = req.body || {};
      const skill = String(b.skill || '');
      const reg = registry.getSkill(skill);
      if (!reg) throw httpError(400, 'unknown_skill');
      if (reg.sideEffect) throw httpError(400, 'side_effect_not_allowed_via_enqueue');
      const job = agentJobs.createJob({
        skill,
        params: (b.params && typeof b.params === 'object') ? b.params : {},
        dedupeKey: 'recurring:' + skill + ':' + String(b.key || todayStr()),
        sideEffect: false,
        createdBy: 'agent-scheduler'
      });
      res.json({ job });
    } catch (e) { fail(res, e); }
  });

  // ================= 管理组（authUser + 平台级锁）=================
  // authUser 负责填充 req.user。
  // 安全边界：agentJobs 当前是全局集合，未做 companyId 隔离，故「公司主账户可用」开关
  // 默认关闭，强制平台管理员(role==='ADMIN')。单租户自托管部署将 AGENT_ALLOW_COMPANY_ADMIN=1
  // 后，公司主账户(isMain) 仅能「看 + 建」任务（viewMgmt = adminOnly = isMain||ADMIN）；
  // 但审批/执行(对外动作) 一律走 execMgmt = requireAdmin，公司主账户绝不能触发任何对外动作。
  // 多租户隔离（按 companyId 过滤 agentJobs）留 P2。
  // ===== 2026-12-09 产品决策（用户原话：「除套餐/积分外，其他功能应该一致」）=====
  // 查看 / 新建 / 审批 / 执行全部放宽为 adminOnly（公司主账户 isMain 或平台管理员 ADMIN）。
  // 修复的 bug：注册一律 FORWARDER（防自封超管），公司主账户在界面上显示「管理员」，
  // 但这里默认 requireAdmin（仅 role=ADMIN）→ 主账户点数字员工/任务中心吃 403
  // 「该操作仅限管理员」——前端 mainOnly(isMain||ADMIN) 与后端口径不一致。
  // 旧开关 AGENT_ALLOW_COMPANY_ADMIN=1 的「看+建放宽」自此成为默认行为。
  // ⚠ 多公司部署注意：agentJobs 仍是全局集合（未做 companyId 隔离），放宽后任一公司
  //   主账户可见全部任务；要收回严格模式（含审批执行）设 AGENT_STRICT_ADMIN=1。
  const strict = process.env.AGENT_STRICT_ADMIN === '1';
  const viewMgmt = [authUser, strict ? requireAdmin : adminOnly]; // 看 + 建
  const execMgmt = [authUser, strict ? requireAdmin : adminOnly]; // 审批/执行
  // mgmt 保留为 execMgmt 的别名，供下方 5 个审批/执行端点引用。
  const mgmt = execMgmt;

  app.get('/api/agentops/skills', viewMgmt, wrapAsync(async (req, res) => {
    try { res.json({ items: registry.listSkills() }); } catch (e) { fail(res, e); }
  }));

  app.get('/api/agentops/stats', viewMgmt, wrapAsync(async (req, res) => {
    try { res.json(agentJobs.stats(scopeCompanyId(req))); } catch (e) { fail(res, e); }
  }));

  app.get('/api/agentops/jobs', viewMgmt, wrapAsync(async (req, res) => {
    try {
      res.json(agentJobs.listJobs({ status: req.query.status, limit: req.query.limit, offset: req.query.offset, companyId: scopeCompanyId(req) }));
    } catch (e) { fail(res, e); }
  }));

  app.get('/api/agentops/audit', viewMgmt, wrapAsync(async (req, res) => {
    try { res.json({ items: audit.list({ jobId: req.query.jobId, limit: req.query.limit, companyId: scopeCompanyId(req) }) }); }
    catch (e) { fail(res, e); }
  }));

  app.get('/api/agentops/workers', viewMgmt, wrapAsync(async (req, res) => {
    try {
      const items = Object.values(data.agentWorkers || {}).sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0));
      res.json({ items });
    } catch (e) { fail(res, e); }
  }));

  app.get('/api/agentops/dead', viewMgmt, wrapAsync(async (req, res) => {
    try { res.json({ items: agentJobs.listDead(scopeCompanyId(req)) }); } catch (e) { fail(res, e); }
  }));

  app.get('/api/agentops/approvals', viewMgmt, wrapAsync(async (req, res) => {
    try { res.json({ items: agentJobs.listPendingApprovals(scopeCompanyId(req)) }); } catch (e) { fail(res, e); }
  }));

  app.get('/api/agentops/jobs/:id', viewMgmt, wrapAsync(async (req, res) => {
    try { res.json({ job: assertJobVisible(req, req.params.id) }); }
    catch (e) { fail(res, e); }
  }));

  app.post('/api/agentops/jobs', viewMgmt, wrapAsync(async (req, res) => {
    try {
      const hit = createLimiter.hit((req.user && req.user.id) || req.ip);
      if (!hit.allowed) throw httpError(429, 'rate_limited', { retryAfter: hit.retryAfter });
      const b = req.body || {};
      const reg = registry.getSkill(b.skill);
      if (!reg) throw httpError(400, 'unknown_skill');
      // sideEffect 一律从 registry 取，绝不允许调用方传值覆盖——人工审批闸门不可被绕过。
      const job = agentJobs.createJob({
        skill: b.skill,
        params: b.params,
        dedupeKey: b.dedupeKey,
        sideEffect: reg.sideEffect,
        createdBy: actorOf(req),
        companyId: scopeCompanyId(req) || ''
      });
      res.json({ job });
    } catch (e) { fail(res, e); }
  }));

  app.post('/api/agentops/jobs/:id/approve', mgmt, wrapAsync(async (req, res) => {
    // 审批只把 WAIT_APPROVAL 改成 APPROVED，绝不在此执行任何对外动作
    //（不发消息 / 不报价 / 不签章 / 不下单）。APPROVED 是「已放行、待执行」状态：
    // 由独立执行器 agent-executor.js 消费（start() 每 15s 自动 +
    // POST /api/agentops/executor/run 手动触发），把 job.result 的 action plan
    // 转成对外动作记录，并由 agent-jobs.commitExecution() 一次性落盘，
    // 保证单写者与幂等（同一 job 只执行一次）。
    try { assertJobVisible(req, req.params.id); res.json({ job: agentJobs.approveJob(req.params.id, actorOf(req), scopeForMutation(req)) }); }
    catch (e) { fail(res, e); }
  }));

  app.post('/api/agentops/jobs/:id/reject', mgmt, wrapAsync(async (req, res) => {
    try {
      assertJobVisible(req, req.params.id);
      const reason = (req.body && req.body.reason) || '';
      res.json({ job: agentJobs.rejectJob(req.params.id, actorOf(req), reason, scopeForMutation(req)) });
    } catch (e) { fail(res, e); }
  }));

  // 批量放行：把多条 WAIT_APPROVAL 一次性转为 APPROVED（管理员）。
  // 语义与单条 approve 完全一致——只改状态、绝不在此执行任何对外动作；执行仍由独立
  // 执行器消费。逐条 try/catch：非 WAIT_APPROVAL（409）计入 skipped、不影响其余，幂等可重入。
  // 这是「减少用户操作」的合规做法：人一次审阅批量放行，替代逐条点，闸门一道不绕。
  app.post('/api/agentops/jobs/batch-approve', mgmt, wrapAsync(async (req, res) => {
    try {
      const b = req.body || {};
      const raw = Array.isArray(b.ids) ? b.ids : [];
      const ids = raw.map(String).filter(Boolean).slice(0, 200);
      if (!ids.length) throw httpError(400, 'no_ids');
      const actor = actorOf(req);
      let approved = 0, skipped = 0;
      const failedIds = [];
      for (const id of ids) {
        try { assertJobVisible(req, id); agentJobs.approveJob(id, actor, scopeForMutation(req)); approved++; }
        catch (e) {
          if (e && (e.code === 'invalid_transition' || e.code === 'job_not_found')) skipped++;
          else { skipped++; failedIds.push(id); }
        }
      }
      res.json({ ok: true, approved, skipped, failedIds });
    } catch (e) { fail(res, e); }
  }));

  app.post('/api/agentops/jobs/:id/retry', mgmt, wrapAsync(async (req, res) => {
    try { assertJobVisible(req, req.params.id); res.json({ job: agentJobs.retryJob(req.params.id, actorOf(req), scopeForMutation(req)) }); }
    catch (e) { fail(res, e); }
  }));

  app.post('/api/agentops/jobs/:id/cancel', mgmt, wrapAsync(async (req, res) => {
    try { assertJobVisible(req, req.params.id); res.json({ job: agentJobs.cancelJob(req.params.id, actorOf(req), scopeForMutation(req)) }); }
    catch (e) { fail(res, e); }
  }));

  // 对外动作台账：列出独立执行器登记的 agentActions，按 createdAt 倒序，支持 limit。
  app.get('/api/agentops/actions', viewMgmt, wrapAsync(async (req, res) => {
    try {
      const cid = scopeCompanyId(req);
      let items = Object.values(data.agentActions || {}).filter(a => a && (cid === undefined || (a.companyId || '') === cid));
      items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      let lim = parseInt(req.query.limit, 10); if (!(lim >= 1)) lim = 50; if (lim > 200) lim = 200;
      res.json({ items: items.slice(0, lim), total: items.length });
    } catch (e) { fail(res, e); }
  }));

  // 手动触发独立执行器：消费 APPROVED 的对外副作用任务（幂等，仅放行一次）。
  // runOnce() 为 async（内含真实 HTTP 投递），必须 await 拿到结果后再返回；
  // 若执行器正忙（进程内 in-flight 互斥），runOnce 返回
  // { executed:0, failed:0, items:[], skipped:'in_flight' }，这里【原样透传】，
  // 如实告知调用方本轮未执行，绝不伪装成 executed:0 的正常空跑。
  // 自动执行由 start() 的递归 setTimeout（间隔 TICK_MS，默认 15s）负责。
  app.post('/api/agentops/executor/run', mgmt, wrapAsync(async (req, res) => {
    try { res.json(await executor.runOnce(20, scopeCompanyId(req))); } catch (e) { fail(res, e); }
  }));

  // 装配末尾：启动独立执行器（仅主服务进程）。start() 自带模块级 guard 防重复；
  // 任何启动异常只告警、绝不影响路由装配与服务启动。
  try { executor.start(); }
  catch (e) { console.warn('[routes-agentops] agent-executor 启动失败（不影响服务）：' + ((e && e.message) || e)); }

  console.log('[routes] P0 Agent 地基已注册（内部 6 端点 + 管理 15 端点 + 独立执行器已装载）');
};

module.exports.__testables = __testables;
