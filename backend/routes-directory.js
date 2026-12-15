'use strict';
// 公开企业名录（Public Directory）—— 用户拍板「愿意公开企业名录」后的生产落地。
//
// 硬性边界（隐私决策，违反即事故）：
//   · 输出字段白名单固定 9 个，显式逐字段构造 row，绝不展开源对象、绝不外泄任何敏感字段。
//   · 默认 opt-in 关闭：仅 publicDirectory===true 的企业公开；显式 false 永远不公开。
//     DIRECTORY_DEFAULT_OPT_IN==='1' 时，对「未显式设 false」的企业默认公开（默认关闭，不擅自全量公开）。
//   · 绝不输出：联系人/手机/邮箱/详细地址/账号/API Key/订单/账单/报价/内部备注/deleted/权限字段。
//   · trustScore 样本不足输出 null（insufficient_data，不编 0 分）；源数据没有的字段给 null，绝不猜测填充
//     （尤其不把 whitelabel 里硬编码的 '上海港' 营销文案当作企业 region）。
//   · 只注册新端点，不改动任何现有 trust / sites / whitelabel 接口行为。
const { data } = require('./store');
const trustscore = require('./trustscore');
const rl = require('./ratelimit');
const { publicContactHtml } = require('./public-contact');

// ================= 字段白名单与公开边界 =================
const DIRECTORY_FIELDS = [
  'companyId', 'name', 'slug', 'region', 'services',
  'verified', 'trustScore', 'joinedMonth', 'website'
];

function boundary() {
  return {
    fields: DIRECTORY_FIELDS.slice(),
    optIn: process.env.DIRECTORY_DEFAULT_OPT_IN === '1'
      ? 'DIRECTORY_DEFAULT_OPT_IN=1：未显式设置 publicDirectory:false 的企业默认公开（显式 false 仍不公开）。'
      : '默认关闭：仅 publicDirectory===true 的企业公开；设置 DIRECTORY_DEFAULT_OPT_IN=1 可改为默认公开。',
    contactInfo: '不含任何联系方式（联系人、手机、邮箱、详细地址），也不含账号、API Key、订单、账单、报价、内部备注及 deleted/权限字段。',
    trustScore: '样本不足时返回 null（insufficient_data，不编 0 分）。',
    source: 'companies / tenantBrands(仅启用者) / companyCerts 逐字段确定性映射；取不到的字段给 null，绝不猜测填充。'
  };
}

// ================= 小工具 =================
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function siteBase(req) {
  if (process.env.SITE_BASE_URL) return String(process.env.SITE_BASE_URL).replace(/\/$/, '');
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  return host ? proto + '://' + host : ''; // 兜底空串，绝不硬编码虚构域名
}
function clientIp(req) {
  const xf = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return String(xf || req.ip || 'unknown');
}
function apiFail(res, e) {
  const status = (e && e.status) || 500;
  res.status(status).json({ error: (e && e.code) || 'internal_error', message: (e && e.message) || undefined });
}

/** 字符串字段：trim + 截断，空值一律 null（不猜测填充）。 */
function shortStr(v, max) {
  if (v == null) return null;
  const s = String(v).trim().slice(0, max || 100);
  return s === '' ? null : s;
}
/** 数组字段：仅保留字符串/数字，逐项截断，空数组返回 null。 */
function strArray(v) {
  if (!Array.isArray(v)) return null;
  const a = v.filter(x => typeof x === 'string' || typeof x === 'number')
    .map(x => String(x).trim().slice(0, 60)).filter(Boolean).slice(0, 30);
  return a.length ? a : null;
}
/** joinedMonth：从真实字段 createdAt 确定性派生 YYYY-MM；无有效时间则 null。 */
function joinedMonthOf(createdAt) {
  const t = Number(createdAt);
  if (!Number.isFinite(t) || t <= 0) return null;
  const d = new Date(t);
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1);
}
/** trustScore：只认 scoreStatus==='OK' 的分数；样本不足返回 null（TrustScore 铁律，不给 0 分）。 */
function trustScoreOf(companyId) {
  try {
    const s = trustscore.computeForCompany(companyId, { includeSamples: false });
    return (s && s.scoreStatus === 'OK' && typeof s.score === 'number') ? s.score : null;
  } catch (e) { return null; }
}
/** verified：从 P10 真实认证状态确定性派生，无任何认证信息时给 null。 */
function verifiedOf(c) {
  if (typeof c.verified === 'boolean') return c.verified;
  const certs = Object.values(data.companyCerts || {}).filter(x => x && x.companyId === c.id);
  if (c.certStatus === 'APPROVED' || certs.some(x => x.status === 'APPROVED')) return true;
  const hasInfo = (c.certStatus != null && String(c.certStatus).trim() !== '') || certs.length > 0;
  return hasInfo ? false : null;
}

