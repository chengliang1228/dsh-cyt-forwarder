'use strict';
// 专精矩阵 Specialization · 公开只读路由（P7）
// --------------------------------------------------------------------------
// 与 routes-dest.js 同一套设计：/api/open/v1/specialization/* 免登录、不挂 auth、
// 不挂 apiKeyGuard——让任何货主的 agent 都能查"谁懂我这批货"。输入全靠传入，不读库写库。
const specialization = require('./specialization');

function fail(res, e) {
  const body = { error: (e && e.code) || 'bad_request' };
  if (e && e.message) body.message = e.message;
  res.status((e && e.status) || 400).json(body);
}

function register(app) {
  // 注意：/search 与 /taxonomy 必须在 /:companyId 之前注册——
  // 否则 :companyId 会把 "search"/"taxonomy" 当成 companyId 吞掉（Express 按注册顺序命中首条）。
  // 专精货代匹配：货类 + 目的港必填，origin/箱型可选缩小；只返回已出分的格
  app.get('/api/open/v1/specialization/search', (req, res) => {
    try {
      const q = req.query || {};
      res.json(specialization.search({
        cargoType: q.cargoType, origin: q.origin, destPort: q.destPort,
        containerType: q.containerType, limit: q.limit
      }));
    } catch (e) { fail(res, e); }
  });

  // 分类法：前端下拉用（货类 / 箱型 复用既有枚举，港口代码动态汇总）
  app.get('/api/open/v1/specialization/taxonomy', (req, res) => {
    try { res.json(specialization.taxonomy()); }
    catch (e) { fail(res, e); }
  });

  // 某公司专精矩阵：按 货类×起运港×目的港×箱型 切格，逐格给指标（<5 票不给分）
  app.get('/api/open/v1/specialization/:companyId', (req, res) => {
    try { res.json(specialization.computeForCompany(req.params.companyId)); }
    catch (e) { fail(res, e); }
  });

  console.log('[routes] 专精矩阵已注册（公开 3 个端点：/specialization/search | /taxonomy | /:companyId）');
}

module.exports = register;
