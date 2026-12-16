'use strict';
// ==========================================================================
// 同行甩货板 PeerLoad · 路由（第八期）
// --------------------------------------------------------------------------
// 分工：
//   公开只读（免登录 + IP 限流）→ /api/open/v1/peerload/*
//   同行操作（登录 + 公司隔离）→ /api/peerload/*
//   服务端渲染页                → /peerload
//
// 为什么公开读：甩货板的价值来自覆盖率。一家货代今天要甩一票湖州家具到地中海，
// 只有板上有足够多的人在看，这票才甩得掉。把板子锁在登录后面，等于把它变回微信群。
// 但**联系方式永不公开**——这是防骚扰与防绕开平台的唯一护栏，写死在这里。
// ==========================================================================
const peerload = require('./peerload');
const auth = require('./auth');
const { authUser } = auth;
const notify = require('./notify');
const { httpError, logOp } = notify;
const rl = require('./ratelimit');
const { data, persist } = require('./store');

function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.message) body.message = e.message;
  res.status((e && e.status) || 500).json(body);
}
function str(v, max) { const s = String(v == null ? '' : v).trim(); return max ? s.slice(0, max) : s; }

// 匿名公开端点限流：与 /api/open/v1/* 同额度（默认 300 次/分钟）
function openGuard(req, res, next) {
  const ip = String(req.ip || req.headers['x-forwarded-for'] || 'unknown');
  const r = rl.openApiIpLimiter.hit('peerload:' + ip);
  if (!r.allowed) {
    res.set('Retry-After', String(r.retryAfter));
    return res.status(429).json({ error: 'rate_limited', retryAfter: r.retryAfter });
  }
  res.set('X-RateLimit-Remaining', String(r.remaining));
  next();
}