/** 显式逐字段构造：白名单之外的任何源字段都进不了返回值。 */
function directoryRow(c) {
  const br = (data.tenantBrands || {})[c.id] || null;
  const useBrand = !!(br && br.enabled); // 与 wl.listBrands() 口径一致：仅启用品牌对外
  return {
    companyId: shortStr(c.id, 64),
    name: shortStr(useBrand && br.brandName ? br.brandName : c.name, 100),
    slug: shortStr(useBrand ? br.slug : null, 64),
    region: shortStr(c.region, 60), // 源数据无可靠 region → null，绝不硬编码
    services: strArray(useBrand ? br.serviceLanes : (Array.isArray(c.services) ? c.services : null)),
    verified: verifiedOf(c),
    trustScore: trustScoreOf(c.id),
    joinedMonth: joinedMonthOf(c.createdAt),
    website: shortStr(c.website || (useBrand ? br.customDomain : null), 120)
  };
}

// ================= opt-in 与查询 =================
/** 显式 true 公开；显式 false 永不公开；未设置时看 DIRECTORY_DEFAULT_OPT_IN（默认关闭）。 */
function isOptedIn(c) {
  if (c.publicDirectory === true) return true;
  if (c.publicDirectory === false) return false;
  return process.env.DIRECTORY_DEFAULT_OPT_IN === '1';
}
function collectRows(query) {
  let list = Object.values(data.companies || {})
    .filter(c => c && !c.deleted && isOptedIn(c)) // 已注销企业不公开
    .map(directoryRow);
  const q = String(query && query.q != null ? query.q : '').slice(0, 50).trim().toLowerCase();
  if (q) list = list.filter(r => String(r.name || '').toLowerCase().indexOf(q) >= 0);
  const region = String(query && query.region != null ? query.region : '').slice(0, 60).trim().toLowerCase();
  if (region) list = list.filter(r => String(r.region || '').toLowerCase() === region);
  list.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''))
    || String(a.companyId || '').localeCompare(String(b.companyId || '')));
  return list;
}
function dirPage(q) {
  let page = parseInt(q && q.page, 10);
  let pageSize = parseInt(q && q.pageSize, 10);
  if (!(page >= 1)) page = 1;
  if (!(pageSize >= 1)) pageSize = 20;
  if (pageSize > 50) pageSize = 50; // 上限 50
  return { page, pageSize };
}

