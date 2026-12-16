'use strict';
// ==========================================================================
// 第五期 · 海外代理网络 · 路由
// --------------------------------------------------------------------------
// 读/写分离：
//   · 名录、档案、费率对照、合作记录汇总 —— 全部**免登录**。
//     这套东西的价值在于能被任何人独立核一遍，设门等于没做。
//   · 登记档案、记合作留痕 —— 登录态。这是会产生后果的动作。
//
// 对外页 /agents 服务端渲染：AI 爬虫不执行 JS。
//
// 注意（第四期踩过的坑）：shell(req, options) 返回字符串、不发送响应，
// 必须 res.type('html').send(getShell()(req, {...}))。
// ==========================================================================
const { data, persist } = require('./store');
const auth = require('./auth');
const { authUser } = auth;
const notify = require('./notify');
const agentnet = require('./agentnet');
const dest = require('./dest');

function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.extra) Object.assign(body, e.extra);
  res.status((e && e.status) || 500).json(body);
}

// ==========================================================================
// 对外公开页 /agents
// ==========================================================================
let shell = null, escapeHtml = null;
function getShell() {
  if (shell) return shell;
  const pub = require('./routes-publictools');
  shell = pub.shell; escapeHtml = pub.escapeHtml;
  return shell;
}
function esc(s) { getShell(); return escapeHtml(s); }

const LEVEL_PILL = { BLOCK: 'pill-r', REVIEW: 'pill-w', OK: 'pill-g', INFO: 'pill-n' };
const LEVEL_TEXT = { BLOCK: '显著偏高', REVIEW: '偏高待说明', OK: '在区间内', INFO: '无可比基准' };

