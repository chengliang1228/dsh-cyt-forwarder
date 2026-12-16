// 端点组：回收站（2026-10-31 第十八轮）
// 只有两个动作：看（GET）与还（POST restore）。刻意没有「彻底删除」——
// 回收站存在的意义就是给删除一个退路，自己再造一个不可逆的删除是自相矛盾的。
const { persist } = require('./store');
const auth = require('./auth');
const { authUser } = auth;
const notify = require('./notify');
const trash = require('./trash');

module.exports = function register(app) {
  // 1. GET /api/trash —— 回收站列表（按权限过滤，倒序分页）
  app.get('/api/trash', authUser, (req, res) => {
    try {
      const q = req.query || {};
      res.json(trash.list(req.user, q));
    } catch (e) {
      res.status(500).json({ error: (e && e.code) || 'internal_error', message: (e && e.message) || undefined });
    }
  });

  // 2. POST /api/trash/:tid/restore —— 恢复（含级联子实体）
  app.post('/api/trash/:tid/restore', authUser, (req, res) => {
    try {
      const r = trash.restore(req.params.tid, req.user);
      notify.logOp(req.user, {
        action: 'RESTORE', entity: 'TRASH', entityId: r.refId,
        summary: '从回收站恢复' + ((trash.TYPES[r.type] || {}).label || r.type) + ' ' + (r.title || r.refId)
          + '（共还原 ' + r.restored + ' 条记录）'
      });
      // AJ-4：恢复改的是整个 data.json（含已还原的业务数据与 opLog）。旧实现吞掉 persist 失败
      // 仍回 200 = 假写：用户以为恢复成功、磁盘上却还是删掉的状态，还绕开了 persist_failed 全局兜底。
      // 这里不 catch：写盘失败必须冒泡给统一错误中间件 → 500 persist_failed。
      persist();
      res.json(r);
    } catch (e) {
      res.status((e && e.status) || 500).json({ error: (e && e.code) || 'internal_error', message: (e && e.message) || undefined });
    }
  });

  console.log('[routes] 回收站路由已注册（2 个端点：列表 / 恢复）');
};
