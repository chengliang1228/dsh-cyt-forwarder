// 第三期路由 · 组 S 数据看板（注入式注册，不改动 server.js 主体）
//   S1 GET  /api/stats/overview        驾驶舱一次性取数（登录即可，按数据范围过滤）
//   S2 GET  /api/stats/detail          通用下钻明细（dim × metric 矩阵）
//   S3 POST /api/stats/refresh-cache   重算月度聚合快照（ADMIN）
// 鉴权中间件按 contract-routes.js / routes-integration.js 既有模式本地复用（authUser 未从 server.js 导出）。
// 决策 D1：利润字段裁剪只在 stats.js 出口函数内做，本文件不判 role、不读 PROFIT_ADMIN_ONLY。
const auth = require('./auth');
const { authUser, requireMain, requireAdmin, adminOnly } = auth;
const notify = require('./notify');
const stats = require('./stats');
const { httpError, logOp } = notify;

function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.extra) Object.assign(body, e.extra);
  res.status((e && e.status) || 500).json(body);
}

module.exports = function register(app) {

  // ===== S1：驾驶舱一次性取数 =====
  app.get('/api/stats/overview', authUser, notify.requireModule('data'), (req, res) => {
    try {
      res.json(stats.overview(req.user, req.query || {}));
    } catch (e) { fail(res, e); }
  });

  // ===== S2：通用下钻明细 =====
  app.get('/api/stats/detail', authUser, notify.requireModule('data'), (req, res) => {
    try {
      res.json(stats.detail(req.user, req.query || {}));
    } catch (e) { fail(res, e); }
  });

  // ===== S3：重算月度聚合快照（ADMIN）=====
  app.post('/api/stats/refresh-cache', authUser, notify.requireModule('data'), adminOnly, (req, res) => {
    try {
      res.json(stats.refreshCache(req.user, req.body || {}));
    } catch (e) { fail(res, e); }
  });

  console.log('[routes] 第三期数据看板路由已注册（S 组，3 个端点）');
};
