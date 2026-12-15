// 端点组 J（site-spec 6.1 #35-37）：用户列表 / 数据范围 / 操作日志
// 由 server.js 末尾 require 注入，不改动 server.js 主体。
const { data, persist } = require('./store');
const auth = require('./auth');
const { authUser, requireMain, requireAdmin, adminOnly, isTruePlatformAdmin } = auth;
const notify = require('./notify');
const { httpError, logOp, parsePage, dayOf } = notify;

// 鉴权中间件：与 server.js 的 authUser 同逻辑（authUser 未从 server.js 导出，
// 按 contract-routes.js 既有模式本地复用，避免改动 server.js 主体）。
function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.extra) Object.assign(body, e.extra);
  res.status((e && e.status) || 500).json(body);
}
function normScope(u) {
  const s = String((u && u.dataScope) || '').toUpperCase();
  if (s === 'ALL' || s === 'OWN' || s === 'DEPT') return s;
  return (u && u.isMain) ? 'ALL' : 'OWN';   // 缺省安全兜底：非主账户 OWN，与 notify/auth 同口径
}
/** 剔除 passwordHash 等敏感字段的用户公开视图 */
function publicUser(u) {
  return {
    id: u.id, phone: u.phone, name: u.name, role: u.role,
    isMain: !!u.isMain,   // 前端据此显示「管理员」而非「货代操作员」
    dept: u.dept || '', dataScope: normScope(u).toLowerCase(),
    createdAt: u.createdAt || 0
  };
}

// 角色命名（2026-12-09 整改）：ADMIN 是历史角色名，不再等价于「平台管理员」。
// 公司内全量权限统一由 isMain 表达；跨公司平台权限只认 auth.isTruePlatformAdmin。
// 本端点只允许在 FORWARDER（内部账号）和 ADMIN（历史角色名，仅公司内语义）之间调整，
// 且绝不能把普通租户账号提升为真平台管理员（见 PUT /:uid/role 的双闸）。
const ASSIGNABLE_ROLES = ['ADMIN', 'FORWARDER'];
const ROLE_CN = { ADMIN: '公司管理员', FORWARDER: '货代操作员', SYSTEM: '系统通知' };
function sameCompany(actor, u) {
  const ac = actor && actor.companyId;
  const uc = u && u.companyId;
  if (isTruePlatformAdmin(actor)) return true;              // 真平台管理员可跨公司管理
  if (!ac || !uc) return false;                              // 无公司归属一律拒绝跨公司操作（迁移期已结束）
  return ac === uc;
}
function adminCount(companyId) {
  // 2026-12-15：只统计「本公司」管理员。原判据 !u.companyId 把无公司的平台 ADMIN 也算进
  // 每家租户 → adminCount 恒 ≥1 → :125 / :156 的 last_admin 护栏永不生效，
  // 最后一个公司管理员可被无保护降级/注销，管理后台可能锁死。
  return Object.values(data.users).filter(u =>
    u && !u.deleted && u.role === 'ADMIN' &&
    (!companyId || (u.companyId && u.companyId === companyId))).length;
}
function mainCount(companyId) {
  return Object.values(data.users).filter(u =>
    u && !u.deleted && u.isMain && companyId && u.companyId === companyId).length;
}
/** 仅真平台管理员可跨公司查看；普通租户主账户只能看本公司。 */
function canSeeAllCompanies(actor) {
  return isTruePlatformAdmin(actor);
}

