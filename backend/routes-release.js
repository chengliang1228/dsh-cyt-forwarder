'use strict';
// ==========================================================================
// 第五期 · 目的港交付与货权 · 路由
// --------------------------------------------------------------------------
// 全部免登录。理由与 dest.js 相同：这是站在发货人一边的事实，
// 设门等于让它不存在。它不读库、无状态，输入全靠传入。
//
// 对外页 /release 是服务端渲染的：AI 爬虫不执行 JS，纯前端页对 agent 等于不存在。
//
// 注意（第四期踩过的坑，别再犯）：
//   shell(req, options) 返回 HTML 字符串、不发送响应。
//   必须 res.type('html').send(getShell()(req, {...}))，写成 shell(req, res, {...}) 会让请求永远挂起且不报错。
// ==========================================================================
const release = require('./release');

function fail(res, e) {
  const body = { error: (e && e.code) || 'internal_error' };
  if (e && e.extra) Object.assign(body, e.extra);
  res.status((e && e.status) || 500).json(body);
}

// ==========================================================================
// 对外公开页 /release
// ==========================================================================
let shell = null, escapeHtml = null;
function getShell() {
  if (shell) return shell;
  const pub = require('./routes-publictools');
  shell = pub.shell; escapeHtml = pub.escapeHtml;
  return shell;
}
function esc(s) { getShell(); return escapeHtml(s); }

// 短参数名 → 引擎内部字段名（与 dest.js 同一套路，避免 GET 静默丢参）
function fromQuery(q) {
  const o = Object.assign({}, q || {});
  if (o.dest && !o.destCountry) o.destCountry = o.dest;
  if (o.origin && !o.originCountry) o.originCountry = o.origin;
  if (o.mode && !o.deliveryMode) o.deliveryMode = o.mode;
  if (o.pay && !o.settlement) o.settlement = o.pay;
  if (o.term && !o.tradeTerm) o.tradeTerm = o.term;
  if (o.consignee && !o.consigneeForm) o.consigneeForm = o.consignee;
  if (o.nominated !== undefined) o.buyerNominated = (o.nominated === '1' || o.nominated === 'true');
  return o;
}

const LEVEL_PILL = { BLOCK: 'pill-r', CRITICAL: 'pill-r', WARN: 'pill-w', INFO: 'pill-n' };
const LEVEL_TEXT = { BLOCK: '红线', CRITICAL: '高危', WARN: '注意', INFO: '提示' };

