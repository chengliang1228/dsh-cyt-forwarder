'use strict';
// 港口硬时间轴守卫 DeadlineGuard 路由（backend/deadline.js 的 Express 接入）
//
// 对应调研结论：货主痛点第一是「甩柜 / 错过截关」，本质是时间窗问题；
// 系统该做的不是"告诉客户信息"，而是"在窗口关闭前把人拦下来"。
// 也对应「AI 打不掉的 C 类能力」里的 C1/C2——把"来得及/来不及"这件事变成可计算、可告警的事实。
const { data } = require('./store');
const auth = require('./auth');
const { authUser } = auth;
const notify = require('./notify');
const { httpError, logOp } = notify;
const deadline = require('./deadline');

/** 与 server.js projectGuard 同口径：项目成员或拥有者可见 */
function canSee(req, pid) {
  const p = data.projects[pid];
  if (!p || p.deleted) return false;
  const u = req.user;
  if (p.ownerId === u.id) return true;
  return Object.values(data.members || {}).some(m => m && !m.deleted && m.projectId === pid && m.userId === u.id);
}

function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.extra) Object.assign(body, e.extra);
  res.status((e && e.status) || 500).json(body);
}

function register(app) {
  // 1. 纯计算（无需登录）：给 agent 与货主自助用。不读库、不写库，输入全靠传入。
  app.post('/api/open/v1/deadline/guard', (req, res) => {
    try {
      const b = req.body || {};
      if (typeof b !== 'object' || Array.isArray(b)) return res.status(400).json({ error: 'invalid_body' });
      res.json({ guard: deadline.guard(b) });
    } catch (e) {
      res.status(500).json({ error: 'internal_error' });
    }
  });

  // 2. 按订单计算（登录态）：直接取该单运单字段
  app.get('/api/projects/:pid/deadline', authUser, (req, res) => {
    try {
      const pid = req.params.pid;
      if (!canSee(req, pid)) throw httpError(404, 'not_found');
      const sh = (data.shipments && data.shipments[pid]) || {};
      const out = deadline.guard(sh);
      res.json({ guard: out });
    } catch (e) { fail(res, e); }
  });

  // 3. 全公司待处理红线汇总：给工作台一眼看到"哪几票快来不及了"
  app.get('/api/deadline/board', authUser, (req, res) => {
    try {
      const u = req.user;
      const pids = new Set(Object.values(data.projects || {})
        .filter(p => p && !p.deleted && (p.ownerId === u.id ||
          Object.values(data.members || {}).some(m => m && !m.deleted && m.projectId === p.id && m.userId === u.id)))
        .map(p => p.id));
      const rows = [];
      pids.forEach(pid => {
        const sh = data.shipments && data.shipments[pid];
        if (!sh || sh.deleted) return;
        const g = deadline.guard(sh);
        if (g.level === 'SAFE') return; // 只看有问题的
        rows.push({
          projectId: pid,
          orderNo: (data.projects[pid] || {}).orderNo || '',
          name: (data.projects[pid] || {}).name || '',
          vessel: (sh.vesselName || '') + (sh.vesselVoyage ? ' / ' + sh.vesselVoyage : ''),
          level: g.level, levelName: g.levelName,
          nextDeadline: g.nextDeadline, missed: g.missed, overdue: g.overdue,
          topAction: (g.actions[0] || {}).what || ''
        });
      });
      const rank = { CRITICAL: 0, DANGER: 1, UNKNOWN: 2, SAFE: 3 };
      rows.sort((a, b) => rank[a.level] - rank[b.level]);
      res.json({ board: rows, total: rows.length });
    } catch (e) { fail(res, e); }
  });

  console.log('[routes] 港口硬时间轴守卫已注册（公开计算 / 订单守卫 / 红线看板，共 3 个端点）');
}

module.exports = register;
