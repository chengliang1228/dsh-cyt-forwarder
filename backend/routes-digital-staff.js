'use strict';
// routes-digital-staff.js — 数字员工（岗位工作流）管理端点。
// 形态：module.exports = function(app) { ... }（由 server.js 装配）。
//
// 端点准入（2026-12-09 产品决策，用户原话「除套餐/积分外功能一致」）：
//   · 全部端点 = authUser + adminOnly（公司主账户 isMain 或平台管理员 role=ADMIN 均可）。
//   · 修复的 bug：此前 viewMgmt 默认 requireAdmin（仅 role=ADMIN），而前端工具箱入口按
//     mainOnly（isMain||ADMIN）显示——注册一律 FORWARDER（防自封超管），公司主账户在界面
//     上显示「管理员」却吃 403「该操作仅限管理员」，前后端口径不一致。
//   · 对外动作审批同日放宽给公司主账户（单公司自托管场景主账户=实际经营者）；
//     多公司部署若要收回严格模式：AGENT_STRICT_ADMIN=1（见 routes-agentops.js 同名开关）。
//   · 审批放行仍只走 /api/agentops/*，一处不绕。
// 装配末尾调用 digital-staff.resumeInterrupted()：进程重启后把未完结的运行接上。
const { httpError, wrapAsync } = require('./notify');
const { authUser, requireAdmin, adminOnly, isTruePlatformAdmin } = require('./auth');   // requireAdmin 供 AGENT_STRICT_ADMIN 严格模式使用
function scopeCompanyId(req) {
  const u = req.user || {};
  if (isTruePlatformAdmin(u)) return undefined;   // 真平台管理员看全部
  return u.companyId || '';
}
function actorCompany(req) { return scopeCompanyId(req) || ''; }
const { RateLimiter } = require('./ratelimit');
const staff = require('./digital-staff');

// 启动/取消/重试都写运行记录（data.json 全量落盘），限流防刷。
const actionLimiter = new RateLimiter({ windowMs: 60 * 1000, max: 60 });

function actorOf(req) {
  const u = req.user || {};
  return u.name || u.id || 'admin';
}

function hit(req) {
  const h = actionLimiter.hit((req.user && req.user.id) || req.ip);
  if (!h.allowed) throw httpError(429, 'rate_limited', { retryAfter: h.retryAfter });
}

module.exports = function (app) {
  const strict = process.env.AGENT_STRICT_ADMIN === '1';
  // 2026-12-14：干活的子账号也要能看到数字员工产出与待决策项。
  // 读端点 = 任何登录用户（scopeCompanyId 已按公司隔离）；写端点仍限主账户/管理员。
  const viewAny = [authUser];
  const viewMgmt = [authUser, strict ? requireAdmin : adminOnly];
  const mgmt = [authUser, strict ? requireAdmin : adminOnly];

  // 总览：岗位定义 + 各岗位最近/进行中的运行 + 需要人处理的两类事项。
  app.get('/api/digital-staff/overview', viewAny, wrapAsync(async (req, res) => {
    res.json(staff.overview(scopeCompanyId(req)));
  }));

  // 运行列表（倒序）与单条详情（含步骤结果，供展开查看产出）。
  app.get('/api/digital-staff/runs', viewAny, wrapAsync(async (req, res) => {
    res.json(staff.listRuns(req.query.limit, scopeCompanyId(req)));
  }));

  app.get('/api/digital-staff/runs/:id', viewAny, wrapAsync(async (req, res) => {
    const run = staff.getRun(req.params.id);
    const cid = scopeCompanyId(req);
    if (!run || (cid !== undefined && (run.companyId || '') !== cid)) throw httpError(404, 'run_not_found');
    res.json({ run: staff.publicRun(run, true) });
  }));

  // 一键启动某个岗位：建运行记录后立即返回，推进由引擎异步驱动（不阻塞请求）。
  app.post('/api/digital-staff/roles/:id/start', viewMgmt, wrapAsync(async (req, res) => {
    hit(req);
    res.json({ run: staff.startRun(req.params.id, actorOf(req), actorCompany(req)) });
  }));

  // 一键启动全部岗位：已在跑的岗位跳过（幂等），逐个岗位独立成败。
  app.post('/api/digital-staff/start-all', viewMgmt, wrapAsync(async (req, res) => {
    hit(req);
    const started = [], skipped = [], failed = [];
    staff.listRoles().forEach(role => {
      try { staff.startRun(role.id, actorOf(req), actorCompany(req)); started.push(role.id); }
      catch (e) {
        if (e && e.code === 'run_already_active') skipped.push(role.id);
        else failed.push({ roleId: role.id, error: (e && e.code) || 'error' });
      }
    });
    res.json({ ok: true, started, skipped, failed });
  }));

  // 取消进行中/等待确认的运行（当前步骤若挂着任务，一并取消）。
  app.post('/api/digital-staff/runs/:id/cancel', mgmt, wrapAsync(async (req, res) => {
    hit(req);
    res.json({ run: staff.cancelRun(req.params.id, actorOf(req), scopeCompanyId(req)) });
  }));

  // 需要帮助（NEEDS_HELP）的运行：把失败步骤重置后自动续跑。
  app.post('/api/digital-staff/runs/:id/retry', mgmt, wrapAsync(async (req, res) => {
    hit(req);
    res.json({ run: staff.retryRun(req.params.id, actorOf(req), scopeCompanyId(req)) });
  }));

  // 装配末尾：恢复上次进程未完结的运行（异常只告警，绝不影响服务启动）。
  try { staff.resumeInterrupted(); }
  catch (e) { console.warn('[routes-digital-staff] 启动恢复失败（不影响服务）：' + ((e && e.message) || e)); }

  console.log('[routes] 数字员工岗位工作流已注册（6 端点 + 启动恢复）');
};

module.exports.__testables = { actorOf };
