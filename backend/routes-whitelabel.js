'use strict';
// 白牌多租户与同行分销 路由（backend/whitelabel.js 的 Express 接入）
//
// 关键路由是 GET /s/:slug —— 每个接入货代的可被 Agent 抓取的白牌站。
// 它必须服务端渲染（AI 爬虫不执行 JS），且必须在 sitemap 里（否则搜索引擎与 agent 找不到）。
const { persist } = require('./store');
const auth = require('./auth');
const { authUser, adminOnly } = auth;
const notify = require('./notify');
const { httpError } = notify;
const wl = require('./whitelabel');

function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.extra) Object.assign(body, e.extra);
  res.status((e && e.status) || 500).json(body);
}

function siteBase(req) {
  if (process.env.SITE_BASE_URL) return String(process.env.SITE_BASE_URL).replace(/\/$/, '');
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  return host ? proto + '://' + host : 'https://chenyuntong.cn';
}

function register(app) {
  // ---------- 白牌站（免登录，服务端渲染）----------
  app.get('/s/:slug', (req, res) => {
    try {
      const br = wl.brandBySlug(req.params.slug);
      if (!br || !br.enabled) return res.status(404).send('<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>未找到</title></head><body style="font-family:sans-serif;padding:40px"><h1>404</h1><p>该白牌站不存在或未启用。</p><p><a href="/">返回首页</a></p></body></html>');
      res.set('Content-Type', 'text/html; charset=utf-8');
      res.send(wl.brandPageHtml(siteBase(req), br.companyId));
    } catch (e) {
      res.status(500).send('internal_error');
    }
  });

  // 白牌站索引（给 sitemap 与 agent 用）
  app.get('/api/open/v1/sites', (req, res) => {
    try {
      const rows = wl.listBrands().map(b => ({
        slug: b.slug, companyId: b.companyId, brandName: b.brandName,
        tagline: b.tagline || '', plan: b.plan,
        url: siteBase(req) + '/s/' + b.slug
      }));
      res.json({ total: rows.length, sites: rows });
    } catch (e) { fail(res, e); }
  });

  app.get('/api/open/v1/plans', (req, res) => { res.json({ plans: wl.PLANS }); });

  // ---------- 品牌配置（登录态，主账户）----------
  app.get('/api/brand', authUser, adminOnly, (req, res) => {
    try { res.json({ brand: wl.brandOf(req.user.companyId || '') || {} }); } catch (e) { fail(res, e); }
  });

  app.put('/api/brand', authUser, adminOnly, (req, res) => {
    try {
      const b = wl.setBrand(req.user.companyId || '', req.body || {});
      persist();
      res.json({ brand: b });
    } catch (e) { fail(res, e); }
  });

  // ---------- 分销 ----------
  // 权限说明：原注释写「仅平台管理员」是**错的**，以代码为准——
  //   · 平台管理员 ADMIN：可代建任意公司、查看全部分销商
  //   · 主账户 isMain：可建 / 看**自己公司**的分销数据（下面 71–85 行本就允许）
  //   · 子账户：一律挡在 adminOnly 之外。分销分成是公司级商业信息，
  //     不属于操作员职责范围；前端工具箱的「白牌站」入口同样只给主账户，两端对齐。
  app.post('/api/resellers', authUser, adminOnly, (req, res) => {
    try {
      // 平台管理员可代建；普通用户只能建自己公司作为分销商
      const b = Object.assign({}, req.body || {});
      if (!b.resellerCompanyId) b.resellerCompanyId = req.user.companyId || '';
      if (req.user.role !== 'ADMIN' && b.resellerCompanyId !== (req.user.companyId || '')) {
        throw httpError(403, 'admin_only');
      }
      const r = wl.registerReseller(b);
      persist();
      res.json({ reseller: r });
    } catch (e) { fail(res, e); }
  });

  app.get('/api/resellers', authUser, adminOnly, (req, res) => {
    try {
      const cid = req.user.companyId || '';
      const all = wl.listResellers();
      const rows = require('./auth').isTruePlatformAdmin(req.user) ? all : all.filter(r => r.resellerCompanyId === cid);
      res.json({ resellers: rows, total: rows.length });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/resellers/:id/deals', authUser, adminOnly, (req, res) => {
    try {
      const rs = (wl.listResellers() || []).find(r => r.id === req.params.id);
      if (!rs) throw httpError(404, 'not_found');
      if (!require('./auth').isTruePlatformAdmin(req.user) && rs.resellerCompanyId !== (req.user.companyId || '')) throw httpError(403, 'forbidden');
      const d = wl.recordDeal(Object.assign({}, req.body || {}, { resellerId: req.params.id }));
      persist();
      res.json({ deal: d });
    } catch (e) { fail(res, e); }
  });

  app.get('/api/resellers/:id/summary', authUser, adminOnly, (req, res) => {
    try {
      const rs = (wl.listResellers() || []).find(r => r.id === req.params.id);
      if (!rs) throw httpError(404, 'not_found');
      if (!require('./auth').isTruePlatformAdmin(req.user) && rs.resellerCompanyId !== (req.user.companyId || '')) throw httpError(403, 'forbidden');
      res.json(wl.resellerSummary(req.params.id));
    } catch (e) { fail(res, e); }
  });

  console.log('[routes] 白牌多租户与同行分销已注册（公开 3 + 登录 5，共 8 个端点）');
}

module.exports = register;
module.exports.siteBase = siteBase;