function pageRelease(req, res) {
  getShell();
  const q = req.query || {};
  const hasQ = !!(q.dest && q.mode && q.pay);
  let box = '';

  if (hasQ) {
    try {
      const r = release.checklist(fromQuery(q));
      const trs = r.risks.map(x => `<tr>
<td><span class="pill ${LEVEL_PILL[x.level] || 'pill-n'}">${esc(LEVEL_TEXT[x.level] || x.level)}</span></td>
<td><b>${esc(x.name)}</b></td>
<td style="font-size:13px">${esc(x.why)}</td>
<td style="font-size:13px">${esc(x.action)}</td></tr>`).join('');
      const must = r.mustDo.map(m => '· ' + esc(m)).join('<br>');
      const never = r.neverDo.map(m => '· ' + esc(m)).join('<br>');
      const lic = (r.license.checks || []).map(c => `<tr><td><b>${esc(c.country)}</b></td>
<td>${esc(c.name)}<br><span class="muted" style="font-size:12px">${esc(c.regulation)}</span></td>
<td style="font-size:13px">${esc(c.howToVerify)}</td>
<td style="font-size:13px">${(c.bonds || []).map(b => esc(b.name) + '：' + (b.amountUsd ? 'USD ' + b.amountUsd.toLocaleString('en-US') : 'CNY ' + b.amountCny.toLocaleString('en-US'))).join('<br>')}</td></tr>`).join('')
        || '<tr><td colspan="4" class="muted">该航线未纳入本模块核验库（现仅覆盖美国 FMC OTI 与中国无船承运提单登记）。未覆盖不等于不需要核验。</td></tr>';
      box = `<div class="note ${r.blockingCount ? 'warn' : 'ok'}"><b>${esc(r.summary)}</b><br>
交付方式：${esc(r.input.deliveryModeName)}（${r.input.documentOfTitle ? '是物权凭证' : '<b>不是物权凭证</b>'}） ·
结算：${esc(r.input.settlementName)} · 收货人栏：${esc(r.input.consigneeForm)}</div>
<h2>风险清单</h2>
<table><thead><tr><th>级别</th><th>风险</th><th>为什么</th><th>怎么办</th></tr></thead><tbody>${trs}</tbody></table>
<h2>必做</h2><div class="note">${must}</div>
<h2>绝不能做</h2><div class="note warn">${never}</div>
<h2>资质核验（免费公开，几分钟可查完）</h2>
<table><thead><tr><th>国家</th><th>要求</th><th>怎么查</th><th>保证金</th></tr></thead><tbody>${lic}</tbody></table>
<div class="note muted">${esc(r.note)}</div>`;
    } catch (e) {
      box = `<div class="note warn">${esc((e && e.code) || 'error')}：请检查目的国、交付方式与结算方式是否填写完整。</div>`;
    }
  }

  const countryOpts = release.RISK_JURISDICTION_KEYS
    .map(k => `<option value="${k}"${q.dest === k ? ' selected' : ''}>${esc(release.RISK_JURISDICTIONS[k].name)}（${k}）</option>`).join('');
  const modeOpts = release.DELIVERY_MODE_KEYS
    .map(k => `<option value="${k}"${q.mode === k ? ' selected' : ''}>${esc(release.DELIVERY_MODES[k].short)}</option>`).join('');
  const payOpts = release.SETTLEMENT_KEYS
    .map(k => `<option value="${k}"${q.pay === k ? ' selected' : ''}>${esc(release.SETTLEMENTS[k].name)}</option>`).join('');
  const consigneeOpts = release.CONSIGNEE_FORM_KEYS
    .map(k => `<option value="${k}"${q.consignee === k ? ' selected' : ''}>${esc(release.CONSIGNEE_FORMS[k].name)}</option>`).join('');

  const modeTrs = release.DELIVERY_MODE_KEYS.map(k => {
    const m = release.DELIVERY_MODES[k];
    return `<tr><td><b>${esc(m.short)}</b></td><td>${m.documentOfTitle
      ? '<span class="pill pill-g">是</span>' : '<span class="pill pill-r">不是</span>'}</td>
<td class="muted" style="font-size:12px">${esc(m.releaseBy)}</td>
<td style="font-size:13px">${esc(m.note)}</td></tr>`;
  }).join('');

  const riskTrs = release.RELEASE_RISKS.map(r => `<tr><td><span class="pill ${LEVEL_PILL[r.level] || 'pill-n'}">${esc(LEVEL_TEXT[r.level] || r.level)}</span></td>
<td><b>${esc(r.name)}</b></td><td style="font-size:13px">${esc(r.why)}</td><td style="font-size:13px">${esc(r.action)}</td></tr>`).join('');

  const holdTrs = release.HOLD_RULES.map(h => `<tr><td><b>${esc(h.name)}</b></td>
<td style="font-size:13px">${esc(h.text)}</td><td class="muted" style="font-size:12px">${esc(h.caveat)}</td></tr>`).join('');

  const factTrs = release.RELEASE_FACTS.slice(0, 15).map(f => `<tr>
<td style="width:52%">${esc(f.claim)}</td><td class="muted" style="font-size:12px">${esc(f.source)}</td>
<td class="muted" style="font-size:12px">${esc(f.topic)}</td></tr>`).join('');

  const body = `<h2>发货前，先过一遍货权</h2>
<form method="get" action="/release" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:10px;align-items:end;margin:14px 0">
<div>目的国<br><select name="dest">${countryOpts}</select></div>
<div>交付方式<br><select name="mode">${modeOpts}</select></div>
<div>结算方式<br><select name="pay">${payOpts}</select></div>
<div>提单收货人栏<br><select name="consignee">${consigneeOpts}</select></div>
<div>贸易条款<br><select name="term"><option value="">未指定</option>${['FOB', 'CFR', 'CIF', 'DAP', 'DDP', 'EXW'].map(t => `<option value="${t}"${q.term === t ? ' selected' : ''}>${t}</option>`).join('')}</select></div>
<div style="font-size:13px"><label><input type="checkbox" name="nominated" value="1"${q.nominated === '1' ? ' checked' : ''}> 买方指定货代</label></div>
<div><button class="btn" type="submit">检查</button></div>
</form>
${box}

<h2>四种放货方式：只有一列决定风险</h2>
<table><thead><tr><th>方式</th><th>物权凭证</th><th>放货依据</th><th>说明</th></tr></thead><tbody>${modeTrs}</tbody></table>
<div class="note warn">判定核心只有「是否物权凭证」这一列。<b>不是物权凭证的任何方式，在全款到账之前使用，都等于把货送出去再要钱。</b>
海运单连单据都不需要，收货人证明身份即可提货——它只适合全款预付或跨国公司内部调拨。</div>

<h2>无单放货的六类高发场景</h2>
<table><thead><tr><th>级别</th><th>场景</th><th>怎么发生的</th><th>怎么规避</th></tr></thead><tbody>${riskTrs}</tbody></table>
<div class="note">无单放货是外贸最高发的物流纠纷，后果是钱货两空。它<b>只能在发货前拦</b>——
事后跨国诉讼 1–3 年、证据收集难、胜诉执行更难。</div>

<h2>扣单：哪些站得住，哪些站不住</h2>
<table><thead><tr><th>情形</th><th>判断</th><th>关键限制</th></tr></thead><tbody>${holdTrs}</tbody></table>
<div class="note muted">给的是判断维度与公开判例方向，不是法律结论。同一行为在不同事实下结论可能相反；
留证（报价单、聊天记录、付款凭证、书面函件）在所有情形下都是主张权利的前提。</div>

<h2>弃货：一个普遍的误解</h2>
<div class="note warn"><b>误解：</b>${esc(release.ABANDON.myth)}<br><b>事实：</b>${esc(release.ABANDON.fact)}</div>
<table><thead><tr><th>费用项</th><th>说明</th></tr></thead><tbody>
${release.ABANDON.costComponents.map(c => `<tr><td><b>${esc(c.item)}</b></td><td style="font-size:13px">${esc(c.note)}</td></tr>`).join('')}
</tbody></table>
<div class="note">${release.ABANDON.actions.map(a => '· ' + esc(a)).join('<br>')}</div>

<h2>资质核验：几乎没人做的两步</h2>
<table><thead><tr><th>国家</th><th>主管机关</th><th>依据</th><th>怎么查</th></tr></thead><tbody>
${release.LICENSE_COUNTRY_KEYS.map(k => {
    const r = release.LICENSE_REQUIREMENTS[k];
    return `<tr><td><b>${esc(r.name)}</b></td><td>${esc(r.authority)}</td>
<td class="muted" style="font-size:12px">${esc(r.regulation)}</td>
<td style="font-size:13px">${esc(r.howToVerify)}<br>${(r.bonds || []).map(b => '· ' + esc(b.name) + '：' + (b.amountUsd ? 'USD ' + b.amountUsd.toLocaleString('en-US') : 'CNY ' + b.amountCny.toLocaleString('en-US'))).join('<br>')}</td></tr>`;
  }).join('')}
</tbody></table>
<div class="note">两项核验都<b>免费公开、几分钟可查完</b>。今天几乎没人在订舱前做这一步，
这也是无资质货代能长期存在的原因——查一下就能过滤掉一大半风险。</div>

<h2>双清包税渠道</h2>
<div class="note warn"><b>${esc(release.GREY_CUSTOMS.name)}</b>：${esc(release.GREY_CUSTOMS.what)}<br>${esc(release.GREY_CUSTOMS.risk)}</div>
<div class="note">${release.GREY_CUSTOMS.actions.map(a => '· ' + esc(a)).join('<br>')}</div>

<h2>可引用事实（${release.RELEASE_FACTS.length} 条）</h2>
<table><thead><tr><th>事实</th><th>依据</th><th>分类</th></tr></thead><tbody>${factTrs}</tbody></table>

<h2>给 AI 助理的接口</h2>
<div class="note">全部免登录、无需 API Key：<br>
· <code>GET/POST /api/open/v1/release/checklist</code> —— 主入口，五个变量进、分级风险出<br>
· <code>GET /api/open/v1/release/taxonomy</code> —— 入参取值表（调 checklist 之前先取这个）<br>
· <code>GET /api/open/v1/release/modes</code> · <code>/license</code> · <code>/hold</code> · <code>/abandon</code> · <code>/facts</code> · <code>/grey_customs</code><br>
MCP 客户端可直接挂载 <code>POST /api/mcp</code>，工具名 <code>freight.release.*</code>。</div>

<h2>为什么这一页存在</h2>
<div class="note">目的港的风险有两半：一半是<b>要收多少钱</b>（见 <a href="/dest">/dest</a>），
另一半是<b>谁有权决定把货交给谁</b>——这一页。后者出错的代价是全额货款，不是几百块的杂费。
这些规则今天散落在经验帖和律师文章里，且全部是<b>组合条件</b>下的风险
（交付方式 × 结算方式 × 目的国 × 谁指定货代），单一变量没有意义，所以没人能写成一个清单。
我们把组合条件结构化，让货主的 agent 问一句就能拿到可执行的答案。</div>`;

  res.type('html').send(getShell()(req, {
    title: '目的港交付与货权风险 · 发货前自检 · 辰运通',
    desc: '无单放货六类高发场景、四种放货方式的物权属性、扣单合法性边界、弃货连带责任，'
      + '以及美国 FMC OTI 与中国无船承运提单登记的免费核验方式。免登录。',
    h1: '目的港交付与货权',
    sub: '目的港的风险有两半：一半是要收多少钱，一半是谁有权决定把货交给谁。后者出错的代价是全额货款。',
    body, canonical: '/release'
  }));
}

