'use strict';
// routes-agent-outcomes.js — 数字员工真实产出台账 + 社媒情报 API（2026-12-10）
// 准入：主账户 / 平台管理员（与数字员工其它端点同口径）。
const { authUser, adminOnly, isTruePlatformAdmin } = require('./auth');
const { httpError, wrapAsync } = require('./notify');
const outcomes = require('./agent-outcomes');

function scope(req) {
  return isTruePlatformAdmin(req.user) ? undefined : ((req.user && req.user.companyId) || '');
}
function actor(req) { return (req.user && (req.user.name || req.user.phone || req.user.id)) || 'admin'; }

module.exports = function (app) {
  // 总览统计
  app.get('/api/agent-outcomes/overview', authUser, adminOnly, wrapAsync(async (req, res) => {
    res.json(outcomes.overview(scope(req)));
  }));
  // 成果列表（可按 kind/status 过滤）
  app.get('/api/agent-outcomes/list', authUser, adminOnly, wrapAsync(async (req, res) => {
    res.json({ items: outcomes.listOutcomes({ companyId: scope(req), kind: req.query.kind,
      status: req.query.status, limit: req.query.limit }) });
  }));
  // 立即采集一轮（公开 API，真实 HTTP；失败如实回 errors）
  app.post('/api/agent-outcomes/collect', authUser, adminOnly, wrapAsync(async (req, res) => {
    const r = await outcomes.collectOnce(scope(req) || '');
    res.json(r);
  }));
  // 通道健康检查：逐个平台探一次，返回真实可用性（接口改版时能立刻发现）
  app.post('/api/agent-outcomes/health', authUser, adminOnly, wrapAsync(async (req, res) => {
    const r = await outcomes.healthCheck(scope(req));
    res.json({ results: r, checkedAt: Date.now() });
  }));

  // 人工处理成果（确认回复 / Complete）
  app.post('/api/agent-outcomes/:id/handle', authUser, adminOnly, wrapAsync(async (req, res) => {
    const o = outcomes.markHandled(req.params.id, actor(req), req.body && req.body.status);
    res.json({ outcome: o });
  }));
  // 自动情报巡检：默认每 30 分钟一轮，只采公开 API；可用 AGENT_INTEL_TICK_MS 覆盖，
  // AGENT_INTEL_AUTOSTART=0 关闭。失败如实记录、不伪造线索，不影响服务主流程。
  const tick = (() => { const n = Number(process.env.AGENT_INTEL_TICK_MS);
    return Number.isFinite(n) && n >= 60000 ? n : 30 * 60 * 1000; })();
  if (process.env.AGENT_INTEL_AUTOSTART !== '0') {
    const loop = () => {
      const timer = setTimeout(async () => {
        try { const r = await outcomes.collectOnce('');
          if (r.leads) console.log('[agent-intel] 巡检完成：扫描 ' + r.scanned + ' 条，新增线索 ' + r.leads + ' 条');
        } catch (e) { console.warn('[agent-intel] 巡检异常：' + ((e && e.message) || e)); }
        finally { loop(); }
      }, tick);
      if (timer && timer.unref) timer.unref();
    };
    loop();
  }
  console.log('[routes] 数字员工真实产出台账 API 已注册（4 端点 + 自动巡检 ' + Math.round(tick/60000) + ' 分钟）');
};
