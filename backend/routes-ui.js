// 第六期 · 页面自定义与导航自定义（site-spec-p6-delta-workbench）
// 端点：GET/PUT /api/me/ui —— 当前登录用户的界面配置（列设置 / 排序 / 每页行数 / 行颜色 / 导航顺序与隐藏）
const { data, persist } = require('./store');
const auth = require('./auth');
const { authUser, requireMain, requireAdmin, adminOnly } = auth;

// 主专属模块锁定不可隐藏（sys/integration/accounts）
const LOCKED_NAV = ['dashboard', 'sys', 'integration', 'accounts'];

function sanitize(cfg) {
  cfg = cfg || {};
  const out = {};
  if (cfg.listCols && typeof cfg.listCols === 'object') out.listCols = cfg.listCols;
  if (cfg.sort && typeof cfg.sort === 'object') out.sort = cfg.sort;
  if (cfg.pageSize) { const n = parseInt(cfg.pageSize, 10); out.pageSize = Math.min(200, Math.max(5, isFinite(n) ? n : 20)); }
  if (Array.isArray(cfg.rowColors)) out.rowColors = cfg.rowColors.filter(r => r && r.cond).slice(0, 20);
  if (Array.isArray(cfg.navOrder)) out.navOrder = cfg.navOrder.filter(x => typeof x === 'string');
  if (Array.isArray(cfg.navHidden)) out.navHidden = cfg.navHidden.filter(x => typeof x === 'string' && LOCKED_NAV.indexOf(x) < 0);
  return out;
}

function register(app) {
  app.get('/api/me/ui', authUser, (req, res) => {
    res.json({ ui: data.userUi[req.user.id] || {} });
  });
  app.put('/api/me/ui', authUser, (req, res) => {
    try {
      data.userUi[req.user.id] = sanitize(req.body);
      persist();
      res.json({ ui: data.userUi[req.user.id] });
    } catch (e) { res.status(500).json({ error: 'internal_error' }); }
  });
  console.log('[routes] 第六期界面自定义路由已注册（/api/me/ui GET/PUT，共 2 个端点）');
}
module.exports = register;
