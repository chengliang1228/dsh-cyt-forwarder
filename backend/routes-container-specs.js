// 箱型参数路由（设置中心 › 参数设置 › 箱型设置）
// 读：任意登录用户（询价/报价页面都要按这套参数算箱型）
// 写：仅管理员（和费用字典 /api/price-rules 同一口径——这类全局计价参数不能谁都能改）
const auth = require('./auth');
const { authUser, adminOnly } = auth;
const notify = require('./notify');
const { logOp } = notify;
const specs = require('./container-specs');

function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  // httpError(status, code, extra) 把可读说明放在 extra.message 里（e.message 只是 code）
  const detail = (e && e.extra && e.extra.message) || null;
  if (detail) body.message = detail;
  res.status((e && e.status) || 500).json(body);
}

module.exports = function register(app) {
  // GET /api/container-specs —— 4 种箱型的最大载重/最大载货体积/体积损耗率 + 派生可用体积
  app.get('/api/container-specs', authUser, (req, res) => {
    try { res.json({ specs: specs.list() }); } catch (e) { fail(res, e); }
  });

  // PUT /api/container-specs/:type —— 改单个箱型（type: 20GP/40GP/40HQ/45HQ）
  app.put('/api/container-specs/:type', authUser, adminOnly, (req, res) => {
    try {
      const spec = specs.update(req.params.type, req.body || {});
      logOp(req.user, {
        action: 'UPDATE', entity: 'CONTAINER_SPEC', entityId: spec.type,
        summary: '修改箱型参数 ' + spec.type + '：载重 ' + spec.maxTon + 't / 内体积 ' + spec.maxCbm + 'CBM / 折损 ' + spec.lossPct + '%'
      });
      res.json({ spec: spec });
    } catch (e) { fail(res, e); }
  });

  // POST /api/container-specs/reset —— 恢复默认（不传 type 则全部恢复）
  app.post('/api/container-specs/reset', authUser, adminOnly, (req, res) => {
    try {
      const type = (req.body && req.body.type) || '';
      const list = specs.reset(type);
      logOp(req.user, {
        action: 'UPDATE', entity: 'CONTAINER_SPEC', entityId: type || 'ALL',
        summary: '恢复箱型参数默认值' + (type ? '（' + type + '）' : '（全部）')
      });
      res.json({ specs: list });
    } catch (e) { fail(res, e); }
  });

  console.log('[routes] 箱型参数路由已注册（3 个端点：列表/修改/恢复默认）');
};
