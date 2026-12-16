// 端点组：蓝海 B3 · 制裁/实体名单筛查（docs/site-spec-blueocean-sanctions.md）
// 由 server.js 末尾 require 注入，不改动 server.js 主体。
// 鉴权链铁律：app.method(path, authUser, [adminOnly], [requireMain], handler) —— authUser 必须在前。
// 公司隔离：sanctionHits 按 req.user.companyId 派生与过滤；sanctionLists/Entries 全球共享只读（写仅 requireMain）。

const { authUser, adminOnly, requireMain } = require('./auth');
const { data } = require('./store');
const sanc = require('./sanctions');
const { wrapAsync } = require('./notify');

function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.extra) Object.assign(body, e.extra);
  res.status((e && e.status) || 500).json(body);
}

// 给命中留痕附上条目摘要（前端少一次请求）
function withEntry(h) {
  const e = data.sanctionEntries[h.matchedEntryId] || {};
  return {
    hit: h,
    entry: {
      primaryName: e.primaryName, aliases: e.aliases, source: e.source,
      refNo: e.refNo, program: e.program, listVersion: h.listVersion
    }
  };
}

module.exports = function register(app) {

  // S1. POST /api/sanctions/lists/import —— 导入名单版本（仅主账户）
  app.post('/api/sanctions/lists/import', authUser, adminOnly, requireMain, wrapAsync(async (req, res) => {
    try {
      const r = await sanc.importList(req.user, req.body || {});
      res.json(r);
    } catch (e) { fail(res, e); }
  }));

  // S2. GET /api/sanctions/lists —— 名单版本列表（分页）
  app.get('/api/sanctions/lists', authUser, (req, res) => {
    try { res.json(sanc.listVersions(req.query || {})); } catch (e) { fail(res, e); }
  });

  // S3. GET /api/sanctions/lists/:lid —— 版本详情 + 条目分页/搜索
  app.get('/api/sanctions/lists/:lid', authUser, (req, res) => {
    try { res.json(sanc.listEntries(req.params.lid, req.query || {})); } catch (e) { fail(res, e); }
  });

  // S4. DELETE /api/sanctions/lists/:lid —— 软删名单版本（仅主账户）
  app.delete('/api/sanctions/lists/:lid', authUser, adminOnly, requireMain, (req, res) => {
    try { res.json(sanc.softDeleteList(req.params.lid)); } catch (e) { fail(res, e); }
  });

  // S5. POST /api/sanctions/screen —— 单实体筛查（含留痕）
  app.post('/api/sanctions/screen', authUser, (req, res) => {
    try {
      const b = req.body || {};
      const r = sanc.screenOne(req.user, {
        name: b.name, subjectType: b.subjectType, subjectId: b.subjectId, country: b.country
      });
      const hits = (r.hits || []).map(withEntry);
      res.json({ screened: true, name: b.name, hits });
    } catch (e) { fail(res, e); }
  });

  // S6. POST /api/sanctions/screen/project/:pid —— 批量筛查订单全部相关方（含留痕）
  app.post('/api/sanctions/screen/project/:pid', authUser, (req, res) => {
    try {
      const r = sanc.screenProject(req.user, req.params.pid, req.body || {});
      r.subjects = (r.subjects || []).map(s => ({
        subjectType: s.subjectType, subjectId: s.subjectId, subjectName: s.subjectName,
        hits: (s.hits || []).map(withEntry)
      }));
      res.json(r);
    } catch (e) { fail(res, e); }
  });

  // S7. GET /api/sanctions/hits —— 本公司命中留痕列表（筛选/分页）
  app.get('/api/sanctions/hits', authUser, (req, res) => {
    try { res.json(sanc.listHits(req.user, req.query || {})); } catch (e) { fail(res, e); }
  });

  // S8. PUT /api/sanctions/hits/:hid —— 处置命中（RELEASED / BLOCKED，仅管理员）
  app.put('/api/sanctions/hits/:hid', authUser, adminOnly, (req, res) => {
    try { res.json(sanc.disposeHit(req.user, req.params.hid, req.body || {})); } catch (e) { fail(res, e); }
  });

  // S9. GET/PUT /api/sanctions/pull-config —— 在线拉取配置（D2，仅主账户）
  app.get('/api/sanctions/pull-config', authUser, adminOnly, requireMain, (req, res) => {
    try { res.json({ pull: sanc.getPullConfig() }); } catch (e) { fail(res, e); }
  });
  app.put('/api/sanctions/pull-config', authUser, adminOnly, requireMain, (req, res) => {
    try { res.json({ pull: sanc.setPullConfig(req.body || {}) }); } catch (e) { fail(res, e); }
  });

  console.log('[routes] 制裁/实体名单筛查路由已注册（S1–S9 共 9 个端点）');
};