function pageAgents(req, res) {
  getShell();
  const q = req.query || {};
  const list = agentnet.list({ country: q.country, port: q.port, service: q.service });

  const rows = list.agents.length
    ? list.agents.map(a => {
      const svc = a.services.map(s => s.name).join('、') || '—';
      const lic = a.licenses.map(l => l.name).join('、') || '未登记';
      return `<tr>
<td><b>${esc(a.name)}</b><br><span class="muted" style="font-size:12px">${esc((a.ports || []).join(' / '))}</span></td>
<td>${esc(a.country)}</td>
<td style="font-size:13px">${esc(svc)}</td>
<td style="font-size:13px">${esc(lic)}</td>
<td class="num">${a.hasRateQuote ? '<span class="pill pill-g">已自报</span>' : '<span class="pill pill-n">未报</span>'}</td>
<td class="num">${a.dealCount}</td>
<td><a class="btn btn-sm btn-ghost" href="/agents/${encodeURIComponent(a.id)}">详情</a></td></tr>`;
    }).join('')
    : '<tr><td colspan="7" class="muted">还没有任何代理被登记。这里刻意留空——编一份好看的名录，比空着更糟。</td></tr>';

  // 单个代理详情
  let detail = '';
  if (q.id) {
    try {
      const p = agentnet.get(q.id);
      const sc = agentnet.score(q.id);
      let rev = null;
      try { rev = agentnet.rateReview(q.id, { destPort: p.ports[0] }); } catch (e) { /* 港口未纳入基准 */ }
      const revRows = rev && rev.findings.length
        ? rev.findings.map(f => `<tr><td><b>${esc(f.name || f.key)}</b></td>
<td class="num">${f.quotedLow}–${f.quotedHigh}</td>
<td class="num muted">${f.marketLow != null ? f.marketLow + '–' + f.marketHigh : '—'}</td>
<td><span class="pill ${LEVEL_PILL[f.level] || 'pill-n'}">${esc(LEVEL_TEXT[f.level] || f.level)}</span></td>
<td style="font-size:13px">${esc(f.text)}</td></tr>`).join('')
        : '<tr><td colspan="5" class="muted">该代理尚未自报费率，或该港未纳入市场区间基准。</td></tr>';
      detail = `<h2>${esc(p.name)}（${esc(p.country)}）</h2>
<div class="kv">
  <div><b>${sc.sampleSize}</b><span>合作记录</span></div>
  <div><b>${sc.independentPartners}</b><span>独立来源</span></div>
  <div><b>${sc.releaseDaysMedian == null ? '<span class="pill pill-n">样本不足</span>' : sc.releaseDaysMedian + ' 天'}</b><span>放货中位数</span></div>
  <div><b>${sc.docsFirstPassRate == null ? '<span class="pill pill-n">样本不足</span>' : sc.docsFirstPassRate + '%'}</b><span>单证一次通过率</span></div>
  <div><b>${sc.feeMatchedRate == null ? '<span class="pill pill-n">样本不足</span>' : sc.feeMatchedRate + '%'}</b><span>费用与申报一致率</span></div>
</div>
<div class="note ${sc.status === 'insufficient_data' ? 'warn' : 'ok'}">${esc(sc.summary)}</div>
<h2>自报费率 × 市场区间对照</h2>
<table><thead><tr><th>费用项</th><th class="num">自报</th><th class="num">市场区间</th><th>判定</th><th>说明</th></tr></thead><tbody>${revRows}</tbody></table>
${rev ? '<div class="note muted">' + esc(rev.note) + '</div>' : ''}
<div class="note muted">${esc(sc.note)}</div>`;
    } catch (e) {
      detail = `<div class="note warn">查不到该代理（${esc((e && e.code) || 'error')}）。</div>`;
    }
  }

  const countryOpts = dest.REGION_KEYS.map(k => `<option value="${esc(dest.REGIONS[k].country)}"${q.country === dest.REGIONS[k].country ? ' selected' : ''}>${esc(dest.REGIONS[k].name)}（${esc(dest.REGIONS[k].country)}）</option>`).join('');
  const svcOpts = agentnet.AGENT_SERVICE_KEYS.map(k => `<option value="${k}"${q.service === k ? ' selected' : ''}>${esc(agentnet.AGENT_SERVICES[k])}</option>`).join('');
  const portOpts = dest.PORT_KEYS.map(k => `<option value="${k}"${q.port === k ? ' selected' : ''}>${esc(dest.PORTS[k].name)}（${k}）</option>`).join('');

  const body = `<h2>海外代理名录</h2>
<form method="get" action="/agents" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:10px;align-items:end;margin:14px 0">
<div>国家/区域<br><select name="country"><option value="">全部</option>${countryOpts}</select></div>
<div>覆盖港<br><select name="port"><option value="">全部</option>${portOpts}</select></div>
<div>服务<br><select name="service"><option value="">全部</option>${svcOpts}</select></div>
<div><button class="btn" type="submit">筛选</button></div>
</form>
<table><thead><tr><th>代理</th><th>国家</th><th>服务</th><th>登记资质</th><th class="num">费率自报</th><th class="num">合作记录</th><th></th></tr></thead><tbody>${rows}</tbody></table>
${detail}

<h2>这一页刻意不是黄页</h2>
<div class="note">把「有哪些海外代理」搬上网是黄页，通用 agent 几小时就能复制一遍。
这一页值钱的地方在三件小事：<br>
<b>① 费率自报必须与市场区间对照</b>——允许自己报，但偏离要公开写出来（只核「高于区间」，
报价便宜不是问题，贵才是）。这让 <a href="/dest">/dest</a> 的区间基准产生复利。<br>
<b>② 价值来自合作留痕，不是档案</b>——档案谁都能写，合作过才算数。留痕字段全是<b>只有合作过才知道的东西</b>：
放货用了几天、单证是否一次通过、实际费用是否与申报一致。<br>
<b>③ 不给评分、不排名</b>——留痕由登记方自行录入、未经代理方确认，
真正的可信度来自<b>独立来源数</b>：10 单来自同一家，不如 3 单来自 3 家。</div>

<h2>三条硬约束</h2>
<div class="note warn">· 合作留痕必须带提单号，同一（代理 + 提单号）只能记一次；<br>
· 留痕字段只允许事实（天数 / 是否），不允许自由评分——评分会被刷，事实不会；<br>
· 合作记录不足 ${agentnet.MIN_SAMPLE} 条不给汇总率。两条记录全是好评不代表质量，只代表运气。</div>

<h2>为什么不公开联系方式</h2>
<div class="note">可验证不等于可绕过。公开联系方式会让货主直接跳过货代找代理，
结果是链上再没人登记真实合作记录——这套工具自己会死。联系方式只对登记方自己可见。</div>

<h2>给 AI 助理的接口</h2>
<div class="note">全部免登录、无需 API Key：<br>
· <code>GET /api/open/v1/agents</code> —— 名录（可按 country / port / service 筛选）<br>
· <code>GET /api/open/v1/agents/:id</code> · <code>/score</code> · <code>/rate_review</code><br>
· <code>GET /api/open/v1/agentnet/facts</code> —— 口径说明<br>
登记与留痕需登录：<code>POST /api/agentnet/agents</code>、<code>POST /api/agentnet/deals</code>。<br>
MCP 工具名 <code>freight.agentnet.*</code>。</div>`;

  res.type('html').send(getShell()(req, {
    title: '海外代理网络 · 合作留痕与费率对照 · 辰运通',
    desc: '海外代理名录：自报目的港费率与市场区间对照、合作留痕汇总（放货时效/单证一次通过率/费用一致率），'
      + '样本不足不给汇总率，不给评分排名，联系方式不对匿名访客公开。',
    h1: '海外代理网络',
    sub: '把「有哪些代理」搬上网是黄页。值钱的是：谁跟他合作过、合作得怎么样，以及他自报的费率经不经得起对照。',
    body, canonical: '/agents' + (q.id ? '?id=' + encodeURIComponent(q.id) : '')
  }));
}