// ================= HTML 表格页（SSR，无 JS 可读） =================
function cell(v) {
  if (v === null || v === undefined || v === '') return '<span class="muted">—</span>';
  if (Array.isArray(v)) return esc(v.join('、'));
  if (typeof v === 'boolean') return esc(v ? '是' : '否');
  return esc(String(v));
}
function rowsHtml(rows) {
  if (!rows.length) {
    return '<tr><td colspan="9" class="muted">暂无公开的企业条目（默认 opt-in 关闭，仅企业显式同意公开后才会出现在这里）。</td></tr>';
  }
  return rows.map(r => `<tr>
    <td>${cell(r.companyId)}</td>
    <td>${cell(r.name)}</td>
    <td>${cell(r.slug)}</td>
    <td>${cell(r.region)}</td>
    <td>${cell(r.services)}</td>
    <td>${r.verified === null ? '<span class="muted">—</span>' : esc(r.verified ? '已认证' : '未认证')}</td>
    <td>${r.trustScore === null ? '<span class="pill">样本不足</span>' : '<b>' + esc(r.trustScore) + '</b>'}</td>
    <td>${cell(r.joinedMonth)}</td>
    <td>${cell(r.website)}</td>
  </tr>`).join('');
}
function directoryPage(req, rows) {
  const base = siteBase(req);
  const canonical = base ? base + '/directory' : '/directory';
  const b = boundary();
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>公开企业名录 · 辰运通</title>
<meta name="description" content="辰运通平台公开企业名录：仅收录显式同意公开的企业，字段严格白名单，不含任何联系方式；TrustScore 样本不足不评分。">
<link rel="canonical" href="${esc(canonical)}">
<style>
body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;color:#12181f;background:#fff;line-height:1.75}
a{color:#0b5fff;text-decoration:none}.wrap{max-width:1000px;margin:0 auto;padding:0 24px}
header{border-bottom:1px solid #e3e8ee;height:60px;display:flex;align-items:center}.logo{font-weight:700}.logo span{color:#0b5fff}
h1{font-size:26px;margin:32px 0 8px}.muted{color:#66727f;font-size:13px}
.note{background:#f7f9fb;border-left:3px solid #0b5fff;padding:14px 16px;margin:18px 0;border-radius:0 6px 6px 0;font-size:14px;color:#3d4a58}
.note p{margin:8px 0}code{background:#eef2f7;padding:1px 5px;border-radius:3px;font-size:12px}
table{border-collapse:collapse;width:100%;margin:16px 0;font-size:13px}th,td{border:1px solid #e3e8ee;padding:8px 10px;text-align:left;vertical-align:top;word-break:break-word}th{background:#f7f9fb;white-space:nowrap}
.pill{font-size:12px;padding:2px 8px;border-radius:20px;background:#f1f3f6;color:#66727f}
footer{border-top:1px solid #e3e8ee;margin-top:56px;padding:22px 0;color:#66727f;font-size:13px}
</style></head><body>
<header><div class="wrap"><div class="logo"><a href="/">辰运通<span>·</span></a> 公开企业名录</div></div></header>
<div class="wrap">
<h1>公开企业名录</h1>
<div class="note"><b>公开边界</b>
<p>${esc(b.optIn)}</p>
<p>输出字段白名单（${b.fields.length} 项）：<code>${esc(b.fields.join('、'))}</code>。源数据取不到的字段留空（—），绝不猜测填充。</p>
<p><strong>${esc(b.contactInfo)}</strong></p>
<p>TrustScore：${esc(b.trustScore)}　来源：${esc(b.source)}</p>
</div>
<p class="muted">当前共 ${rows.length} 家企业公开。</p>
<table><thead><tr>
<th>companyId</th><th>name</th><th>slug</th><th>region</th><th>services</th>
<th>verified</th><th>trustScore</th><th>joinedMonth</th><th>website</th>
</tr></thead><tbody>${rowsHtml(rows)}</tbody></table>
<p class="muted">如需更正或下架条目，请通过站内注册 / 登录后与平台对接，我们会人工处理。</p>
</div>
<footer><div class="wrap">辰运通 · ChenyunTong　|　<a href="/">首页</a> · <a href="/admin">注册 / 登录</a> · <a href="/directory">企业名录</a><br>${publicContactHtml()}<a href="https://beian.miit.gov.cn" target="_blank" rel="noopener">沪ICP备2026062434号-1</a></div></footer>
</body></html>`;
}

// ================= 限流（对齐 routes-openapi.openApiGuard）=================
function directoryRate(req, res) {
  const r = rl.directoryIpLimiter.hit('dir:' + clientIp(req));
  res.set('X-RateLimit-Remaining', String(r.allowed ? r.remaining : 0));
  if (!r.allowed) res.set('Retry-After', String(r.retryAfter));
  return r;
}

// ================= 路由注册 =================
module.exports = function (app) {

  // 免登录 JSON API。注意：/api/open/v1/* 已由 routes-openapi 的 openApiGuard/openAudit 覆盖，
  // 此处再叠一层专门的 directoryIpLimiter，互不改动既有行为。
  app.get('/api/open/v1/directory', (req, res) => {
    const r = directoryRate(req, res);
    if (!r.allowed) {
      return res.status(429).json({ error: 'rate_limited', retryAfter: r.retryAfter, message: '查询过于频繁，请稍后再试。' });
    }
    try {
      const list = collectRows(req.query);
      const { page, pageSize } = dirPage(req.query);
      res.json({
        items: list.slice((page - 1) * pageSize, page * pageSize),
        page, pageSize, total: list.length,
        boundary: boundary()
      });
    } catch (e) { return apiFail(res, e); }
  });

  // 免登录 SSR 表格页（无 JS 可读）
  app.get('/directory', (req, res) => {
    const r = directoryRate(req, res);
    if (!r.allowed) {
      return res.status(429).set('Content-Type', 'text/html; charset=utf-8').send(
        '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>请求过于频繁</title></head>' +
        '<body style="font-family:sans-serif;padding:40px"><h1>429</h1><p>查询过于频繁，请 ' + esc(r.retryAfter) +
        ' 秒后再试。</p><p><a href="/directory">返回名录</a></p></body></html>'
      );
    }
    try {
      const rows = collectRows(req.query);
      res.set('Content-Type', 'text/html; charset=utf-8').send(directoryPage(req, rows));
    } catch (e) {
      res.status(500).set('Content-Type', 'text/html; charset=utf-8').send(
        '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>错误</title></head><body><p>internal_error</p></body></html>'
      );
    }
  });

  console.log('[routes] 公开企业名录已注册（公开 2 个端点）');
};
