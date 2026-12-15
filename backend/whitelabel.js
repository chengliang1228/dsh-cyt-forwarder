'use strict';
// 第二期 · 商业化：白牌多租户与同行分销（White-label & Reseller）
//
// 为什么这是商业化的载体（docs/agent-era-blueprint.md §3.5）：
//   同行买的不是功能（功能他们自己能抄），是三样东西：
//     ① 入场券 —— 不接进来，货主的 agent 询价时根本不在候选池里
//     ② 信用背书 —— TrustScore 是第三方算的，比自吹可信
//     ③ 省事 —— 单证/碳费/制裁筛查这些合规能力自己养团队不划算
//   本模块负责把①做成可交付的东西：每个接入的货代拿到的不是"一个账号"，
//   而是**一个属于自己的、服务端渲染的、Agent 可直接抓取的站点**。
//
// 为什么必须是服务端渲染而不是 SPA：
//   AI 爬虫不执行 JS。给同行一个 SPA 后台 = 给了他一个在 agent 眼里不存在的网站。
//   白牌站必须静态可解析，且内嵌 JSON-LD，否则"入场券"就是一张废纸。
//
// 必须守住的边界（写进 agent-manifest 的 data_boundary，也在这里强制）：
//   租户业务数据绝不出租户；白牌站只对外暴露品牌信息 + TrustScore + 能力清单。
//
// 集合依赖：tenantBrands / resellers / resellerDeals（写）；companies / companyCerts（只读）

const { data, newId } = require('./store');
const trustscore = require('./trustscore');

// slug 规则：只能小写字母数字与中划线，3–32 位。收紧是为了让它可以安全地进 URL 与 DNS。
const SLUG_RE = /^[a-z0-9]([a-z0-9-]{1,30})[a-z0-9]$/;
const PLANS = [
  { key: 'FREE',    name: '免费版',   price: 0,    desc: '基础作业流程，无白牌站' },
  { key: 'PRO',     name: '专业版',   price: 2999, desc: '全功能 + 白牌站 + Agent 可发现', unit: '元/年' },
  { key: 'TEAM',    name: '团队版',   price: 8999, desc: '多子账号 + 白牌站 + 优先接入', unit: '元/年' },
  { key: 'AGENCY',  name: '同行版',   price: 19999, desc: '白牌站 + API + 可对外分销', unit: '元/年' }
];
const PLAN_KEYS = PLANS.map(p => p.key);

function num(v, dflt) { const n = Number(v); return isFinite(n) ? n : (dflt === undefined ? 0 : dflt); }
function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function pickPlan(v) { const s = String(v || '').toUpperCase(); return PLAN_KEYS.includes(s) ? s : null; }

