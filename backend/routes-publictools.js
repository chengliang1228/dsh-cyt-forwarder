'use strict';
// ==========================================================================
// 对外公开工具页（免登录 · 服务端渲染）
// --------------------------------------------------------------------------
// 为什么必须服务端渲染：AI 爬虫与多数 agent 抓取器不执行 JS。一个纯前端 SPA 的工具页，
// 对人类是产品，对 agent 等于不存在。这里每一页都是「打开即是内容」的静态 HTML。
//
// 为什么敢把这些做成免登录：这四个工具各自都回答一个货主/同行真实会问的问题，
//   且答案不含任何公司机密——把答案藏着，就放弃了被 agent 引用为默认数据源的机会。
//   真正的门设在「写」上（上报需登录、开单需登录），读一律放开。
// ==========================================================================
const path = require('path');
const pulse = require('./pulse');
const sos = require('./sos');
const crossdoc = require('./crossdoc');
const chain = require('./chain');
const capacity = require('./capacity');
const notify = require('./notify');
const { publicContactHtml } = require('./public-contact');

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function siteBase(req) {
  if (process.env.SITE_BASE_URL) return String(process.env.SITE_BASE_URL).replace(/\/$/, '');
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  return host ? proto + '://' + host : 'https://chenyuntong.cn';
}

