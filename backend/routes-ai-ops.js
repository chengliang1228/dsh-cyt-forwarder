'use strict';
// routes-ai-ops.js —— 订单「AI 自动执行」端点（2026-12-15）。
// 形态：module.exports = function(app) { ... }（由 server.js 装配）。
//
// 设计口径（与 routes-digital-staff.js 同一套）：
//   · 读端点 = 任何登录用户（scopeCompanyId 已按公司隔离）
//   · 写端点 = 主账户/管理员（adminOnly），与 /api/projects/batch advanceStep 同级
//   · 执行护栏、审计、撤销全部在 ai-ops.js，本文件只做准入与参数校验
//   · 限流防刷：一键执行 60 次/分钟封顶
const { httpError, wrapAsync } = require('./notify');
const { authUser, adminOnly, isTruePlatformAdmin } = require('./auth');
const { RateLimiter } = require('./ratelimit');
const aiOps = require('./ai-ops');

function scopeCompanyId(req) {
  const u = req.user || {};
  if (isTruePlatformAdmin(u)) return undefined;   // 真平台管理员看全部
  return u.companyId || '';
}

const limiter = new RateLimiter({ windowMs: 60 * 1000, max: 60 });
function hit(req) {
  const h = limiter.hit((req.user && req.user.id) || req.ip);
  if (!h.allowed) throw httpError(429, 'rate_limited', { retryAfter: h.retryAfter });
}

function actorOf(req) {
  const u = req.user || {};
  return { id: u.id || '', name: u.name || u.id || 'admin', role: u.role || '' };
}

module.exports = function (app) {
  const viewAny = [authUser];
  const mgmt = [authUser, adminOnly];

  // 三分类计划：可自动执行 / 需你处理 / 等外部回传（纯只读）
  app.get('/api/ai-ops/plan', viewAny, wrapAsync(async (req, res) => {
    res.json(aiOps.buildPlan(scopeCompanyId(req)));
  }));

  // 自动执行引擎状态（开关、上次执行、间隔）
  app.get('/api/ai-ops/status', viewAny, wrapAsync(async (req, res) => {
    res.json(aiOps.autoStatus());
  }));

  // 一键执行：推进所有「有回填数据」的步骤（与批量推进同一护栏）
  // body: { projectIds?: string[], limit?: number, dryRun?: boolean }
  app.post('/api/ai-ops/auto-advance', mgmt, wrapAsync(async (req, res) => {
    hit(req);
    const b = req.body || {};
    if (b.projectIds !== undefined && !Array.isArray(b.projectIds)) throw httpError(400, 'projectIds_must_be_array');
    const out = await aiOps.autoAdvance({
      companyId: scopeCompanyId(req),
      user: actorOf(req),
      projectIds: Array.isArray(b.projectIds) ? b.projectIds.slice(0, 200) : undefined,
      limit: b.limit,
      dryRun: b.dryRun === true
    });
    res.json(out);
  }));

  // 撤销一次自动推进（把步骤还原到推进前状态）
  app.post('/api/ai-ops/auto-advance/undo', mgmt, wrapAsync(async (req, res) => {
    hit(req);
    const sid = String((req.body || {}).stepId || '');
    if (!sid) throw httpError(400, 'stepId_required');
    res.json(aiOps.undoAdvance(actorOf(req), sid));
  }));

  // 装配末尾：启动自动执行引擎（AI_OPS_AUTO=0 可关）
  try { aiOps.startAutoEngine(); }
  catch (e) { console.warn('[routes-ai-ops] 自动引擎启动失败（不影响服务）：' + ((e && e.message) || e)); }

  console.log('[routes] 订单 AI 自动执行已注册（4 端点 + 自动引擎）');
};

module.exports.__testables = { scopeCompanyId };