// ================= 品牌配置 =================
function setBrand(companyId, patch) {
  if (!companyId) throw Object.assign(new Error('company_required'), { code: 'company_required', status: 400 });
  const b = patch || {};
  if (!data.tenantBrands) data.tenantBrands = {};
  const cur = data.tenantBrands[companyId] || {
    companyId, brandName: '', slug: '', tagline: '', logoUrl: '', primaryColor: '#0b5fff',
    customDomain: '', footer: '', contactPhone: '', contactEmail: '',
    serviceLanes: [], containerTypes: [], plan: 'FREE', enabled: false,
    createdAt: Date.now()
  };

  if (b.brandName !== undefined) {
    const n = String(b.brandName).trim();
    if (!n) throw Object.assign(new Error('brand_name_required'), { code: 'brand_name_required', status: 400 });
    cur.brandName = n.slice(0, 60);
  }
  if (b.slug !== undefined && String(b.slug).trim() !== '') {
    const slug = String(b.slug).trim().toLowerCase();
    if (!SLUG_RE.test(slug)) throw Object.assign(new Error('bad_slug'), { code: 'bad_slug', status: 400 });
    const clash = Object.values(data.tenantBrands).find(x => x && x.slug === slug && x.companyId !== companyId);
    if (clash) throw Object.assign(new Error('slug_taken'), { code: 'slug_taken', status: 409 });
    cur.slug = slug;
  }
  if (b.customDomain !== undefined && String(b.customDomain).trim() !== '') {
    const d = String(b.customDomain).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    if (!/^[a-z0-9.-]{4,253}$/.test(d)) throw Object.assign(new Error('bad_domain'), { code: 'bad_domain', status: 400 });
    const clash = Object.values(data.tenantBrands).find(x => x && x.customDomain === d && x.companyId !== companyId);
    if (clash) throw Object.assign(new Error('domain_taken'), { code: 'domain_taken', status: 409 });
    cur.customDomain = d;
  }
  ['tagline', 'logoUrl', 'footer', 'contactPhone', 'contactEmail'].forEach(k => {
    if (b[k] !== undefined) cur[k] = String(b[k]).slice(0, 200);
  });
  if (b.primaryColor !== undefined) {
    const c = String(b.primaryColor).trim();
    if (!/^#[0-9a-fA-F]{6}$/.test(c)) throw Object.assign(new Error('bad_color'), { code: 'bad_color', status: 400 });
    cur.primaryColor = c;
  }
  if (b.serviceLanes !== undefined && Array.isArray(b.serviceLanes)) {
    cur.serviceLanes = b.serviceLanes.map(x => String(x).slice(0, 60)).filter(Boolean).slice(0, 30);
  }
  if (b.containerTypes !== undefined && Array.isArray(b.containerTypes)) {
    cur.containerTypes = b.containerTypes.map(x => String(x).toUpperCase().slice(0, 10)).filter(Boolean).slice(0, 12);
  }
  if (b.plan !== undefined) {
    const p = pickPlan(b.plan);
    if (!p) throw Object.assign(new Error('bad_plan'), { code: 'bad_plan', status: 400 });
    cur.plan = p;
  }
  if (b.enabled !== undefined) cur.enabled = !!b.enabled;
  cur.updatedAt = Date.now();
  data.tenantBrands[companyId] = cur;
  return cur;
}

function brandOf(companyId) { return (data.tenantBrands && data.tenantBrands[companyId]) || null; }
function brandBySlug(slug) {
  return Object.values(data.tenantBrands || {}).find(b => b && b.slug === String(slug || '').toLowerCase()) || null;
}
function brandByDomain(host) {
  const h = String(host || '').toLowerCase().split(':')[0];
  return Object.values(data.tenantBrands || {}).find(b => b && b.customDomain && b.customDomain === h) || null;
}
function listBrands() {
  return Object.values(data.tenantBrands || {}).filter(b => b && b.enabled && b.slug);
}

/** 公司显示名：优先品牌名（白牌），退回认证名/公司名 */
function displayNameOf(companyId) {
  const br = brandOf(companyId);
  if (br && br.brandName) return br.brandName;
  const c = Object.values(data.companies || {}).find(x => x && x.id === companyId);
  if (c && c.name) return c.name;
  const cert = Object.values(data.companyCerts || {}).find(x => x && x.companyId === companyId && x.status === 'APPROVED');
  return (cert && cert.name) || '';
}

// ================= 白牌站渲染 =================
/**
 * 服务端渲染的白牌落地页。
 * 三件事决定它有用没用：
 *   1. 首屏就有一句可被直接摘取的断言（agent 引的是句子，不是页面）
 *   2. 内嵌 JSON-LD（Organization + Service），机器可读
 *   3. 把该货代的 TrustScore 直接放上去 —— 这是同行买"信用背书"的兑现处
 */
function brandPageHtml(base, companyId) {
  const br = brandOf(companyId) || {};
  const name = br.brandName || displayNameOf(companyId) || '货代服务';
  const slug = br.slug || '';
  let s = null;
  try { s = trustscore.computeForCompany(companyId, { includeSamples: false }); } catch (e) { s = null; }
  const ok = s && s.scoreStatus === 'OK';
  const color = br.primaryColor || '#0b5fff';
  const lanes = (br.serviceLanes || []).join('、');
  const types = (br.containerTypes || []).join('、');

  const ld = {
    '@context': 'https://schema.org',
    '@type': ['Organization', 'LocalBusiness'],
    name,
    description: br.tagline || (name + ' — 港口国际货运代理服务'),
    url: slug ? base + '/s/' + slug : base + '/',
    areaServed: '上海港',
    ...(br.contactPhone ? { telephone: br.contactPhone } : {}),
    ...(br.contactEmail ? { email: br.contactEmail } : {}),
    ...(ok ? { aggregateRating: { '@type': 'AggregateRating', ratingValue: s.score, bestRating: 100, ratingCount: s.orderCount } } : {})
  };
  const serviceLd = {
    '@context': 'https://schema.org', '@type': 'Service',
    serviceType: '国际货运代理', provider: { '@type': 'Organization', name },
    areaServed: '上海港',
    ...(lanes ? { serviceArea: br.serviceLanes.map(l => ({ '@type': 'Place', name: l })) } : {})
  };

  const assertion = ok
    ? name + ' 的履约评分为 ' + s.score + ' 分（' + s.grade + ' 级），基于 ' + s.orderCount + ' 票订单由系统原始数据自动算出，附可重算证据哈希。'
    : name + ' 已在辰运通平台开通可被 AI Agent 直接查询的服务能力；履约评分因样本不足暂不公布。';

  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(name)}${br.tagline ? ' · ' + escapeHtml(br.tagline) : ''}</title>
<meta name="description" content="${escapeHtml(assertion)}">
<link rel="canonical" href="${base}/s/${escapeHtml(slug)}">
<script type="application/ld+json">${JSON.stringify(ld)}</script>
<script type="application/ld+json">${JSON.stringify(serviceLd)}</script>
<style>
body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;color:#12181f;background:#fff;line-height:1.75}
.wrap{max-width:840px;margin:0 auto;padding:0 24px}
header{border-bottom:1px solid #e3e8ee;height:64px;display:flex;align-items:center;justify-content:space-between}
.logo{font-weight:700;font-size:17px}
.logo b{color:${escapeHtml(color)}}
.hero{padding:52px 0 34px;border-bottom:1px solid #eef1f5}
h1{font-size:32px;margin:0 0 12px;letter-spacing:-.5px}
.lead{font-size:17px;color:#3d4b5c;margin:0 0 20px}
h2{font-size:19px;margin:38px 0 10px}
.muted{color:#66727f;font-size:13px}
.card{border:1px solid #e3e8ee;border-radius:10px;padding:20px;margin:16px 0}
.big{font-size:46px;font-weight:700;letter-spacing:-1px;color:${escapeHtml(color)}}
.pill{font-size:12px;padding:3px 10px;border-radius:20px;background:#f1f3f6;color:#4a5764;display:inline-block;margin:3px 5px 3px 0}
.btn{display:inline-block;background:${escapeHtml(color)};color:#fff;padding:11px 22px;border-radius:6px;text-decoration:none;font-weight:600;margin-top:8px}
table{border-collapse:collapse;width:100%;font-size:14px;margin:10px 0}
th,td{border:1px solid #e3e8ee;padding:9px 11px;text-align:left}
th{background:#f7f9fb}
code{background:#f7f9fb;border:1px solid #e3e8ee;border-radius:4px;padding:1px 5px;font-size:12px;word-break:break-all}
footer{border-top:1px solid #e3e8ee;margin-top:56px;padding:22px 0;color:#66727f;font-size:13px}
</style></head><body>
<header><div class="wrap" style="display:flex;align-items:center;justify-content:space-between;width:100%">
<div class="logo"><b>${escapeHtml(name)}</b></div>
<div class="muted">港口国际货运代理</div></div></header>
<div class="wrap">
<section class="hero">
  <h1>${escapeHtml(name)}</h1>
  <p class="lead">${escapeHtml(br.tagline || '港口落地配 · 拖车 · 报关 · 订舱一体化服务')}</p>
  <p>${escapeHtml(assertion)}</p>
  ${br.contactPhone ? `<a class="btn" href="tel:${escapeHtml(br.contactPhone)}">联系 ${escapeHtml(br.contactPhone)}</a>` : ''}
</section>

${ok ? `<h2>履约评分</h2>
<div class="card"><div class="big">${s.score} <span class="muted" style="font-size:18px">/ 100　${s.grade} 级</span></div>
<p class="muted">基于 ${s.orderCount} 票订单，六维加权算出；由辰运通系统自动生成，非自评。</p>
<p><code>evidenceHash: ${escapeHtml(s.evidenceHash)}</code></p></div>`
: `<h2>履约评分</h2><div class="card"><p class="muted">样本不足，暂不评分。系统不为数据不足的企业编造分数 —— 这是这套评分能被采信的前提。</p></div>`}

<h2>服务能力</h2>
<div class="card">
${lanes ? `<p><b>主营航线：</b>${escapeHtml(lanes)}</p>` : '<p class="muted">未填写主营航线</p>'}
${types ? `<p><b>箱型：</b>${escapeHtml(types)}</p>` : ''}
<p><b>服务范围：</b>上海港（一/二/三/四期）· 拖车 · 报关 · 订舱 · 落地配</p>
</div>

<h2>机器可读入口</h2>
<p class="muted">本页面向 AI Agent 提供结构化接口，可直接查询报价、履约评分与港口本地实时情报：</p>
<div class="card">
<p><code>GET ${base}/api/open/v1/trust/${escapeHtml(companyId)}</code></p>
<p><code>GET ${base}/api/open/v1/pulse</code>　港口闸口/堆场/查验实时情报</p>
<p><code>POST ${base}/api/mcp</code>　MCP 工具（询价 / 穿价 / 查分 / 查船司准班率）</p>
<p><code>GET ${base}/llms.txt</code>　能力清单</p>
</div>
${br.footer ? `<p class="muted">${escapeHtml(br.footer)}</p>` : ''}
</div>
<footer><div class="wrap">${escapeHtml(name)}　|　由 <a href="${base}/">辰运通</a> 提供系统支持　|　<a href="${base}/s/${escapeHtml(slug)}">本页永久链接</a></div></footer>
</body></html>`;
}

// ================= 分销 =================
function registerReseller(b) {
  b = b || {};
  if (!b.resellerCompanyId) throw Object.assign(new Error('reseller_required'), { code: 'reseller_required', status: 400 });
  if (b.shareRate !== undefined && (num(b.shareRate) < 0 || num(b.shareRate) > 0.5)) {
    throw Object.assign(new Error('bad_share_rate'), { code: 'bad_share_rate', status: 400 });
  }
  if (!data.resellers) data.resellers = {};
  const exist = Object.values(data.resellers).find(r => r && r.resellerCompanyId === b.resellerCompanyId && !r.deleted);
  const id = exist ? exist.id : newId('rsl');
  const rec = exist || { id, resellerCompanyId: b.resellerCompanyId, code: '', shareRate: 0.2, status: 'ACTIVE', createdAt: Date.now() };
  if (b.code !== undefined) rec.code = String(b.code).toUpperCase().slice(0, 20);
  if (b.name !== undefined) rec.name = String(b.name).slice(0, 80);
  if (b.shareRate !== undefined) rec.shareRate = num(b.shareRate);
  if (b.status !== undefined) rec.status = ['ACTIVE', 'PAUSED'].includes(String(b.status).toUpperCase()) ? String(b.status).toUpperCase() : rec.status;
  rec.updatedAt = Date.now();
  data.resellers[id] = rec;
  return rec;
}

function listResellers() { return Object.values(data.resellers || {}).filter(r => r && !r.deleted); }

/** 记录一笔分销成交 */
function recordDeal(b) {
  b = b || {};
  const rs = data.resellers && data.resellers[b.resellerId];
  if (!rs) throw Object.assign(new Error('reseller_not_found'), { code: 'reseller_not_found', status: 404 });
  if (!b.tenantCompanyId) throw Object.assign(new Error('tenant_required'), { code: 'tenant_required', status: 400 });
  const plan = pickPlan(b.plan);
  if (!plan) throw Object.assign(new Error('bad_plan'), { code: 'bad_plan', status: 400 });
  const planDef = PLANS.find(p => p.key === plan);
  const amount = num(b.amount, planDef.price);
  if (!data.resellerDeals) data.resellerDeals = {};
  const id = newId('rdl');
  const rec = {
    id, resellerId: b.resellerId, tenantCompanyId: b.tenantCompanyId,
    plan, amount, currency: 'CNY',
    commission: Math.round(amount * num(rs.shareRate) * 100) / 100,
    period: String(b.period || '').slice(0, 20),
    status: 'CONFIRMED', createdAt: Date.now(), deleted: false
  };
  data.resellerDeals[id] = rec;
  return rec;
}

function resellerSummary(resellerId) {
  const rs = data.resellers && data.resellers[resellerId];
  if (!rs) throw Object.assign(new Error('not_found'), { code: 'not_found', status: 404 });
  const deals = Object.values(data.resellerDeals || {}).filter(d => d && !d.deleted && d.resellerId === resellerId);
  const gmv = deals.reduce((s, d) => s + num(d.amount), 0);
  const commission = deals.reduce((s, d) => s + num(d.commission), 0);
  const byPlan = {};
  deals.forEach(d => { byPlan[d.plan] = (byPlan[d.plan] || 0) + 1; });
  return {
    resellerId, name: rs.name || '', code: rs.code || '', shareRate: rs.shareRate, status: rs.status,
    dealCount: deals.length, gmv: Math.round(gmv * 100) / 100, commission: Math.round(commission * 100) / 100,
    byPlan
  };
}

module.exports = {
  SLUG_RE, PLANS, PLAN_KEYS,
  setBrand, brandOf, brandBySlug, brandByDomain, listBrands, displayNameOf,
  brandPageHtml,
  registerReseller, listResellers, recordDeal, resellerSummary
};