// ==========================================================================
// 注册
// ==========================================================================
function register(app) {
  // ---------- 免登录公开接口 ----------
  app.get('/api/open/v1/agents', (req, res) => {
    res.json(agentnet.list({
      country: req.query.country, port: req.query.port, service: req.query.service
    }));
  });

  app.get('/api/open/v1/agentnet/facts', (req, res) => {
    res.json(agentnet.facts());
  });

  // 静态段必须先于动态段，否则 /agents/facts 会被当成代理 id
  app.get('/api/open/v1/agents/:id/score', (req, res) => {
    try { res.json(agentnet.score(req.params.id)); } catch (e) { fail(res, e); }
  });

  app.get('/api/open/v1/agents/:id/rate_review', (req, res) => {
    try {
      res.json(agentnet.rateReview(req.params.id, {
        destPort: req.query.destPort || req.query.port,
        containerType: req.query.containerType || req.query.ctn || '40HQ'
      }));
    } catch (e) { fail(res, e); }
  });

  app.get('/api/open/v1/agents/:id', (req, res) => {
    try { res.json(agentnet.get(req.params.id)); } catch (e) { fail(res, e); }
  });

  // ---------- 登录态：登记与留痕 ----------
  app.post('/api/agentnet/agents', authUser, notify.requireModule('customers'), (req, res) => {
    try {
      const rec = agentnet.register(Object.assign({}, req.body || {}, { companyId: req.user.companyId }));
      persist();
      res.json({ id: rec.id, name: rec.name, country: rec.country });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/agentnet/deals', authUser, notify.requireModule('customers'), (req, res) => {
    try {
      const rec = agentnet.recordDeal(Object.assign({}, req.body || {}, { companyId: req.user.companyId }));
      persist();
      res.json({ id: rec.id, agentId: rec.agentId, blNo: rec.blNo });
    } catch (e) { fail(res, e); }
  });

  app.get('/api/agentnet/deals', authUser, notify.requireModule('customers'), (req, res) => {
    res.json(agentnet.deals({ agentId: req.query.agentId, limit: req.query.limit }, { companyId: req.user.companyId }));
  });

  // ---------- 对外公开页 ----------
  app.get('/agents', pageAgents);

  console.log('[routes] 海外代理网络已注册（公开 5 + 登录 3 + 页面 1，共 9 个端点）');
}

module.exports = register;
module.exports.pageAgents = pageAgents;