// —— SSR 页用：与 routes-publictools.js 同款外壳（AI 爬虫不执行 JS）——
function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function siteBase(req) {
  if (process.env.SITE_BASE_URL) return String(process.env.SITE_BASE_URL).replace(/\/$/, '');
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  return host ? proto + '://' + host : '';
}
function shell(req, { title, desc, h1, sub, body, canonical }) {
  const base = siteBase(req);
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<meta name="description" content="${escapeHtml(desc)}">
<link rel="canonical" href="${escapeHtml(canonical)}">
<script type="application/ld+json">${JSON.stringify({
    '@context': 'https://schema.org', '@type': 'WebPage', name: title, description: desc,
    url: base + canonical,
    isPartOf: { '@type': 'WebSite', name: '辰运通 ChenyunTong', url: base + '/' }
  })}</script>
<style>body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;color:#12181f;background:#fff;line-height:1.7}
a{color:#0b5fff;text-decoration:none}.wrap{max-width:1040px;margin:0 auto;padding:0 24px}
header{border-bottom:1px solid #e3e8ee;height:60px;display:flex;align-items:center;gap:18px;flex-wrap:wrap}
.logo{font-weight:700}.logo span{color:#0b5fff}
header .nav a{font-size:14px;color:#66727f;margin-right:14px}
h1{font-size:26px;margin:30px 0 6px}h2{font-size:18px;margin:28px 0 8px}
.muted{color:#66727f;font-size:13px}
table{border-collapse:collapse;width:100%;margin:14px 0;font-size:14px}th,td{border:1px solid #e3e8ee;padding:8px 10px;text-align:left;vertical-align:top}th{background:#f7f9fb}
.note{background:#f7f9fb;border-left:3px solid #0b5fff;padding:14px 16px;margin:18px 0;border-radius:0 6px 6px 0;font-size:14px;color:#3d4a58}
.warn{background:#fff6f6;border-left-color:#e5484d;color:#8a1f1a}
.ok{background:#f2fbf6;border-left-color:#24a159;color:#0a7f5a}
.tag{display:inline-block;font-size:12px;padding:2px 8px;border-radius:10px;background:#eef4ff;color:#0b5fff;margin-right:6px}
.tagc{background:#f2fbf6;color:#0a7f5a}.tago{background:#fff6e5;color:#8a5a00}
.empty{padding:26px;text-align:center;color:#66727f;background:#fafbfc;border:1px dashed #d6dde6;border-radius:8px}
footer{border-top:1px solid #e3e8ee;margin-top:48px;padding:20px 0;color:#66727f;font-size:13px}
</style></head><body>
<header class="wrap"><div class="logo">辰运通<span>·</span>港口货代</div>
<div class="nav"><a href="/">首页</a><a href="/peerload">同行甩货板</a><a href="/trust">履约榜</a><a href="/xray">报价体检</a><a href="/pulse">港口情报</a></div></header>
<div class="wrap"><h1>${escapeHtml(h1)}</h1><p class="muted">${escapeHtml(sub)}</p>${body}</div>
<footer class="wrap">辰运通 ChenyunTong · 数据由入驻货代自行登记，未经第三方核实<br><a href="https://beian.miit.gov.cn" target="_blank" rel="noopener">沪ICP备2026062434号-1</a></footer>
</body></html>`;
}

function register(app) {
  peerload.ensure();

  // ===================== 公开只读（免登录） =====================

  // 甩货板：匿名可见，无联系方式
  app.get('/api/open/v1/peerload/board', openGuard, (req, res) => {
    try { res.json(peerload.board(req.query || {})); }
    catch (e) { fail(res, e); }
  });

  // 市场概览：让 agent 能回答"这个板子活不活跃"
  app.get('/api/open/v1/peerload/stats', openGuard, (req, res) => {
    try { res.json(peerload.stats()); }
    catch (e) { fail(res, e); }
  });

  // 舱位协同池：按航线聚合的闲置舱位视图（公开只读，无联系方式）
  app.get('/api/open/v1/peerload/pool', openGuard, (req, res) => {
    try { res.json(peerload.bookingPool(req.query || {})); }
    catch (e) { fail(res, e); }
  });

  // 某家公司的同行合作信誉（样本 < 3 条返回 insufficient_data，绝不编造分数）
  app.get('/api/open/v1/peertrust/:companyId', openGuard, (req, res) => {
    try {
      res.json({
        companyId: req.params.companyId,
        peerTrust: peerload.peerTrust(req.params.companyId),
        minSample: peerload.MIN_DEALS
      });
    } catch (e) { fail(res, e); }
  });

  // ===================== 服务端渲染页 =====================
  app.get('/peerload', (req, res) => {
    try {
      const out = peerload.board(Object.assign({}, req.query || {}, { limit: 50 }));
      const st = peerload.stats();
      const rows = out.rows.map(l => {
        const trust = l.peerTrust && l.peerTrust.status === 'OK'
          ? `<span class="tag tagc">成交 ${l.peerTrust.dealCount} 单 · 完成率 ${l.peerTrust.completionRate}%</span>`
          : '<span class="tag">信誉样本不足</span>';
        const price = l.priceMode === 'FIXED' && l.price
          ? `${escapeHtml(l.currency)} ${l.price}`
          : (l.kind === 'CARGO' && l.rebateRate ? `返点 ${l.rebateRate}%` : '面议');
        const days = Math.max(0, Math.ceil((l.expiresAt - Date.now()) / 86400000));
        return `<tr>
<td>${escapeHtml(l.loadNo)}<br><span class="tag ${l.kind === 'CARGO' ? '' : (l.kind === 'SPACE' ? 'tagc' : 'tago')}">${escapeHtml(l.kindName || l.kind)}</span></td>
<td>${escapeHtml(l.origin)} → ${escapeHtml(l.destPort)}<br><span class="muted">${escapeHtml(l.containerType || '—')}${l.quantity ? ' × ' + l.quantity : ''}</span></td>
<td>${escapeHtml(l.cargoType || '—')}<br><span class="muted">${escapeHtml((l.cargoDesc || '').slice(0, 40))}</span></td>
<td>${escapeHtml(String(price))}</td>
<td>${trust}${l.publisherCertified ? '<span class="tag">已认证</span>' : ''}</td>
<td class="muted">${days} 天后过期<br>${l.claimCount} 条申请</td>
</tr>`;
      }).join('');
      const body = `
<div class="note"><b>这块板子不按价格排序。</b>一旦按价格排，它会立刻退化成压价场，然后死掉——
国内"货主公开招标"这条路已被证伪三轮。这里只做同行之间的转单/甩舱/甩车，排序按临期优先与时间倒序。</div>
<h2>市场概览</h2>
<table><tr><th>在挂</th><th>已被接</th><th>甩货</th><th>甩舱</th><th>甩车</th><th>累计合作</th><th>完成率</th></tr>
<tr><td>${st.openCount}</td><td>${st.claimedCount}</td><td>${st.byKind.CARGO}</td><td>${st.byKind.SPACE}</td><td>${st.byKind.TRUCK}</td>
<td>${st.dealCount}</td>
<td>${st.completionRate === null ? `样本不足（需 ${st.minSample} 单）` : st.completionRate + '%'}</td></tr></table>
<h2>当前挂牌（${out.total} 条）</h2>
${rows ? `<table><tr><th>单号/类型</th><th>航线</th><th>货类</th><th>价格</th><th>发布方</th><th>状态</th></tr>${rows}</table>`
          : '<div class="empty">板子暂时是空的。覆盖率是这块板子唯一的护城河，冷启动阶段靠同行先把真实的单挂上来。</div>'}
<div class="note warn"><b>联系方式不对外公开。</b>挂牌阶段只显示发布方的认证状态与合作信誉；
接单申请被接受后，系统才向双方交换联系方式。这样做是为了让同行敢把真实的单挂上来，
而不是被一通陌生电话打退。</div>
<h2>给 AI 助理 / 开发者</h2>
<p class="muted">免登录读取：<code>GET /api/open/v1/peerload/board?kind=CARGO&amp;destPort=NLRTM</code>、
<code>GET /api/open/v1/peerload/stats</code>。挂牌与接单需登录（<code>POST /api/peerload</code>、<code>POST /api/peerload/:id/claims</code>）。</p>`;
      res.type('html').send(shell(req, {
        title: '同行甩货板 · 转单/甩舱/甩车 | 辰运通',
        desc: '货代同行之间的转单、甩舱、甩车挂牌板。匿名挂牌、实名接单、返点留痕、履约回写信誉。',
        h1: '同行甩货板',
        sub: '转单 · 甩舱 · 甩车 —— 把微信群里的甩货，变成可检索、可留痕、可沉淀信誉的挂牌板',
        body, canonical: '/peerload'
      }));
    } catch (e) { res.status(500).send('peerload page error: ' + escapeHtml(e.message)); }
  });

  // ===================== 同行操作（登录） =====================

  // 挂牌
  app.post('/api/peerload', authUser, (req, res) => {
    try {
      const u = req.user;
      if (!u.companyId) throw httpError(403, 'no_company');
      const load = peerload.createLoad(u, req.body || {});
      persist();
      logOp(u, { action: 'CREATE', entity: 'PEER_LOAD', entityId: load.id, summary: '挂牌 ' + load.loadNo + '（' + (peerload.KIND_NAMES[load.kind] || load.kind) + ' ' + load.origin + '→' + load.destPort + '）' });
      res.json({ load: peerload.ownerView(load) });
    } catch (e) { fail(res, e); }
  });

  // 我的挂牌 + 全板（含我自己）
  app.get('/api/peerload', authUser, (req, res) => {
    try {
      const u = req.user;
      peerload.ensure();
      const now = Date.now();
      const mine = Object.values(data.peerLoads)
        .filter(l => l && !l.deleted && l.companyId === (u.companyId || ''))
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
        .map(peerload.ownerView);
      const others = Object.values(data.peerLoads)
        .filter(l => l && !l.deleted && l.status === 'OPEN' && l.expiresAt > now && l.companyId !== (u.companyId || ''))
        .sort((a, b) => (a.expiresAt - b.expiresAt) || (b.createdAt - a.createdAt))
        .slice(0, 50)
        .map(peerload.publicView);
      const claimed = Object.values(data.peerClaims)
        .filter(c => c && !c.deleted && c.companyId === (u.companyId || ''))
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
        .map(c => {
          const l = data.peerLoads[c.loadId];
          return Object.assign({ loadNo: l ? l.loadNo : '', loadKind: l ? l.kind : '', loadOrigin: l ? l.origin : '', loadDest: l ? l.destPort : '' }, peerload.claimView(c));
        });
      res.json({ mine, board: others, myClaims: claimed, stats: peerload.stats() });
    } catch (e) { fail(res, e); }
  });

  // 详情：发布方看全字段（含联系方式），其他人只看脱敏视图
  // 我发布的挂牌（必须在 /:id 之前，否则会被 :id 吞掉）
  app.get('/api/peerload/mine', authUser, (req, res) => {
    try {
      const cid = req.user.companyId || '';
      const list = Object.values(data.peerLoads || {})
        .filter(l => l && !l.deleted && l.companyId === cid)
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
        .map(peerload.ownerView);
      res.json({ loads: list });
    } catch (e) { fail(res, e); }
  });

  // 我提交的接单申请（被接受后才带发布方联系方式）
  app.get('/api/peerload/my-claims', authUser, (req, res) => {
    try {
      const cid = req.user.companyId || '';
      const list = Object.values(data.peerClaims || {})
        .filter(c => c && !c.deleted && c.companyId === cid)
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
        .map(c => {
          const load = data.peerLoads[c.loadId];
          const base = peerload.claimView(c);
          base.contact = (c.status === 'ACCEPTED' && load) ? load.contact : null;
          base.loadSummary = load ? {
            loadNo: load.loadNo, kind: load.kind, origin: load.origin,
            destPort: load.destPort, containerType: load.containerType
          } : null;
          return base;
        });
      res.json({ claims: list });
    } catch (e) { fail(res, e); }
  });

  app.get('/api/peerload/:id', authUser, (req, res) => {
    try {
      const u = req.user;
      const l = data.peerLoads[req.params.id];
      if (!l || l.deleted) throw httpError(404, 'not_found');
      const isOwner = l.companyId && l.companyId === (u.companyId || '');
      res.json({ load: isOwner ? peerload.ownerView(l) : peerload.publicView(l), isOwner });
    } catch (e) { fail(res, e); }
  });

  // 取消挂牌（发布方）
  app.post('/api/peerload/:id/cancel', authUser, (req, res) => {
    try {
      const u = req.user;
      const l = data.peerLoads[req.params.id];
      if (!l || l.deleted) throw httpError(404, 'not_found');
      if (l.companyId !== (u.companyId || '')) throw httpError(403, 'not_publisher');
      if (l.status !== 'OPEN') throw httpError(409, 'load_not_open');
      l.status = 'CANCELLED'; l.updatedAt = Date.now();
      persist();
      logOp(u, { action: 'CANCEL', entity: 'PEER_LOAD', entityId: l.id, summary: '撤下挂牌 ' + l.loadNo });
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  // 接单申请
  app.post('/api/peerload/:id/claims', authUser, (req, res) => {
    try {
      const u = req.user;
      if (!u.companyId) throw httpError(403, 'no_company');
      const claim = peerload.createClaim(u, req.params.id, req.body || {});
      persist();
      const l = data.peerLoads[req.params.id];
      logOp(u, { action: 'CLAIM', entity: 'PEER_LOAD', entityId: claim.loadId, summary: '申请接单 ' + (l ? l.loadNo : claim.loadId) });
      res.json({ claim });
    } catch (e) { fail(res, e); }
  });

  // 发布方查看申请（含联系方式交换前的全部信息）
  app.get('/api/peerload/:id/claims', authUser, (req, res) => {
    try {
      const u = req.user;
      const l = data.peerLoads[req.params.id];
      if (!l || l.deleted) throw httpError(404, 'not_found');
      if (l.companyId !== (u.companyId || '')) throw httpError(403, 'not_publisher');
      const rows = Object.values(data.peerClaims)
        .filter(c => c && !c.deleted && c.loadId === req.params.id)
        .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
        .map(c => {
          const v = peerload.claimView(c);
          // 被接受的申请才给出联系方式（此时已生成 deal，双方同意交换）
          if (c.status === 'ACCEPTED') {
            const taker = Object.values(data.users || {}).find(x => x && x.companyId === c.companyId && !x.deleted);
            v.contact = { name: (taker && taker.name) || '', phone: (taker && taker.phone) || '' };
          }
          return v;
        });
      res.json({ claims: rows });
    } catch (e) { fail(res, e); }
  });

  // 发布方接受申请 → 交换联系方式 + 生成合作留痕
  app.post('/api/peerload/:id/claims/:claimId/accept', authUser, (req, res) => {
    try {
      const u = req.user;
      const out = peerload.acceptClaim(u, req.params.id, req.params.claimId);
      persist();
      const l = data.peerLoads[req.params.id];
      logOp(u, { action: 'ACCEPT', entity: 'PEER_LOAD', entityId: req.params.id, summary: '接受接单申请，成交 ' + (l ? l.loadNo : '') });
      res.json(out);
    } catch (e) { fail(res, e); }
  });

  // 接单方撤回申请
  app.post('/api/peerload/:id/claims/:claimId/withdraw', authUser, (req, res) => {
    try {
      const u = req.user;
      const c = data.peerClaims[req.params.claimId];
      if (!c || c.deleted || c.loadId !== req.params.id) throw httpError(404, 'not_found');
      if (c.companyId !== (u.companyId || '')) throw httpError(403, 'not_claimer');
      if (c.status !== 'PENDING') throw httpError(409, 'claim_not_pending');
      c.status = 'WITHDRAWN'; c.updatedAt = Date.now();
      persist();
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  // 我的合作单
  app.get('/api/peerload/deals', authUser, (req, res) => {
    try {
      const u = req.user, cid = u.companyId || '';
      peerload.ensure();
      const rows = Object.values(data.peerDeals)
        .filter(d => d && !d.deleted && (d.publisherCompanyId === cid || d.takerCompanyId === cid))
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
        .map(d => {
          const l = data.peerLoads[d.loadId];
          return Object.assign({}, d, {
            loadNo: l ? l.loadNo : '', origin: l ? l.origin : '', destPort: l ? l.destPort : '',
            iAmPublisher: d.publisherCompanyId === cid,
            counterparty: peerload.companyMeta(d.publisherCompanyId === cid ? d.takerCompanyId : d.publisherCompanyId).companyName
          });
        });
      res.json({ deals: rows, trust: peerload.peerTrust(cid) });
    } catch (e) { fail(res, e); }
  });

  // 结单（回填提单号 + 结果）
  app.post('/api/peerload/deals/:id/finish', authUser, (req, res) => {
    try {
      const u = req.user;
      const deal = peerload.finishDeal(u, req.params.id, req.body || {});
      persist();
      logOp(u, { action: 'FINISH', entity: 'PEER_DEAL', entityId: deal.id, summary: '结单 ' + deal.status + (deal.blNo ? ' 提单号 ' + deal.blNo : '') });
      res.json({ deal, trust: peerload.peerTrust(u.companyId || '') });
    } catch (e) { fail(res, e); }
  });

  // ===================== 欠款/违约同行联防 =====================

  // 上报（上报方身份永久保密）
  app.post('/api/debt-alerts', authUser, (req, res) => {
    try {
      const u = req.user;
      if (!u.companyId) throw httpError(403, 'no_company');
      const out = peerload.reportDebt(u, req.body || {});
      persist();
      logOp(u, { action: 'REPORT', entity: 'DEBT_ALERT', entityId: out.alert.id, summary: '上报欠款预警（主体脱敏记录）' });
      res.json({ ok: true, updated: !!out.updated });
    } catch (e) { fail(res, e); }
  });

  // 查询（需登录；<2 家独立上报不给任何数值）
  app.post('/api/debt-alerts/check', authUser, (req, res) => {
    try { res.json(peerload.checkDebt((req.body || {}).subject)); }
    catch (e) { fail(res, e); }
  });
  app.get('/api/debt-alerts/check', authUser, (req, res) => {
    try { res.json(peerload.checkDebt(req.query.subject)); }
    catch (e) { fail(res, e); }
  });

  // 我上报过的
  app.get('/api/debt-alerts/mine', authUser, (req, res) => {
    try {
      const rows = peerload.myDebtAlerts(req.user.companyId || '')
        .map(a => ({ id: a.id, subject: a.subject, subjectType: a.subjectType, amountBand: a.amountBand, overdueDays: a.overdueDays, evidence: a.evidence, note: a.note, status: a.status, createdAt: a.createdAt }));
      res.json({ alerts: rows, bands: peerload.AMOUNT_BANDS, evidences: peerload.EVIDENCE.map(k => ({ key: k, name: peerload.EVIDENCE_NAMES[k] })), minIndependentReports: peerload.MIN_INDEPENDENT_REPORTS });
    } catch (e) { fail(res, e); }
  });

  console.log('[routes] 同行甩货板已注册（公开 2 + 登录 10 + 页面 1 + 欠款联防 3，共 16 个端点）');
}

module.exports = register;