module.exports = function register(app) {

  // 35. GET /api/users（ADMIN）—— createdAt 倒序，剔除敏感字段
  // 只列活跃账号：注销（软删 deleted=true）后重新注册的历史账号不再显示，但数据保留供审计。
  app.get('/api/users', authUser, notify.requireModule('sys'), adminOnly, (req, res) => {
    const users = Object.values(data.users)
      .filter(u => u && !u.deleted)
      .filter(u => canSeeAllCompanies(req.user) || sameCompany(req.user, u))
      .map(publicUser)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    res.json({ users });
  });

  // 36. PUT /api/users/:uid/scope（公司管理员）
  // 统一口径（2026-12-09）：own/dept/all 三种都可设，并统一存大写；
  // 主账户恒为 ALL（设为其它值会被下一次读取/写入纠回 ALL）。dept 必须带部门名。
  app.put('/api/users/:uid/scope', authUser, notify.requireModule('sys'), adminOnly, (req, res) => {
    try {
      const u = data.users[req.params.uid];
      if (!u || u.deleted) throw httpError(404, 'not_found');
      if (!sameCompany(req.user, u)) throw httpError(400, 'cross_company');
      const b = req.body || {};
      const scopeIn = String(b.dataScope == null ? '' : b.dataScope).trim().toUpperCase();
      if (['OWN', 'DEPT', 'ALL'].indexOf(scopeIn) < 0) throw httpError(400, 'invalid_data_scope');
      let dept = u.dept || '';
      if (b.dept !== undefined) {
        dept = String(b.dept == null ? '' : b.dept).trim();
        if (dept.length > 50) throw httpError(400, 'invalid_dept');
      }
      if (scopeIn === 'DEPT' && !dept) throw httpError(400, 'dept_required');
      const scope = u.isMain ? 'ALL' : scopeIn;

      const before = { dataScope: String(u.dataScope || normScope(u)).toUpperCase(), dept: u.dept || '' };
      u.dataScope = scope;
      u.dept = dept;
      persist();
      logOp(req.user, {
        action: 'UPDATE', entity: 'USER', entityId: u.id,
        summary: '修改用户数据范围：' + (u.name || u.phone) + ' → ' + scope + (dept ? '（' + dept + '）' : ''),
        detail: { before, after: { dataScope: scope, dept } }
      });
      persist();
      res.json({ user: publicUser(u) });
    } catch (e) { fail(res, e); }
  });

  // 38. PUT /api/users/:uid/role —— 修改内部账号角色（公司内语义）
  // 2026-12-09 P0 整改：目标 role=ADMIN 时若该账号并非真平台管理员、且其所属公司
  // 存在正式主账户（companies.mainUserId），一律拒绝——严防租户主账户把子账号刷成
  // ADMIN 后冒充平台超管（历史上正是靠这条路径拿到跨公司权限）。真平台管理员
  // 本就通过白名单/平台自有公司判定，不依赖本接口。
  app.put('/api/users/:uid/role', authUser, notify.requireModule('sys'), adminOnly, (req, res) => {
    try {
      const u = data.users[req.params.uid];
      if (!u || u.deleted) throw httpError(404, 'not_found');
      if (!sameCompany(req.user, u)) throw httpError(400, 'cross_company');
      const b = req.body || {};
      const role = String(b.role == null ? '' : b.role).trim().toUpperCase();
      if (ASSIGNABLE_ROLES.indexOf(role) < 0) throw httpError(400, 'invalid_role');
      const targetCompany = data.companies[u.companyId];
      const hasFormalMain = !!(targetCompany && targetCompany.mainUserId);
      if (role === 'ADMIN' && !isTruePlatformAdmin(u) && hasFormalMain) {
        throw httpError(403, 'platform_admin_forbidden');
      }
      // 防止把本公司唯一主账户降级为普通账号（主账户恒 ALL、不可被降为子账户语义）
      if (u.isMain && role !== 'ADMIN' && mainCount(req.user.companyId) <= 1) {
        throw httpError(400, 'last_admin');
      }
      if (u.role === 'ADMIN' && role !== 'ADMIN' && !u.isMain && adminCount(req.user.companyId) <= 1) {
        throw httpError(400, 'last_admin');
      }
      const before = u.role;
      u.role = role;
      // 不再因 role=ADMIN 自动写 isMain（双主根源）；isMain 只由注册/正式主账户转移维护。
      // 历史 role=ADMIN 且已是 isMain 的账号保持不变（companies.mainUserId 才是正式主账户锚点）。
      persist();
      logOp(req.user, {
        action: 'UPDATE', entity: 'USER', entityId: u.id,
        summary: '修改用户角色：' + (u.name || u.phone) + ' → ' + (ROLE_CN[role] || role),
        detail: { before, after: role }
      });
      persist();
      res.json({ user: publicUser(u) });
    } catch (e) { fail(res, e); }
  });

  // 39. DELETE /api/users/:uid（ADMIN）—— 注销账号（硬删）
  // 护栏：① 不能删自己（否则当场登出且无法再管理）；② 不能删最后一个管理员（防锁死）。
  // 同时清理该用户在 members 集合中的协作记录，避免残留关联；其创建的订单 ownerId 会悬空（历史可读，owner 名为空）。
  app.delete('/api/users/:uid', authUser, notify.requireModule('sys'), adminOnly, (req, res) => {
    try {
      const u = data.users[req.params.uid];
      if (!u) throw httpError(404, 'not_found');
      if (u.id === req.user.id) throw httpError(400, 'cannot_delete_self');
      // 跨公司保护前置：先拦越权目标，避免用错误码差异探测他公司账号属性。
      if (!sameCompany(req.user, u)) throw httpError(400, 'cross_company');
      // 主账户保护：硬删主账户会令 companies.mainUserId 悬空，P5 主账户通道（requireMain）整体瘫痪，且无转移端点
      if (u.isMain) throw httpError(400, 'main_user_protected');
      // 再防本公司最后一个 ADMIN 被降级/删除导致管理后台锁死。
      if (u.role === 'ADMIN' && adminCount(req.user.companyId) <= 1) throw httpError(400, 'last_admin');
      const info = { id: u.id, phone: u.phone, name: u.name, role: u.role };
      delete data.users[u.id];
      let cleanedMembers = 0;
      Object.values(data.members || {}).forEach(m => {
        if (m && m.userId === u.id) { delete data.members[m.id]; cleanedMembers++; }
      });
      persist();
      logOp(req.user, {
        action: 'DELETE', entity: 'USER', entityId: u.id,
        summary: '注销账号：' + (info.name || info.phone) + '（' + info.phone + '，' + (ROLE_CN[info.role] || info.role) + '）',
        detail: { deleted: info, cleanedMembers }
      });
      persist();
      res.json({ ok: true, deleted: u.id, cleanedMembers });
    } catch (e) { fail(res, e); }
  });

  // 37. GET /api/op-logs（ADMIN）—— at 倒序，支持筛选 + 分页
  app.get('/api/op-logs', authUser, notify.requireModule('sys'), adminOnly, (req, res) => {
    try {
      const q = req.query || {};
      if (q.from !== undefined && q.from !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(q.from)) throw httpError(400, 'invalid_date');
      if (q.to !== undefined && q.to !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(q.to)) throw httpError(400, 'invalid_date');
      let logs = Object.values(data.opLogs || {});
      if (!canSeeAllCompanies(req.user)) {
        // 公司管理员只看本公司留痕；新日志有 companyId，旧日志按 userId 反查归属，
        // 归属不明的历史日志不向普通租户暴露（避免跨公司操作摘要/详情泄漏）。
        logs = logs.filter(l => {
          if (!l) return false;
          if (l.companyId) return l.companyId === req.user.companyId;
          const actor = l.userId ? data.users[l.userId] : null;
          return !!(actor && actor.companyId === req.user.companyId);
        });
      }
      if (q.entity) logs = logs.filter(l => l.entity === q.entity);
      if (q.entityId) logs = logs.filter(l => l.entityId === q.entityId);
      if (q.projectId) logs = logs.filter(l => l.projectId === q.projectId);
      if (q.userId) logs = logs.filter(l => l.userId === q.userId);
      if (q.action) logs = logs.filter(l => l.action === q.action);
      if (q.from) logs = logs.filter(l => dayOf(l.at) >= q.from);
      if (q.to) logs = logs.filter(l => dayOf(l.at) <= q.to);
      logs.sort((a, b) => (b.at || 0) - (a.at || 0));
      const { page, pageSize } = parsePage(q);
      const total = logs.length;
      res.json({ logs: logs.slice((page - 1) * pageSize, page * pageSize), total, page, pageSize });
    } catch (e) { fail(res, e); }
  });

  console.log('[routes] 系统管理路由已注册（J 组，5 个端点：列表/数据范围/改角色/注销/操作日志）');
};