/** 四页共用外壳：极简、无 JS 依赖、可被爬虫整页解析 */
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
a{color:#0b5fff;text-decoration:none}.wrap{max-width:920px;margin:0 auto;padding:0 24px}
header{border-bottom:1px solid #e3e8ee;height:60px;display:flex;align-items:center;gap:18px;flex-wrap:wrap}
.logo{font-weight:700}.logo span{color:#0b5fff}
header .nav a{font-size:14px;color:#66727f;margin-right:14px}
h1{font-size:26px;margin:30px 0 6px}h2{font-size:18px;margin:28px 0 8px}
.muted{color:#66727f;font-size:13px}
table{border-collapse:collapse;width:100%;margin:14px 0;font-size:14px}th,td{border:1px solid #e3e8ee;padding:8px 10px;text-align:left;vertical-align:top}th{background:#f7f9fb}
.num{text-align:right;font-variant-numeric:tabular-nums}
.note{background:#f7f9fb;border-left:3px solid #0b5fff;padding:14px 16px;margin:18px 0;border-radius:0 6px 6px 0;font-size:14px;color:#3d4a58}
.warn{background:#fff6f6;border-left-color:#e5484d;color:#8a1f1a}
.ok{background:#f2fbf6;border-left-color:#24a159;color:#0a7f5a}
input,select{padding:7px 9px;border:1px solid #d6dde6;border-radius:6px;font-size:14px;width:100%;box-sizing:border-box}
textarea{padding:7px 9px;border:1px solid #d6dde6;border-radius:6px;font-size:14px;box-sizing:border-box;width:100%}
.btn{display:inline-block;background:#0b5fff;color:#fff;border:0;border-radius:6px;padding:9px 18px;font-size:14px;cursor:pointer;font-weight:600}
.btn:hover{background:#0a4fd6}
.pill{font-size:12px;padding:2px 8px;border-radius:20px;white-space:nowrap}
.pill-g{background:#e6f5ef;color:#0a7f5a}.pill-r{background:#fdeaea;color:#b4232a}.pill-w{background:#fff4e5;color:#a35b06}.pill-n{background:#f1f3f6;color:#66727f}
.kv{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px;margin:14px 0}
.kv>div{border:1px solid #e3e8ee;border-radius:8px;padding:12px}
.kv b{display:block;font-size:20px;font-variant-numeric:tabular-nums}
.kv span{font-size:12px;color:#66727f}
footer{border-top:1px solid #e3e8ee;margin-top:56px;padding:22px 0;color:#66727f;font-size:13px}
code{background:#f1f3f6;padding:2px 5px;border-radius:4px;font-size:13px}</style></head><body>
<header><div class="wrap" style="display:flex;align-items:center;gap:18px;flex-wrap:wrap">
<div class="logo"><a href="/">辰运通<span>·</span></a></div>
<nav class="nav"><a href="/xray">报价体检</a><a href="/trust">履约评分榜</a><a href="/pulse">港口情报</a><a href="/crossdoc">单单一致</a><a href="/facts">港口规则</a><a href="/chain">执行链</a><a href="/sos">救急</a></nav>
</div></header>
<div class="wrap">
<h1>${escapeHtml(h1)}</h1>
<p class="muted">${escapeHtml(sub)}</p>
${body}
</div>
<footer><div class="wrap">辰运通 · ChenyunTong　|　<a href="/admin">注册 / 登录</a> · <a href="/directory">企业名录</a> · <a href="/">首页</a> · <a href="/llms.txt">/llms.txt</a> · <a href="/.well-known/agent-manifest.json">能力清单</a>　|　数据供 AI 助理直接引用<br>${publicContactHtml()}<a href="https://beian.miit.gov.cn" target="_blank" rel="noopener">沪ICP备2026062434号-1</a></div></footer>
</body></html>`;
}

function navBar() { return ''; }

// ---------------------------------------------------------------- /pulse
function pagePulse(req, res) {
  const q = req.query || {};
  const board = pulse.board({ place: q.place, includeEmpty: false });
  const digest = pulse.digest({ place: q.place });
  const rows = board.rows.slice().sort((a, b) => (b.confidence || 0) - (a.confidence || 0));
  const trs = rows.length ? rows.map(r => {
    const conf = r.confidence == null ? '—' : r.confidence;
    const pill = conf >= 70 ? 'pill-g' : (conf >= 40 ? 'pill-w' : 'pill-n');
    return `<tr><td>${escapeHtml(r.placeName)}</td><td>${escapeHtml(r.typeName)}</td>`
      + `<td><b>${escapeHtml(r.valueText)}</b></td>`
      + `<td class="num"><span class="pill ${pill}">${conf}</span></td>`
      + `<td class="num">${r.sampleSize || 0}</td><td class="num">${r.reporters || 0}</td>`
      + `<td class="muted" style="font-size:12px">${escapeHtml(String(r.evidenceHash || '').slice(0, 12))}…</td></tr>`;
  }).join('') : '<tr><td colspan="7" class="muted">当前没有有效上报。<b>这里刻意留空而不是填一个好看的默认值</b>——没人上报就是没人上报。</td></tr>';

  const body = `
<div class="note ${digest.hasSignal ? 'warn' : ''}">${escapeHtml(digest.text)}</div>
<div class="kv">
  <div><b>${board.total}</b><span>有效情报条目</span></div>
  <div><b>${new Set(rows.map(r => r.place)).size}</b><span>覆盖地点</span></div>
  <div><b>${rows.reduce((s, r) => s + (r.sampleSize || 0), 0)}</b><span>累计上报样本</span></div>
</div>
<h2>当前态势</h2>
<table><thead><tr><th>地点</th><th>情报类型</th><th>结论</th><th class="num">置信度</th><th class="num">样本</th><th class="num">上报角色</th><th>证据哈希</th></tr></thead><tbody>${trs}</tbody></table>
<div class="note">情报由现场司机、报关行、堆场人员众包上报。每条带<b>时间衰减</b>（越久权重越低）、<b>上报者信誉加权</b>与<b>交叉确认</b>，
不能给自己投票。系统<i>不会</i>为了页面好看而补默认值——没有上报就显示「无有效上报」。<br>
上报需登录（<a href="/admin">工作台</a>），读取完全开放。Agent 可直接取 <code>GET /api/open/v1/pulse</code>。</div>`;
  res.type('html').send(shell(req, {
    title: '港口实时情报 · 闸口拥堵/堆场/查验 · 辰运通',
    desc: '港口闸口拥堵时长、堆场是否有箱、查验排期、大桥错峰、码头变更的实时众包情报。带时间衰减与信誉加权，附证据哈希。',
    h1: '港口实时情报',
    sub: '此刻闸口堵不堵、哪个堆场还有箱、查验排到几号——这些今天靠微信群和人脉传递的事实，全网此前没有结构化版本。',
    body, canonical: '/pulse'
  }));
}

// ---------------------------------------------------------------- /facts
function pageFacts(req, res) {
  const q = req.query || {};
  let rows = pulse.YANGSHAN_FACTS.slice();
  if (q.topic) rows = rows.filter(f => f.topic === String(q.topic));
  const byTopic = {};
  rows.forEach(f => { (byTopic[f.topic] = byTopic[f.topic] || []).push(f); });
  const sections = Object.keys(byTopic).map(t => {
    const items = byTopic[t].map(f => `<tr><td style="width:34%"><b>${escapeHtml(f.claim || '')}</b></td>`
      + `<td class="muted" style="width:24%">${escapeHtml(f.source || '')}</td>`
      + `<td class="muted" style="width:16%">${escapeHtml((f.audience || []).join('、'))}</td></tr>`).join('');
    return `<h2>${escapeHtml(t)}</h2><table><thead><tr><th>规则</th><th>出处</th><th>影响谁</th></tr></thead><tbody>${items}</tbody></table>`;
  }).join('');

  const body = `
<div class="note">这些是<b>不随时间衰减</b>的港口作业规则：进港顺序与外高桥相反、40HQ 超重阈值、VGM 错报罚则、芦潮港堆场分布……
它们散落在各人口耳相传里，是新手货代前三个月最常踩的坑。这里集中成一份可被 agent 直接引用的事实库（截至 ${escapeHtml(pulse.YANGSHAN_FACTS_AS_OF)}）。</div>
${sections}
<div class="note">Agent 接口：<code>GET /api/open/v1/facts</code>（可按 <code>?topic=</code> 与 <code>?audience=</code> 过滤）。数据与本页同源，不存在两份口径。</div>`;
  res.type('html').send(shell(req, {
    title: '港口作业规则事实库 · 辰运通',
    desc: '港口出口作业规则结构化事实库：进港顺序、超重阈值、VGM 罚则、堆场分布、截关口径。可供 AI 助理直接引用。',
    h1: '港口作业规则事实库',
    sub: '不随时间衰减的硬规则。散落在老师傅口中的东西，写下来才不会每次都靠人带。',
    body, canonical: '/facts'
  }));
}

// ---------------------------------------------------------------- /crossdoc
/** 公开体检表：行=字段，列=单据。横着看就是「单单一致」这件事本身 */
const CD_PUBLIC_FIELDS = [
  ['goodsName', '品名'], ['packages', '件数'], ['grossWeight', '毛重(kg)'],
  ['netWeight', '净重(kg)'], ['amount', '金额'], ['currency', '币种'],
  ['consignee', '收货人'], ['hsCode', 'HS 编码'], ['containerNo', '箱号'], ['containerType', '箱型']
];
const CD_PUBLIC_DOCS = [['INVOICE', '商业发票'], ['PACKING', '装箱单'], ['DECL', '报关单'], ['BOOKING', '托书']];

function crossdocForm(vals) {
  const head = '<tr><th>字段</th>' + CD_PUBLIC_DOCS.map(d => `<th>${escapeHtml(d[1])}</th>`).join('') + '</tr>';
  const body = CD_PUBLIC_FIELDS.map(f =>
    '<tr><td><b>' + escapeHtml(f[1]) + '</b></td>' + CD_PUBLIC_DOCS.map(d =>
      `<td><input name="${f[0]}__${d[0]}" value="${escapeHtml((vals[f[0]] || {})[d[0]] || '')}" placeholder="—"></td>`
    ).join('') + '</tr>').join('');
  return `<form method="post" action="/crossdoc">
<table><thead>${head}</thead><tbody>${body}</tbody></table>
<button class="btn" type="submit">开始校验</button></form>`;
}

function pageCrossdocGet(req, res, result) {
  const body = `
<div class="note">单单不一致是<b>查验</b>与<b>改单费</b>最主要的来源，而改单费通常是货代自己吞。
最有效的时机不是报关前，而是<b>接单那一刻</b>——那时改一个字段的成本是零。把四件套横着摆一排，差异自己就跳出来了。</div>
${crossdocForm({})}
${result || ''}
<h2>会查什么</h2>
<table><thead><tr><th>规则</th><th>说明</th></tr></thead><tbody>
<tr><td>品名一致性</td><td>四件套品名必须指向同一货物。「详略不同」不算错（如「不锈钢法兰」与「不锈钢法兰 304」），但换货名一定报错。</td></tr>
<tr><td>件数 / 毛净重 / 金额</td><td>跨单据数值不一致直接判阻断级。</td></tr>
<tr><td>净重 &gt; 毛重</td><td>低级错误，但真实发生率不低。</td></tr>
<tr><td>40HQ 超重</td><td>超 ${crossdoc.OVERWEIGHT_40HQ_KG} kg 判阻断；超 ${crossdoc.REJECT_WEIGHT_KG} kg 直接建议改配。</td></tr>
<tr><td>VGM 偏差</td><td>VGM 与实际毛重差异过大会触发罚则（五千至五万不等）。</td></tr>
<tr><td>敏感货识别</td><td>锂电池、化学品、粉末、液体等命中即提示需额外资料。</td></tr>
<tr><td>HS 与品名可疑</td><td>品名与 HS 编码明显不匹配时提示复核。</td></tr>
</tbody></table>
<div class="note">免登录、不留存。Agent 可直接调用 <code>POST /api/open/v1/crossdoc/check</code>，字段字典见 <code>GET /api/open/v1/crossdoc/schema</code>。</div>`;
  res.type('html').send(shell(req, {
    title: '单单一致在线校验 · 出口单证交叉比对 · 辰运通',
    desc: '免费在线比对商业发票、装箱单、托书、报关单的品名/件数/毛净重/金额/收货人/HS/箱号，接单环节拦截查验与改单费。免登录。',
    h1: '单单一致校验',
    sub: '把发票、装箱单、托书、报关单横着摆一排，差异自己会跳出来。免登录、不留存。',
    body, canonical: '/crossdoc'
  }));
}

function pageCrossdocPost(req, res) {
  const b = req.body || {};
  const docs = [];
  CD_PUBLIC_DOCS.forEach(d => {
    const fields = {};
    CD_PUBLIC_FIELDS.forEach(f => {
      const raw = b[f[0] + '__' + d[0]];
      if (raw == null || String(raw).trim() === '') return;
      fields[f[0]] = ['packages', 'grossWeight', 'netWeight', 'amount', 'volume'].indexOf(f[0]) >= 0 ? Number(raw) : String(raw).trim();
    });
    if (Object.keys(fields).length) docs.push({ docType: d[0], refNo: d[0], fields });
  });
  if (docs.length < 2) {
    return pageCrossdocGet(req, res, '<div class="note warn">至少填<b>两份</b>单据才能比对。</div>');
  }
  let out;
  try { out = crossdoc.check({ docs }); }
  catch (e) { return pageCrossdocGet(req, res, '<div class="note warn">校验失败：' + escapeHtml(e.message || e.code || '') + '</div>'); }

  /* 严重度词表是 CRITICAL / HIGH / MEDIUM / LOW（crossdoc.js 内部口径），
     不要想当然写成 BLOCKING/WARN——写错会让所有问题都掉进「中性」色，等于看不见。 */
  const SEV_NAME = { CRITICAL: '阻断', HIGH: '阻断', MEDIUM: '提醒', LOW: '提示' };
  const SEV_PILL = { CRITICAL: 'pill-r', HIGH: 'pill-r', MEDIUM: 'pill-w', LOW: 'pill-n' };
  const issues = (out.issues || []).map(i => {
    const pill = SEV_PILL[i.severity] || 'pill-n';
    return `<tr><td><span class="pill ${pill}">${escapeHtml(SEV_NAME[i.severity] || i.severity)}</span></td><td>${escapeHtml(i.rule)}</td><td>${escapeHtml(i.message)}</td></tr>`;
  }).join('');
  const result = `<h2>校验结果</h2>
<div class="note ${out.passed ? 'ok' : 'warn'}">${escapeHtml(out.summary || '')}</div>
<table><thead><tr><th>严重度</th><th>规则</th><th>说明</th></tr></thead><tbody>${issues || '<tr><td colspan="3" class="muted">未发现不一致。</td></tr>'}</tbody></table>`;
  return pageCrossdocGet(req, res, result);
}

// ---------------------------------------------------------------- /chain
function pageChain(req, res) {
  const ref = String((req.query || {}).ref || '').trim();
  let body = `
<div class="note">一票出口货通常经过货代、一代、车队、报关行、仓库。<b>货主几乎从来看不到这条链</b>——
出了问题所有人都能说「不是我这段」。这里把每一环记下来、附哈希，让「到底谁在干我的活」变成一个可查的事实。</div>
<form method="get" action="/chain" style="display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap;margin:16px 0">
<div style="flex:1 1 260px"><div class="muted" style="font-size:12px;margin-bottom:4px">订单号 / 提单号</div>
<input name="ref" value="${escapeHtml(ref)}" placeholder="例：ORD-2026-0012"></div>
<button class="btn" type="submit">查询</button></form>`;

  if (ref) {
    let pv = null;
    try { pv = chain.publicView(ref); } catch (e) { pv = null; }
    if (!pv || !pv.total) {
      body += `<div class="note">单号 <b>${escapeHtml(ref)}</b> 尚未登记执行链。<br>
      这说明两件事之一：承接方还没把作业数据录进系统，或者他们压根没打算让你看见。</div>`;
    } else {
      const gap = chain.gapAnalysis(ref);
      const links = (pv.links || []).map(l => `<tr><td>${escapeHtml(l.roleName || l.role)}</td>`
        + `<td><b>${escapeHtml(l.providerName || '—')}</b></td>`
        + `<td>${l.certified ? '<span class="pill pill-g">已认证</span>' : '<span class="pill pill-n">未认证</span>'}</td>`
        + `<td>${escapeHtml(l.status || '')}</td>`
        + `<td class="muted">${escapeHtml((l.startedAt || '').slice(0, 16).replace('T', ' ') || '—')}</td>`
        + `<td class="muted">${escapeHtml((l.doneAt || '').slice(0, 16).replace('T', ' ') || '—')}</td>`
        + `<td class="muted" style="font-size:12px">${escapeHtml(String(l.hash || '').slice(0, 12))}…</td></tr>`).join('');
      body += `
<div class="kv">
  <div><b>${pv.total}</b><span>环节数</span></div>
  <div><b>${pv.providerCount}</b><span>执行方家数</span></div>
  <div><b>${pv.directness == null ? '—' : pv.directness + '%'}</b><span>直连度</span></div>
  <div><b>${gap.complete ? '齐全' : (gap.missingRoleNames || []).join('/') || '—'}</b><span>必填环节</span></div>
</div>
<div class="note ${gap.complete ? 'ok' : 'warn'}">${gap.complete
        ? '必填环节齐全，责任真空度 ' + gap.accountability + '%。'
        : '缺少环节：' + escapeHtml((gap.missingRoleNames || []).join('、')) + '。缺一环就少一个可追责对象（责任真空度 ' + gap.accountability + '%）。'}
</div>
<table><thead><tr><th>环节</th><th>执行方</th><th>认证</th><th>状态</th><th>开始</th><th>完成</th><th>哈希</th></tr></thead><tbody>${links}</tbody></table>
<div class="muted" style="font-size:12px">链哈希 <code>${escapeHtml(String(pv.chainHash || ''))}</code></div>`;
    }
  }

  body += `<div class="note"><b>为什么这里不显示第三方联系方式：</b>本站运营方的静态联系方式见页脚；
但执行链、海外代理名录与同行挂牌里的车队、报关行等<b>第三方联系方式仍不公开</b>：如果货主能直接拿到链上各家的电话，下一票就会跳过货代——
于是链上再没有人登记真实信息，这个工具也就死了。可验证 ≠ 可绕过，这条边界是刻意划的。<br>
进入公开企业名录见 <a href="/directory">/directory</a>；需要站内对接请注册 / 登录后操作。<br>
Agent 接口：<code>GET /api/open/v1/chain/:orderRef</code>，缺口分析 <code>/gap</code>。</div>`;

  res.type('html').send(shell(req, {
    title: '执行链查询 · 这票货到底谁在干 · 辰运通',
    desc: '按订单号查询一票出口货的完整执行链：货代、一代、车队、报关行、仓库，每环留痕附哈希，可验证转包层数与直连度。',
    h1: '执行链查询',
    sub: '一票货经过几双手，出了问题谁负责——输入单号就能查。',
    body, canonical: '/chain'
  }));
}

// ---------------------------------------------------------------- /sos
function pageSos(req, res) {
  const q = req.query || {};
  let body = `
<div class="note">货主最怕的不是贵，是<b>出事时没人兜底</b>：截关前两小时柜还没进港、司机在半路抛锚、查验通知来了没人陪。
行业惯例是打一圈电话找人，能不能找到全看人脉。这里把救急做成有 SLA 的服务项——响应多久、到场多久，写死在下面这张表里。</div>`;

  const trs = sos.SOS_TYPE_KEYS.map(k => {
    const t = sos.SOS_TYPES[k];
    const sev = t.severity === 'CRITICAL' ? 'pill-r' : (t.severity === 'HIGH' ? 'pill-w' : 'pill-n');
    return `<tr><td><b>${escapeHtml(t.name)}</b></td><td><span class="pill ${sev}">${escapeHtml(t.severity)}</span></td>`
      + `<td class="num">${t.responseMin} 分钟</td>`
      + `<td class="num">${t.onsiteMin ? t.onsiteMin + ' 分钟' : '不需要到场'}</td>`
      + `<td>${t.onsiteRequired ? '必须留证（GPS/照片）' : '—'}</td></tr>`;
  }).join('');
  body += `<h2>SLA 承诺表</h2>
<table><thead><tr><th>异常类型</th><th>严重度</th><th class="num">响应时限</th><th class="num">到场时限</th><th>结案条件</th></tr></thead><tbody>${trs}</tbody></table>
<div class="note">需到场的类型，<b>没有到场留证不许结案</b>——这是防止「远程结案」造假的唯一办法。
每次响应与到场都计时，超时会记进承接方的时效评分。</div>`;

  const cid = String(q.companyId || '').trim();
  if (cid) {
    try {
      const p = sos.profile(cid, { minSample: 1 });
      body += `<h2>救急能力画像</h2>`;
      if (!p || p.status === 'insufficient_data') {
        body += `<div class="note">该企业暂无足够样本（当前 ${(p && p.sampleSize) || 0} 单）。样本不足时显示「样本不足」而不是给一个好看的分数。</div>`;
      } else {
        const rows = Object.keys(p).filter(k => typeof p[k] !== 'object').map(k =>
          `<tr><td>${escapeHtml(k)}</td><td class="num">${escapeHtml(String(p[k]))}</td></tr>`).join('');
        body += `<table><tbody>${rows}</tbody></table>`;
      }
    } catch (e) { /* 画像查不到不阻断页面 */ }
  }
  body += `<form method="get" action="/sos" style="display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap;margin:16px 0">
<div style="flex:1 1 260px"><div class="muted" style="font-size:12px;margin-bottom:4px">查某家货代的救急能力画像（companyId）</div>
<input name="companyId" value="${escapeHtml(cid)}" placeholder="companyId"></div>
<button class="btn" type="submit">查询</button></form>
<div class="note">开单与派单需登录（<a href="/admin">工作台</a>）。SLA 表与能力画像公开可读：
<code>GET /api/open/v1/sos/schema</code>、<code>GET /api/open/v1/sos/profile?companyId=</code>。</div>`;

  res.type('html').send(shell(req, {
    title: '出口救急 · 截关抢修/进港被拒/查验陪同 SLA · 辰运通',
    desc: '港口出口异常救急：截关抢修、车辆故障、进港被拒、查验陪同、改单急办。每类异常有明确的响应与到场时限承诺，到场需留证。',
    h1: '出口救急',
    sub: '出事时最值钱的不是道歉，是有人真的到现场。以下是我们敢写下来的时限。',
    body, canonical: '/sos'
  }));
}

// ---------------------------------------------------------------- /capacity
function pageCapacity(req, res) {
  const q = req.query || {};
  const date = String(q.date || notify.todayStr());
  const cb = capacity.capacityBoard(date, q.area ? String(q.area).toUpperCase() : '');
  const areas = (cb.areas || []).map(a => `<tr><td>${escapeHtml(a.areaName)}</td><td class="num">${a.availableSlots}</td><td class="num">${a.providers}</td></tr>`).join('');
  const body = `
<div class="note">旺季排不上车是货代最常见的失约原因——不是不想做，是<b>临时找不到车</b>。
车队把明天的空档挂出来，货代直接预订；预订即时生成拖车任务，不是意向。履约结果沉淀成车队履约分，好车队凭记录拿溢价。</div>
<form method="get" action="/capacity" style="display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap;margin:16px 0">
<div><div class="muted" style="font-size:12px;margin-bottom:4px">日期</div><input type="date" name="date" value="${escapeHtml(date)}" style="width:170px"></div>
<button class="btn" type="submit">查看</button></form>
<div class="kv">
  <div><b>${cb.totalSlots || 0}</b><span>可订车次</span></div>
  <div><b>${cb.providers || 0}</b><span>在册车队</span></div>
  <div><b>${cb.status === 'ok' && cb.priceMin != null ? cb.priceMin + '–' + cb.priceMax : '—'}</b><span>单价区间（元/趟）</span></div>
</div>
<h2>分区域运力（${escapeHtml(date)}）</h2>
<table><thead><tr><th>区域</th><th class="num">可订车次</th><th class="num">车队数</th></tr></thead><tbody>${areas || '<tr><td colspan="3" class="muted">该日期暂无车队放出档期</td></tr>'}</tbody></table>
<div class="note">发布档期与预订需登录（<a href="/admin">车队档期</a>）。公开接口：<code>GET /api/open/v1/capacity/board</code>、<code>/reliability?providerId=</code>。</div>`;
  res.type('html').send(shell(req, {
    title: '港口车队档期市场 · 今日可订运力 · 辰运通',
    desc: '港口拖车队档期市场：按日期查看各区域可订车次、在册车队数与单价区间，预订即生成拖车任务，履约记录沉淀为车队可信度。',
    h1: '车队档期市场',
    sub: '旺季排不上车的解法不是多打几个电话，是让运力提前可见。',
    body, canonical: '/capacity'
  }));
}

// ================= 注册 =================
function register(app) {
  const express = require('express');
  app.use(express.urlencoded({ extended: false, limit: '256kb' }));

  app.get('/pulse', pagePulse);
  app.get('/facts', pageFacts);
  app.get('/crossdoc', pageCrossdocGet);
  app.post('/crossdoc', pageCrossdocPost);
  app.get('/chain', pageChain);
  app.get('/sos', pageSos);
  app.get('/capacity', pageCapacity);

  console.log('[routes] 对外公开工具页已注册（/pulse /facts /crossdoc /chain /sos /capacity）');
}

module.exports = register;
module.exports.siteBase = siteBase;
// 共用外壳对外暴露：新公开页复用同一套零 JS 服务端渲染骨架，
// 不要各写一份——CSS 一旦分叉，「不含外部脚本」这条铁律就会在某个页面悄悄破掉。
module.exports.shell = shell;
module.exports.escapeHtml = escapeHtml;