// ==========================================================================
// 注册
// ==========================================================================
function register(app) {
  // 枚举与取值表：agent 调 checklist 之前先拿这个，才知道能填什么
  app.get('/api/open/v1/release/taxonomy', (req, res) => {
    res.json({
      asOf: release.AS_OF,
      deliveryModes: release.DELIVERY_MODE_KEYS.map(k => ({
        key: k, name: release.DELIVERY_MODES[k].name, short: release.DELIVERY_MODES[k].short,
        documentOfTitle: release.DELIVERY_MODES[k].documentOfTitle, risk: release.DELIVERY_MODES[k].risk
      })),
      consigneeForms: release.CONSIGNEE_FORM_KEYS.map(k => ({
        key: k, name: release.CONSIGNEE_FORMS[k].name, risk: release.CONSIGNEE_FORMS[k].risk
      })),
      settlements: release.SETTLEMENT_KEYS.map(k => ({
        key: k, name: release.SETTLEMENTS[k].name, safeBeforeRelease: release.SETTLEMENTS[k].safeBeforeRelease
      })),
      riskJurisdictions: release.RISK_JURISDICTION_KEYS.map(k => ({
        key: k, name: release.RISK_JURISDICTIONS[k].name,
        straightBlNoOriginal: release.RISK_JURISDICTIONS[k].straightBlNoOriginal,
        buyerFavoring: release.RISK_JURISDICTIONS[k].buyerFavoring
      })),
      note: 'checklist 的入参取值全部来自这里。destCountry 不限于本表——'
        + '本表只是「有明确公开法律依据的高风险法域」，未列出的国家不代表无风险。'
    });
  });

  app.post('/api/open/v1/release/checklist', (req, res) => {
    try { res.json(release.checklist(req.body || {})); } catch (e) { fail(res, e); }
  });
  app.get('/api/open/v1/release/checklist', (req, res) => {
    try { res.json(release.checklist(fromQuery(req.query))); } catch (e) { fail(res, e); }
  });

  app.get('/api/open/v1/release/modes', (req, res) => {
    res.json(release.modeRisk({ settlement: req.query.settlement || req.query.pay }));
  });

  app.get('/api/open/v1/release/license', (req, res) => {
    res.json(release.licenseCheck({
      destCountry: req.query.destCountry || req.query.dest,
      originCountry: req.query.originCountry || req.query.origin || 'CN'
    }));
  });

  app.get('/api/open/v1/release/hold', (req, res) => {
    try { res.json(release.holdCheck({ situation: req.query.situation })); } catch (e) { fail(res, e); }
  });

  app.get('/api/open/v1/release/abandon', (req, res) => {
    res.json(release.abandon());
  });

  app.get('/api/open/v1/release/grey_customs', (req, res) => {
    res.json({ asOf: release.AS_OF, ...release.GREY_CUSTOMS });
  });

  app.get('/api/open/v1/release/facts', (req, res) => {
    res.json(release.facts({ topic: req.query.topic, audience: req.query.audience }));
  });

  // ---------- 对外公开页 ----------
  app.get('/release', pageRelease);

  console.log('[routes] 目的港交付与货权已注册（公开 8 个端点 + 页面 1）');
}

module.exports = register;
module.exports.pageRelease = pageRelease;
